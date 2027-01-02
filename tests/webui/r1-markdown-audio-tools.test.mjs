// Regression tests for streamed markdown, token fades, tool results and audio.
// The markdown tests run the real scripts and libraries (alpine, marked, DOMPurify,
// highlight.js, KaTeX) in jsdom, on a fake clock. jsdom is not a dependency of this
// repo: install it anywhere and point JSDOM_DIR at it, or those tests are skipped.
//
//   npm install --prefix ~/.cache/webui-tests jsdom
//   JSDOM_DIR=~/.cache/webui-tests node --test tests/webui/r1-markdown-audio-tools.test.mjs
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

function run(context, relPath) {
    vm.runInContext(fs.readFileSync(path.join(ASSETS, relPath), 'utf8'), context, { filename: relPath });
}

const microtasks = () => new Promise((resolve) => setImmediate(resolve));

// performance.now, timers and animation frames that only move when told to
class FakeClock {
    now = 0;
    nextId = 1;
    timers = new Map();

    setTimeout = (fn, ms = 0) => {
        this.timers.set(this.nextId, { at: this.now + ms, fn });
        return this.nextId++;
    };
    clearTimeout = (id) => { this.timers.delete(id); };

    async advance(ms) {
        await microtasks();
        const end = this.now + ms;
        for (;;) {
            const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            this.timers.delete(due[0]);
            this.now = Math.max(this.now, due[1].at);
            due[1].fn(this.now);
            await microtasks();
        }
        this.now = end;
    }
}

// a page with one x-md element, bound to a reactive message the way the chat binds it
async function openPage({ content = '', live = true, katex = false, fade = false } = {}) {
    const dom = new jsdom.JSDOM(
        '<!doctype html><body><div id="md" x-data x-md="{ message: $store.t.message, live: $store.t.live }"></div></body>',
        { runScripts: 'outside-only', url: 'http://localhost/' },
    );
    const { window } = dom;
    const clock = new FakeClock();
    window.setTimeout = clock.setTimeout;
    window.clearTimeout = clock.clearTimeout;
    window.requestAnimationFrame = (fn) => clock.setTimeout(fn, 1);
    window.cancelAnimationFrame = clock.clearTimeout;
    Object.defineProperty(window, 'performance', { value: { now: () => clock.now } });
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.localStorage.setItem('tokenFadeEnabled', String(fade));

    const context = dom.getInternalVMContext();
    run(context, 'libs/marked.min.js');
    run(context, 'libs/purify.min.js');
    run(context, 'libs/highlight.min.js');
    if (katex) run(context, 'libs/katex/katex.min.js');
    for (const file of [
        'utils/format.js', 'renderers/latex.js', 'renderers/raw_html_blocks.js', 'renderers/markdown.js',
        'directives/autoscroll.js', 'directives/fade_tail.js', 'directives/markdown.js',
    ]) run(context, file);

    vm.runInContext(`
        marked.setOptions({ breaks: true, gfm: true });  // as init.js does
        var renderedSizes = [];
        {
            const render = renderMarkdown;
            renderMarkdown = (text, ...rest) => { renderedSizes.push(text.length); return render(text, ...rest); };
        }
    `, context);
    window.document.addEventListener('alpine:init', () => {
        window.Alpine.directive('md', context.markdownRender);
        window.Alpine.store('t', { message: { content }, live });
    });
    run(context, 'libs/alpine.min.js');
    await microtasks();

    const el = window.document.getElementById('md');
    const state = window.Alpine.store('t');
    const page = {
        el,
        state,
        context,
        text: () => el.textContent.trim(),
        // what is on screen, without the tail marker and the fade wrappers
        html() {
            const copy = el.cloneNode(true);
            for (const span of copy.querySelectorAll('.token-fade')) span.replaceWith(...span.childNodes);
            return copy.innerHTML.replaceAll('<!---->', '');
        },
        // the same text rendered from scratch, in one piece, through the same html parser
        fullRender(text, isLive) {
            const box = window.document.createElement('div');
            box.innerHTML = context.renderMarkdown(text, isLive);
            return box.innerHTML;
        },
        paint: (ms = 60) => clock.advance(ms),
        async stream(text, step) {
            while (text) {
                state.message.content += text.slice(0, step);
                text = text.slice(step);
                await page.paint();
            }
        },
        async finish() {
            state.live = false;
            await page.paint();
        },
    };
    await page.paint();
    return page;
}

// streams `text` into an empty message and finishes it
async function streamWhole(text, options) {
    const { step = 7, ...pageOptions } = options ?? {};
    const page = await openPage(pageOptions);
    await page.stream(text, step);
    return page;
}

const paragraphs = (count) => Array.from({ length: count },
    (_, i) => `Paragraph ${i} has **bold** text, \`code\` and enough plain words to fill up a line or so.`).join('\n\n');

// ------------------------------------------------------------ live repaint

test('x-md repaints when a delta is appended to message.content in place', needsDom, async () => {
    const page = await openPage({ content: 'hello' });
    assert.equal(page.text(), 'hello');

    page.state.message.content += ' delta';
    await page.paint();
    assert.equal(page.text(), 'hello delta');

    page.state.message.content += ' **two**';
    await page.paint();
    assert.equal(page.html().trim(), '<p>hello delta <strong>two</strong></p>');
});

test('x-md repaints a finished message whose content changes', needsDom, async () => {
    const page = await openPage({ content: 'first', live: false });
    page.state.message.content = 'second';
    await page.paint();
    assert.equal(page.text(), 'second');
});

// ------------------------------------------------------------ line ends

test('a CRLF stream shows the same html as a full render, live and finished', needsDom, async () => {
    const text = 'Intro line\r\nsecond line\r\n\r\n```js\r\nconst a = 1;\r\nconst b = 2;\r\n```\r\n\r\n'
        + '- one\r\n- two\r\n\r\nLast *words*\r\nhere';
    const page = await openPage();
    for (let end = 3; end <= text.length; end += 3) {
        page.state.message.content = text.slice(0, end);
        await page.paint();
        assert.equal(page.html(), page.fullRender(text.slice(0, end), true), `live at ${end}`);
    }
    page.state.message.content = text;
    await page.finish();
    assert.equal(page.html(), page.fullRender(text, false));
    assert.equal(page.html(), page.fullRender(text.replaceAll('\r\n', '\n'), false));
});

// ------------------------------------------------------------ fades

test('characters of a settled block are never faded in again', needsDom, async () => {
    const page = await openPage({ fade: true });
    const settledNodes = () => {
        const marker = [...page.el.childNodes].findIndex((node) => node.nodeType === 8);
        return [...page.el.childNodes].slice(0, marker);
    };
    const old = 'The first paragraph settles.\n\n```\nsome code\n```';
    await page.stream(old, 4);
    await page.paint(1000);  // everything so far has long faded in

    const seen = new Set(page.el.querySelectorAll('.token-fade'));
    for (const delta of ['\n\n', 'Ne', 'xt **o', 'ne**\nis', ' streaming.\n\nAnd', ' a\nthird', ' one', ' here.']) {
        page.state.message.content += delta;
        await page.paint();
        for (const node of settledNodes()) {
            for (const span of node.querySelectorAll?.('.token-fade') ?? []) {
                if (seen.has(span)) continue;
                seen.add(span);
                assert.ok(!/settles|code/.test(node.textContent), `after "${delta}", re-faded "${span.textContent}"`);
            }
        }
    }
    assert.ok(settledNodes().length >= 5, 'three blocks have settled');
    assert.ok(page.el.querySelector('.token-fade'), 'the streaming tail does fade');
});

test('a block that arrives and settles within one paint still fades in', needsDom, async () => {
    const page = await openPage({ fade: true, content: 'Old text.' });
    await page.paint(1000);
    page.state.message.content += '\n\nBrand new.\n\nThe tail\nis here';
    await page.paint();

    const faded = [...page.el.querySelectorAll('.token-fade')].map((span) => span.textContent).join('');
    assert.match(faded, /Brand new\.\s*The tail\s*is here/);
    assert.ok(!faded.includes('Old'));
});

// ------------------------------------------------------------ split safety and cost

test('constructs that looked unsplittable still settle, and match a full render', needsDom, async (t) => {
    const cases = {
        'top-level <br>': { text: `Intro\n\n<br>\n\n${paragraphs(6)}` },
        '[INFO]: inside a fence': { text: `Log:\n\n\`\`\`\n[INFO]: started\n[WARN]: slow\n\`\`\`\n\n${paragraphs(6)}` },
        'escaped dollar': { text: `It costs \\$5, really.\n\n${paragraphs(6)}`, katex: true },
    };
    for (const [name, { text, katex }] of Object.entries(cases)) {
        await t.test(name, async () => {
            const page = await streamWhole(text, { katex });
            const sizes = page.context.renderedSizes.slice(-2);
            assert.equal(sizes.length, 2);
            assert.ok(Math.max(...sizes) < text.length / 2, `late paints only render the tail, rendered ${sizes}`);
            await page.finish();
            assert.equal(page.html(), page.fullRender(text, false));
        });
    }
});

test('an escaped dollar does not let a formula be cut in half', needsDom, async () => {
    for (const text of ['\\$5 and $x\n\nplus y$ done\n\nend', 'Costs $5 now.\n\n\\$5 and $x\n\nplus y$ done\n\nend']) {
        const page = await streamWhole(text, { katex: true, step: 1 });
        await page.finish();
        assert.equal(page.html(), page.fullRender(text, false));
    }
});

test('a long message that cannot settle is rendered in bounded pieces', needsDom, async (t) => {
    const fenced = 'Code:\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n';
    const cases = {
        'unclosed html': { text: `<p align="center">\n\n${fenced}${paragraphs(400)}` },
        'lone $5 with KaTeX': { text: `It costs $5 now.\n\n${fenced}${paragraphs(400)}`, katex: true },
        'reference definition on top': { text: `[docs]: https://example.com\n\n${fenced}${paragraphs(400)} [docs]` },
    };
    for (const [name, { text, katex }] of Object.entries(cases)) {
        await t.test(name, async () => {
            assert.ok(text.length > 35000);
            const page = await streamWhole(text, { katex, step: 800 });
            const sizes = page.context.renderedSizes;
            assert.ok(Math.max(...sizes) <= 21000, `largest render ${Math.max(...sizes)}`);
            const late = sizes.slice(-10);
            assert.ok(Math.max(...late) <= 9000, `largest late render ${Math.max(...late)}`);
            assert.equal(page.el.querySelectorAll('pre').length, 1, 'the fence was not split');

            await page.finish();
            assert.equal(page.html(), page.fullRender(text, false));
        });
    }
});

test('a blank line inside a fence is never used as a split', needsDom, async () => {
    const text = `<p>\n\n~~~~js\n${'const a = 1;\n\n~~~\n```\n\n'.repeat(900)}~~~~\n\nafter`;
    const page = await streamWhole(text, { step: 2000 });
    assert.equal(page.el.querySelectorAll('pre').length, 1);
    await page.finish();
    assert.equal(page.html(), page.fullRender(text, false));
});

test('blocks that merge while streaming match a full render when finished', needsDom, async () => {
    const text = 'Intro\n<br>\ntext **b**\n- a\n- b\n\nend';
    const page = await streamWhole(text, { step: 1 });
    await page.finish();
    assert.equal(page.html(), page.fullRender(text, false));
});

// ------------------------------------------------------------ late reference links

test('a link whose definition arrives last is linked in the finished message', needsDom, async () => {
    const text = 'Read [the docs][1] first.\nReally.\n\nThen do *this*\nand that.\n\n[1]: https://example.com/docs\n';
    const page = await streamWhole(text);
    assert.ok(page.context.renderedSizes.at(-1) < text.length, 'the link settled before its definition');
    await page.finish();
    assert.equal(page.el.querySelector('a')?.getAttribute('href'), 'https://example.com/docs');
    assert.equal(page.html(), page.fullRender(text, false));
    assert.ok(page.context.renderMarkdownFinal(text, false).includes('href="https://example.com/docs"'), 'cached html is linked');
});

test('stray backticks around a definition do not hide it', needsDom, async () => {
    const text = 'A stray ` tick and [docs][1].\nYes.\n\nMore\nlines.\n\n[1]: https://example.com\n\nAnother ` tick.';
    const page = await streamWhole(text);
    assert.ok(page.context.renderedSizes.at(-1) < text.length, 'the link settled before its definition');
    await page.finish();
    assert.equal(page.html(), page.fullRender(text, false));
});

// ------------------------------------------------------------ live, final, live again

test('live after a different final keeps the whole message', needsDom, async () => {
    const start = 'First block.\n\nSecond block.\n\nThird';
    const page = await streamWhole(start);
    page.state.message.content = 'Replaced.';
    await page.finish();
    assert.equal(page.text(), 'Replaced.');

    page.state.message.content = `${start} goes on`;
    page.state.live = true;
    await page.paint();
    assert.equal(page.html(), page.fullRender(`${start} goes on`, true));
});

test('live after its own final keeps the whole message', needsDom, async () => {
    const page = await streamWhole('First block.\n\nSecond block.\n\nThird');
    await page.finish();
    page.state.live = true;
    page.state.message.content += ' goes on';
    await page.paint();
    assert.equal(page.html(), page.fullRender('First block.\n\nSecond block.\n\nThird goes on', true));
});

// ------------------------------------------------------------ fade_text

test('fade_text repaints a same-length edit anywhere in a long string', async () => {
    const clock = new FakeClock();
    const context = vm.createContext({
        window: { addEventListener() {} },
        localStorage: { getItem: () => null },
        performance: { now: () => clock.now },
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        requestAnimationFrame: (fn) => clock.setTimeout(fn, 1),
        cancelAnimationFrame: clock.clearTimeout,
        Alpine: { mutateDom: (fn) => fn() },
    });
    run(context, 'directives/fade_tail.js');
    run(context, 'directives/fade_text.js');
    context.tokenFadeDuration = () => 0;

    let push;
    const el = { textContent: '' };
    context.fadeTextRender(el, { expression: 'v' }, {
        evaluateLater: () => (receive) => { push = receive; },
        effect: (fn) => fn(),
        cleanup() {},
    });

    const before = 'x'.repeat(100_000);
    push(before);
    for (const at of [20_000, 80_000, 5_000, 0, 50_000, 99_999]) {
        const edited = `${before.slice(0, at)}Z${before.slice(at + 1)}`;
        push(edited);
        await clock.advance(60);
        assert.ok(el.textContent === edited, `edit at ${at} is on screen`);
    }
});

// ------------------------------------------------------------ audio

function loadAudio({ hasBeenActive = true, resumes = true } = {}) {
    const ctx = {
        state: 'suspended',
        currentTime: 0,
        sources: 0,
        async resume() {
            await null;
            if (resumes) this.state = 'running';
        },
    };
    const param = () => ({ setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
    const node = () => ({ connect() {}, disconnect() {}, start() {}, stop() {}, gain: param(), frequency: param(), pan: param(), Q: param() });
    for (const kind of ['Gain', 'BiquadFilter', 'StereoPanner']) ctx[`create${kind}`] = node;
    for (const kind of ['Oscillator', 'BufferSource']) ctx[`create${kind}`] = () => { ctx.sources++; return node(); };

    const context = vm.createContext({
        window: { AudioContext: function () { return ctx; }, addEventListener() {} },
        document: { addEventListener() {} },
        navigator: { userActivation: { hasBeenActive } },
        localStorage: { getItem: () => null },
        Alpine: { store: () => null },
        setTimeout: (fn) => fn(),
        console,
    });
    run(context, 'utils/audio.js');
    const audio = vm.runInContext('AudioManager', context);
    audio.SOUND_DEFAULTS.token = true;
    return { audio, ctx };
}

test('token and typing sounds allocate nothing while the context is suspended', async () => {
    for (const id of ['token', 'typing']) {
        const { audio, ctx } = loadAudio({ resumes: false });
        for (let i = 0; i < 50; i++) audio.play(id);
        await microtasks();
        assert.equal(ctx.sources, 0);
    }
    const { audio, ctx } = loadAudio();
    audio.play('token');
    await microtasks();
    assert.equal(ctx.sources, 0, 'a token sound is not played late');
    audio.play('token');
    assert.ok(ctx.sources > 0, 'and plays once the context runs');
});

test('one-off sounds play once after the context resumes', async () => {
    for (const id of ['send_message', 'response_start', 'completion']) {
        const reference = loadAudio();
        reference.ctx.state = 'running';
        reference.audio.play(id);
        assert.ok(reference.ctx.sources > 0);

        const { audio, ctx } = loadAudio();
        audio.play(id);
        assert.equal(ctx.sources, 0);
        await microtasks();
        assert.equal(ctx.sources, reference.ctx.sources, `${id} played exactly once`);
    }
});

test('one-off sounds stay silent without user activation or when resume does not help', async () => {
    for (const options of [{ hasBeenActive: false }, { resumes: false }]) {
        const { audio, ctx } = loadAudio(options);
        audio.play('send_message');
        await microtasks();
        assert.equal(ctx.sources, 0);
    }
});

// ------------------------------------------------------------ tool results

function loadToolResults() {
    const context = vm.createContext({});
    run(context, 'utils/format.js');
    run(context, 'renderers/tool_results.js');
    return context.toolResultsRenderer;
}

function nest(value, depth) {
    for (let i = 0; i < depth; i++) value = { k: value };
    return value;
}

test('a huge or very deep value below the depth limit renders as a short leaf', () => {
    const render = loadToolResults();
    const values = {
        '50,000 items': nest(Array.from({ length: 50_000 }, (_, i) => i), 6),
        '3,000 levels': nest(1, 3000),
        'too deep for JSON.stringify': nest(1, 100_000),
    };
    for (const [name, value] of Object.entries(values)) {
        const html = render(value);
        assert.ok(html.length < 25_000, `${name}: ${html.length} chars`);
        assert.match(html, /<pre class="json-leaf">[^<]*…[^<]*<\/pre>/, name);
    }
});

test('a small value below the depth limit is shown whole', () => {
    const html = loadToolResults()(nest(['<b>', 2], 6));
    assert.ok(html.includes('<pre class="json-leaf">[\n  &quot;&lt;b&gt;&quot;,\n  2\n]</pre>'));
});
