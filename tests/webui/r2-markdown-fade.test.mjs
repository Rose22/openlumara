// Regression tests: a streamed message must end up as the html of a full render, and a
// fade must only touch new text. Runs the real scripts and libraries (alpine, marked,
// DOMPurify, highlight.js, KaTeX) in jsdom, which is not a dependency of this repo:
//
//   npm install --prefix ~/.cache/webui-tests jsdom
//   JSDOM_DIR=~/.cache/webui-tests node --test tests/webui/r2-markdown-fade.test.mjs
//
// WEBUI_ASSETS_DIR=<dir>/channels/webui/assets/js runs them against another tree.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = process.env.WEBUI_ASSETS_DIR
    ?? path.resolve(HERE, '..', '..', 'channels', 'webui', 'assets', 'js');

function findJsdom() {
    const base = process.env.JSDOM_DIR ? path.resolve(process.env.JSDOM_DIR, 'package.json') : import.meta.url;
    try {
        return createRequire(base)('jsdom');
    } catch (err) {
        if (process.env.JSDOM_DIR || err.code !== 'MODULE_NOT_FOUND') throw err;
        return null;
    }
}
const jsdom = findJsdom();
const needsDom = { skip: jsdom ? false : 'jsdom not found, set JSDOM_DIR' };

const microtasks = () => new Promise((resolve) => setImmediate(resolve));

// a page with one x-md and one x-fade-text element, bound to a store, on a clock that only
// moves when told to
async function openPage({ content = '', katex = false, fade = false } = {}) {
    const dom = new jsdom.JSDOM(
        '<!doctype html><body x-data><div id="md" x-md="{ message: $store.t.message, live: $store.t.live }"></div>'
        + '<div id="text" x-fade-text="$store.t.message.content"></div></body>',
        { runScripts: 'outside-only', url: 'http://localhost/' },
    );
    const { window } = dom;
    let now = 0;
    let queue = [];
    window.setTimeout = window.requestAnimationFrame = (fn) => { queue.push(fn); return fn; };
    window.clearTimeout = window.cancelAnimationFrame = (fn) => { queue = queue.filter((other) => other !== fn); };
    Object.defineProperty(window, 'performance', { value: { now: () => now } });
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.localStorage.setItem('tokenFadeEnabled', String(fade));

    const context = dom.getInternalVMContext();
    const run = (file) => vm.runInContext(fs.readFileSync(path.join(ASSETS, file), 'utf8'), context, { filename: file });
    for (const file of [
        'libs/marked.min.js', 'libs/purify.min.js', 'libs/highlight.min.js', ...(katex ? ['libs/katex/katex.min.js'] : []),
        'utils/format.js', 'renderers/latex.js', 'renderers/raw_html_blocks.js', 'renderers/markdown.js',
        'directives/autoscroll.js', 'directives/fade_tail.js', 'directives/fade_text.js', 'directives/markdown.js',
    ]) run(file);
    vm.runInContext('marked.setOptions({ breaks: true, gfm: true });', context);  // as init.js does
    window.document.addEventListener('alpine:init', () => {
        window.Alpine.directive('md', context.markdownRender);
        window.Alpine.directive('fade-text', context.fadeTextRender);
        window.Alpine.store('t', { message: { content }, live: true });
    });
    run('libs/alpine.min.js');
    await microtasks();  // alpine starts in one

    const el = window.document.getElementById('md');
    const textEl = window.document.getElementById('text');
    const state = window.Alpine.store('t');
    const page = {
        context,
        window,
        state,
        textEl,
        async paint(ms = 60) {
            await microtasks();
            now += ms;
            while (queue.length) queue.shift()();
            await microtasks();
        },
        // the characters of the x-fade-text element that are fading in
        faded: () => [...textEl.querySelectorAll('.token-fade')].map((span) => span.textContent).join(''),
        // streams `text` through x-md and returns the html of the finished message
        async streamMd(text, step) {
            Object.assign(state, { message: { content: '' }, live: true });
            for (let at = 0; at < text.length; at += step) {
                state.message.content += text.slice(at, at + step);
                await page.paint();
            }
            state.live = false;
            await page.paint();
            return el.innerHTML.replaceAll('<!---->', '');
        },
        // the same text rendered in one piece, through the same html parser
        fullRender(text) {
            const box = window.document.createElement('div');
            box.innerHTML = context.renderMarkdown(text, false);
            return box.innerHTML;
        },
        // streams `text` without a dom. returns the finished html (null: no reuse possible),
        // what had settled, and the first paint that did not show what a full render shows
        streamPieces(text, step) {
            const stream = vm.runInContext('new LiveMarkdown()', context);
            let wrongPaint = null;
            for (let end = step; ; end += step) {
                const content = text.slice(0, end);
                const { tailHtml } = stream.advance(content);
                if (wrongPaint === null && stream.html + tailHtml !== context.renderMarkdown(content, true)) wrongPaint = content;
                if (end >= text.length) break;
            }
            return { html: stream.finish(text, false)?.html ?? null, settled: stream.settledText, wrongPaint };
        },
    };
    await page.paint();
    return page;
}

// ------------------------------------------------------------ unclosed inline html

const MORE = '\n\nSecond paragraph.\n\nThird one.\n\nFourth.\n';

test('an unclosed tag renders the same streamed as in one piece', needsDom, async (t) => {
    const page = await openPage();
    const cases = Object.fromEntries(
        ['b', 'i', 'a', 'code', 'details', 'table', 'button', 'select', 'textarea', 'style', 'script']
            .map((tag) => [`<${tag}>`, `Use the <${tag}> tag for it.${MORE}`]),
    );
    cases['<!-- in a list item'] = `- item\n  <!-- note${MORE}`;
    cases['<a> before a bare address'] = `An <a> tag.\n\nSee https://example.com today.${MORE}`;
    cases['<code> before a quote'] = `A <code> tag.\n\nSay "a & b" <c.${MORE}`;
    cases['<form> closed by its parent'] = `<div><form></div>\n\n<form>x</form>${MORE}`;
    cases['<style> that starts the tail'] = `Intro.\n\n<style>p{color:red}</style>\n\nText.${MORE}`;
    cases['<p> around a <table>'] = `a <p><table></table></p> b\n\n\`\`\`js\nlet a;\n\`\`\`${MORE}`;

    for (const [name, text] of Object.entries(cases)) {
        await t.test(name, async () => {
            for (const step of [1, 7, 1000]) {
                assert.equal(await page.streamMd(text, step), page.fullRender(text), `step ${step}`);
            }
            const { html, wrongPaint } = page.streamPieces(text, 3);
            assert.equal(wrongPaint, null, 'every live paint was right');
            assert.equal(html ?? page.context.renderMarkdown(text), page.context.renderMarkdown(text));
        });
    }
});

test('closed html, and the text before an open tag, still settle', needsDom, async () => {
    const page = await openPage();
    const closed = page.streamPieces(`Use <b>bold</b> and <br>.\n\n<details>\n\nx\n\n</details>${MORE}`, 5);
    assert.match(closed.settled, /Third one/);

    const open = `One.\n\nTwo.\n\nUse the <b> tag.${MORE}`;
    for (const step of [5, 1000]) assert.equal(page.streamPieces(open, step).settled, 'One.\n\nTwo.\n\n');
});

// ------------------------------------------------------------ formulas in lists

test('a formula inside a list does not end the list', needsDom, async (t) => {
    const page = await openPage({ katex: true });
    const cases = {
        'list': '- Energy:\n\n  \\[\nE = mc^2\n\\]\n\n  where m is mass.\n- Next\n\nDone.\n',
        'nested list': '- a\n  - sub\n\n    \\[\nE = mc^2\n\\]\n\n    more\n  - sub two\n- b\n\nDone.\n\nEnd.\n',
        '$$ with < in it': '1. Say\n\n   $$\na < b\n$$\n\n   so.\n2. Next\n\nDone.\n\nEnd.\n',
    };
    for (const [name, text] of Object.entries(cases)) {
        await t.test(name, async () => {
            for (const step of [1, 7, 1000]) {
                assert.equal(await page.streamMd(text, step), page.fullRender(text), `step ${step}`);
            }
            assert.match(page.fullRender(text), /<li>[\s\S]*katex-display[\s\S]*<\/li>/);
            const { html, settled, wrongPaint } = page.streamPieces(text, 1);
            assert.equal(wrongPaint, null, 'every live paint was right');
            assert.match(settled, /Next|- b/, 'the finished list settles');
            assert.equal(html, page.context.renderMarkdown(text));
        });
    }
});

// ------------------------------------------------------------ lines that only look blank

test('a line of tabs or spaces is no split', needsDom, async () => {
    const page = await openPage();
    for (const blank of ['\t', ' \t', '\t ', '  ']) {
        for (const next of ['text\n- item', 'text\n---', '<details>\n\nx</details>']) {
            const text = `para\n${blank}\n${next}${MORE}`;
            const { html, wrongPaint } = page.streamPieces(text, 1);
            assert.equal(wrongPaint, null, JSON.stringify(text));
            assert.equal(html, page.context.renderMarkdown(text));
            assert.equal(await page.streamMd(text, 3), page.fullRender(text));
        }
    }
});

// ------------------------------------------------------------ fades

test('x-fade-text only fades what is new since the first paint', needsDom, async () => {
    for (const [first, added] of [['x'.repeat(5000), 'N'], ['first delta 14', ' added']]) {
        const page = await openPage({ fade: true, content: first });
        assert.equal(page.faded(), '', 'the first paint does not fade');
        page.state.message.content += added;
        await page.paint();
        assert.equal(page.faded(), added);
        assert.equal(page.textEl.textContent, first + added);
    }
});

test('x-fade-text does not fade shrunk text, nor fade it in later', needsDom, async () => {
    const page = await openPage({ fade: true, content: 'a long first text' });
    page.state.message.content = 'short';
    await page.paint();
    assert.equal(page.faded(), '');
    page.state.message.content += '+1';
    await page.paint();
    assert.equal(page.faded(), '+1');
});

test('x-fade-text fades nothing while fades are off, and only new text once they are on', needsDom, async () => {
    const page = await openPage({ fade: false, content: 'old' });
    page.state.message.content += ' more';
    await page.paint();
    assert.equal(page.faded(), '');
    assert.equal(page.textEl.textContent, 'old more');

    page.window.localStorage.setItem('tokenFadeEnabled', 'true');
    page.window.dispatchEvent(new page.window.Event('token-fade-prefs-changed'));
    page.state.message.content += ' new';
    await page.paint();
    assert.equal(page.faded(), ' new');
});

// ------------------------------------------------------------ cost

test('the shown end of a block is found in linear time', needsDom, async () => {
    const page = await openPage();
    const { shownTextEnd } = page.context;
    assert.equal(shownTextEnd('some **bold**\n\n'), 'some **bold'.length);
    assert.equal(shownTextEnd('a_b'), 3);
    assert.equal(shownTextEnd(' \n'), 0);

    const spaces = ' '.repeat(40_000);
    for (const text of [`a${spaces}`, `a${spaces}b`, `a${spaces}b${spaces}`]) {
        let best = Infinity;
        for (let i = 0; i < 5; i++) {
            const start = performance.now();
            shownTextEnd(text);
            best = Math.min(best, performance.now() - start);
        }
        assert.ok(best < 5, `took ${best} ms`);
    }
});

// ------------------------------------------------------------ fuzz

const PIECES = [
    'Plain words here.', 'Use the <b> tag', 'an <i> tag', '<a href="x"> link', 'the <code> tag', '</b>', '</i> end',
    '<details>', '<details>\n<summary>S</summary>\n\nbody', '</details>', 'a <table> tag', '<table>\n<tr><td>x', '</table>',
    '<button> b', '<select> s', '<textarea> t', '<style> p', '<style>p{color:red}</style>', '<script> s', '<!-- note -->',
    '<!-- open', '-->', '- item\n  <!--', '<div>', '</div>', '<div><form></div>', '<svg>', '<br>', '<p align="center">',
    '</p>', '<p><table></table></p>', '<td>cell', '<pre>\nx', '</pre>',
    '- Energy:\n\n  \\[\nE = mc^2\n\\]\n\n  where m is mass.\n- Next', '- a\n  - sub\n\n    \\[\nx<y\n\\]\n\n    more\n- b',
    '- k:\n\n  $$\na=b\n$$\n\n  tail', '$x^2$ inline', 'costs $5', '\\$5 and $y', '\\(a+b\\)', '$$\nE\n\nF\n$$', '\\[\na\n\nb\n\\]',
    '| a | b |\n|---|---|\n| $a|b$ | <b> |', 'para\n\t\ntext\n- item', '\t', '  ', 'a\n \t\nb', 'text\n-', 'text\n---', '---',
    '# Head', '## H <i>', 'Setext\n===', '```js\nconst a = 1;\n\nlet b;\n```', '```\n<b>\n```', '```html\n<p>hi</p>\n```',
    '~~~\nopen', '    indented\n\n    code', '- a\n- b', '- a\n\n  cont', '1. one\n2. two', '3', '* x\n\n* y', '> quote <b>\n> - l',
    '[docs][1] link', '[1]: https://example.com', '**bold** *it* `c`', '`<b>`', '- [ ] task', '<https://x.y>', 'https://x.y "q"',
    '&lt;b&gt; &amp;', 'a  \nb', '***', '_x\n\ny_',
];
const GAPS = ['\n\n', '\n\n', '\n\n', '\n\n', '\n', '\n\n\n', '\n\t\n', '\n  \n', '\n \t\n', ' ', '\n\n  ', '\n\n    '];

// mulberry32: the same documents on every run
function randomFrom(seed) {
    return () => {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

for (const katex of [false, true]) {
    test(`1100 random documents finish as a full render, katex ${katex}`, needsDom, async () => {
        const { context } = await openPage({ katex });
        const random = randomFrom(katex ? 2 : 1);
        const pick = (list) => list[Math.floor(random() * list.length)];
        let reused = 0;
        for (let n = 0; n < 1100; n++) {
            let source = '';
            for (let i = 2 + Math.floor(random() * 8); i > 0; i--) source += pick(PIECES) + pick(GAPS);
            if (random() < 0.15) source = source.replaceAll('\n', '\r\n');

            const text = context.normalizeNewlines(source);
            const stream = vm.runInContext('new LiveMarkdown()', context);
            const step = 1 + Math.floor(random() * 40);
            for (let end = step; end < text.length + step; end += step) stream.advance(text.slice(0, end));

            const finished = stream.finish(text, false);
            if (!finished) continue;  // painted with a full render instead
            if (stream.settledText) reused++;
            assert.equal(finished.html, context.renderMarkdown(source, false), JSON.stringify(source));
        }
        assert.ok(reused > 350, `only ${reused} documents reused settled blocks`);
    });
}
