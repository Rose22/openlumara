// Checks for the streaming/layout and settings fixes in channels/webui.
// The real browser scripts run in a vm sandbox with small DOM stubs, and the
// stubs count layout reads and scroll writes.
//
//   node --test tests/webui/streaming-layout-and-settings.test.mjs
//
// WEBUI_ASSETS_DIR=<dir>/channels/webui/assets/js runs the same checks against
// another tree (used to capture the "before" numbers from origin/dev).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = process.env.WEBUI_ASSETS_DIR
    ?? path.resolve(HERE, '..', '..', 'channels', 'webui', 'assets', 'js');

function makeSandbox(globals = {}) {
    // sandbox time advances one 60Hz frame per runFrames call, so the lerp
    // pump sees realistic dt instead of back-to-back zero-length frames
    const clock = { t: 0 };
    const sandbox = {
        console,
        clock,
        performance: { now: () => clock.t },
        rafQueue: [],
        rafCount: 0,
        timers: [],
        requestAnimationFrame(cb) {
            sandbox.rafCount++;
            sandbox.rafQueue.push({ id: sandbox.rafCount, cb });
            return sandbox.rafCount;
        },
        cancelAnimationFrame(id) {
            sandbox.rafQueue = sandbox.rafQueue.filter((item) => item.id !== id);
        },
        setTimeout(fn, ms = 0) {
            sandbox.rafCount++;
            sandbox.timers.push({ id: sandbox.rafCount, at: clock.t + ms, fn });
            return sandbox.rafCount;
        },
        clearTimeout(id) {
            sandbox.timers = sandbox.timers.filter((t) => t.id !== id);
        },
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        getComputedStyle: () => ({
            paddingLeft: '0px', paddingRight: '0px', fontStyle: 'normal',
            fontWeight: '400', fontSize: '14px', fontFamily: 'monospace',
        }),
        localStorage: { getItem: () => null, setItem() {} },
        document: {
            querySelector: () => null,
            getElementById: () => null,
            addEventListener() {},
            documentElement: { style: {} },
        },
        ...globals,
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    return sandbox;
}

function load(sb, rel) {
    vm.runInContext(fs.readFileSync(path.join(ASSETS, rel), 'utf8'), sb, { filename: rel });
    return sb;
}

// advances the sandbox clock one 60Hz frame per step: due timers fire, then
// the rAF callbacks queued before this step run
function runFrames(sb, max = 1) {
    for (let i = 0; i < max; i++) {
        sb.clock.t += 1000 / 60;
        const due = sb.timers.filter((t) => t.at <= sb.clock.t);
        sb.timers = sb.timers.filter((t) => t.at > sb.clock.t);
        for (const t of due) t.fn();
        const queue = sb.rafQueue.splice(0);
        for (const item of queue) item.cb(sb.clock.t);
    }
}

// runs frames until nothing is queued or scheduled
function settle(sb, maxFrames = 100) {
    for (let i = 0; i < maxFrames && (sb.rafQueue.length || sb.timers.length); i++) {
        runFrames(sb, 1);
    }
}

function report(label, value) {
    console.log(`[bench] ${label}: ${value}`);
}

// ---------------------------------------------------------------- settings

function makeTree(cats, modules, settings) {
    const categories = {};
    for (let c = 0; c < cats; c++) {
        const mods = {};
        for (let m = 0; m < modules; m++) {
            const cfg = {};
            for (let s = 0; s < settings; s++) {
                const kind = s % 3;
                cfg[`setting_${s}`] = kind === 0 ? `value-${c}-${m}-${s}`
                    : kind === 1 ? c * m + s
                    : s % 2 === 0;
            }
            cfg.tags = ['a', 'b', `t${m}`];
            mods[`module_${m}`] = cfg;
        }
        categories[`cat_${c}`] = {
            order: c,
            enabled: ['module_0'],
            disabled: ['module_1'],
            moduleCategories: { module_0: 'group' },
            unsafeModules: {},
            settings: mods,
        };
    }
    return categories;
}

function loadSettings() {
    const sb = load(makeSandbox(), 'stores/settings.js');
    return { sb, store: sb.SETTINGS_STORE };
}

test('settings.hasChanges matches the JSON oracle for every edit shape', () => {
    const { store } = loadSettings();
    store.categories = makeTree(3, 4, 4);
    store._snapshotOriginal();
    const oracle = () => JSON.stringify(store.categories) !== JSON.stringify(store.originalCategories);
    const restore = () => { store.categories = JSON.parse(JSON.stringify(store.originalCategories)); };

    const edits = [
        (c) => { c.cat_0.settings.module_0.setting_0 = 'changed'; },
        (c) => { c.cat_0.settings.module_0.setting_1 = 0; },
        (c) => { c.cat_1.settings.module_2.setting_2 = !c.cat_1.settings.module_2.setting_2; },
        (c) => { c.cat_0.settings.module_0.tags.push('z'); },
        (c) => { c.cat_0.settings.module_0.tags.reverse(); },
        (c) => { c.cat_2.settings.module_1.new_flag = true; },
        (c) => { delete c.cat_2.settings.module_3.setting_2; },
        (c) => { c.cat_0.settings.module_0 = []; },
        (c) => { c.cat_0.settings.module_0.setting_0 = null; },
        (c) => { c.cat_0.enabled.push('module_9'); },
        (c) => { c.cat_0.order = 99; },
        (c) => { c.cat_0.settings.module_0.setting_1 = c.cat_0.settings.module_0.setting_1; }, // no-op
    ];

    for (const [i, edit] of edits.entries()) {
        edit(store.categories);
        assert.equal(store.hasChanges, oracle(), `edit ${i} after apply`);
        restore();
        assert.equal(store.hasChanges, false, `edit ${i} after restore`);
    }

    // edit then undo by hand: the snapshot must still compare equal
    store.categories.cat_0.settings.module_0.setting_0 = 'x';
    assert.equal(store.hasChanges, true);
    store.categories.cat_0.settings.module_0.setting_0 = 'value-0-0-0';
    assert.equal(store.hasChanges, false);
});

// --------------------------------------------------------------- fade_text

function loadFadeText() {
    const sb = makeSandbox({ Alpine: { mutateDom: (fn) => fn() } });
    if (fs.existsSync(path.join(ASSETS, 'directives', 'fade_tail.js'))) {
        load(sb, 'directives/fade_tail.js');
    }
    // paint without fades and without DOM wrapping: this checks value handling only
    sb.tokenFadeDuration = () => 0;
    sb.collectTailTextNodes = () => [];
    sb.wrapTailChars = () => {};
    load(sb, 'directives/fade_text.js');

    const painted = { writes: 0 };
    const el = {
        _text: '',
        innerHTML: '',
        get textContent() { return this._text; },
        set textContent(v) { painted.writes++; this._text = v; },
    };
    const slot = { cb: null };
    sb.fadeTextRender(el, { expression: 'value' }, {
        evaluateLater: () => (cb) => { slot.cb = cb; },
        effect: (fn) => fn(),
        cleanup: () => {},
    }, false);
    return {
        el,
        push: (v) => slot.cb(v),
        settle: () => settle(sb),
        writes: () => painted.writes,
    };
}

test('fade_text repaints exactly when a streamed value changes', () => {
    const f = loadFadeText();
    f.push('abc');
    f.settle();
    assert.equal(f.el.textContent, 'abc');
    f.push('abd'); // same length, small string: exact compare
    f.settle();
    assert.equal(f.el.textContent, 'abd');
    const writes = f.writes();
    f.push('abd'); // identical value paints nothing
    f.settle();
    assert.equal(f.writes(), writes);

    const g = loadFadeText();
    let value = '';
    for (let i = 0; i < 400; i++) { // 100 KB stream
        value += 'x'.repeat(250);
        g.push(value);
        g.settle();
        assert.equal(g.el.textContent, value);
    }
    const longWrites = g.writes();
    g.push(value);
    g.settle();
    assert.equal(g.writes(), longWrites, 'identical long value paints nothing');
    const changed = value.slice(0, -1) + 'Z'; // same length, changed tail
    g.push(changed);
    g.settle();
    assert.equal(g.el.textContent, changed);
});

test('fade_text: 250 KB streamed in 1000 tokens', () => {
    const f = loadFadeText();
    const TOKEN = 'y'.repeat(250);
    let value = '';
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
        value += TOKEN;
        f.push(value);
        f.settle();
    }
    const ms = performance.now() - t0;
    report('fade_text 250 KB stream, 1000 tokens, total', `${ms.toFixed(2)} ms`);
    assert.equal(f.el.textContent.length, 250000);
});

// ------------------------------------------------------------ ui pump

class FakeEl {
    constructor(scrollHeight, clientHeight, top = 0) {
        this._sh = scrollHeight;
        this._ch = clientHeight;
        this._top = top;
        this.reads = { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
        this.writes = [];
        this.isConnected = true;
        this.style = {};
    }
    get scrollTop() { this.reads.scrollTop++; return this._top; }
    get scrollHeight() { this.reads.scrollHeight++; return this._sh; }
    get clientHeight() { this.reads.clientHeight++; return this._ch; }
    scrollTo(opts) {
        this.writes.push(opts.top);
        const max = Math.max(0, this._sh - this._ch);
        this._top = Math.min(Math.max(0, opts.top), max);
    }
    addEventListener() {}
    removeEventListener() {}
}

function loadUi() {
    const sb = load(makeSandbox({ animationPreferences: undefined }), 'stores/ui.js');
    return { sb, store: sb.UI_STORE };
}

test('ui pump: only the idle start reads scrollTop, and nothing reads heights before the frame', () => {
    const { store } = loadUi();
    const el = new FakeEl(5000, 400, 0);
    store._pumpScrollToBottom(el);
    assert.deepEqual(el.reads, { scrollTop: 1, scrollHeight: 0, clientHeight: 0 });

    for (let i = 0; i < 10; i++) store._pumpScrollToBottom(el);
    assert.deepEqual(el.reads, { scrollTop: 1, scrollHeight: 0, clientHeight: 0 });
});

test('ui pump: first frame seeds from its own reads and reaches the bottom', () => {
    const { sb, store } = loadUi();
    const el = new FakeEl(5000, 400, 0);
    store._pumpScrollToBottom(el);
    runFrames(sb, 1);
    assert.equal(store._pumpNeedsInit, false);
    assert.equal(store._pumpPrevHeight, 5000);
    for (let i = 0; i < 3000 && sb.rafQueue.length; i++) runFrames(sb, 1);
    assert.equal(el._top, 4600);
    assert.equal(store._pumpRaf, null);
});

test('ui pump: a hop already at the bottom stops without writing', () => {
    const { store } = loadUi();
    const el = new FakeEl(5000, 400, 4600);
    store._pumpEl = el;
    store._pumpScrollH = 5000;
    store._pumpClientH = 400;
    store._pumpDirty = false;
    store._pumpNeedsInit = false;
    assert.equal(store._lerpHop(16), false);
    assert.equal(el.writes.length, 0);
});

// ------------------------------------------------------------ autoscroll

function loadAutoScroll() {
    const observers = [];
    class FakeObserver {
        constructor(cb) { this.cb = cb; observers.push(this); }
        observe() {}
        disconnect() {}
    }
    const sb = load(makeSandbox({ MutationObserver: FakeObserver }), 'directives/autoscroll.js');
    return { sb, observer: () => observers[observers.length - 1] };
}

test('autoscroll: a non-overflowing box is never written to while streaming', () => {
    const { sb, observer } = loadAutoScroll();
    const el = new FakeEl(100, 200, 0);
    sb.autoScroll(el);
    const rafBefore = sb.rafCount;
    for (let frame = 0; frame < 600; frame++) {
        observer().cb([]);
        runFrames(sb, 1);
    }
    report('autoscroll non-overflow: scroll writes over 600 stream frames', el.writes.length);
    report('autoscroll non-overflow: rAF requests over 600 stream frames', sb.rafCount - rafBefore);
    assert.equal(el.writes.length, 0);
});

test('autoscroll: an overflowing box still follows to the bottom and stops', () => {
    const { sb, observer } = loadAutoScroll();
    const el = new FakeEl(5000, 400, 0);
    sb.autoScroll(el);
    observer().cb([]);
    for (let i = 0; i < 3000 && sb.rafQueue.length; i++) runFrames(sb, 1);
    assert.equal(el._top, 4600);
    assert.equal(sb.rafQueue.length, 0);
});

// ------------------------------------------------------------ peekPreview

class PeekEl {
    constructor(width) { this.w = width; this.isConnected = true; this.widthReads = 0; }
    get clientWidth() { this.widthReads++; return this.w; }
}

const RAW = Array.from({ length: 40 }, (_, i) =>
    `stream line ${i} ${'lorem ipsum dolor '.repeat(8)}`).join('\n');

function loadChat() {
    const measure = { calls: 0 };
    const ctx2d = {
        font: '',
        measureText(s) { measure.calls++; return { width: [...s].length * 7 }; },
    };
    const observers = [];
    class FakeResizeObserver {
        constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); }
        observe(el) { this.targets.push(el); }
        disconnect() { this.targets = []; }
    }
    const peek = { el: null };
    const clock = { t: 1_000_000 };
    const sb = load(makeSandbox({
        ResizeObserver: FakeResizeObserver,
        Date: { now: () => clock.t },
        document: {
            querySelector: (sel) => (sel === '.stream-jump-peek' ? peek.el : null),
            createElement: () => ({ getContext: () => ctx2d }),
            getElementById: () => null,
            addEventListener() {},
        },
    }), 'stores/chat.js');
    return { store: sb.CHAT_STORE, peek, measure, observers };
}

test('peekPreview: a streamed run reads clientWidth once, not per token', () => {
    const c = loadChat();
    const el = new PeekEl(300);
    c.peek.el = el;
    for (let i = 0; i < 1000; i++) c.store.peekPreview(null, `${RAW.slice(0, 200)} ${i}`);
    report('peekPreview clientWidth reads over 1000 tokens', el.widthReads);
    assert.equal(el.widthReads, 1);
    assert.equal(c.observers.length, 1);
    assert.equal(c.observers[0].targets.length, 1);
});

test('peekPreview: identical text at the same width is answered from the memo', () => {
    const c = loadChat();
    c.peek.el = new PeekEl(300);
    const first = c.store.peekPreview(null, RAW);
    const afterFirst = c.measure.calls;
    const second = c.store.peekPreview(null, RAW);
    assert.equal(second, first);
    assert.equal(c.measure.calls, afterFirst, 'memo hit does no measureText');
});

test('peekPreview: a resize invalidates the cache and matches a fresh computation', () => {
    const c = loadChat();
    const el = new PeekEl(300);
    c.peek.el = el;
    const wide = c.store.peekPreview(null, RAW);
    el.w = 120;
    c.observers[0].cb([]); // ResizeObserver reports the new size
    const narrow = c.store.peekPreview(null, RAW);

    const oracle = loadChat();
    oracle.peek.el = new PeekEl(120);
    assert.equal(narrow, oracle.store.peekPreview(null, RAW));
    assert.notEqual(narrow, wide);
    assert.equal(c.store.peekPreview(null, RAW), narrow);
});
