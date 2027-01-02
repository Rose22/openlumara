// Behavior tests for the wave-2 webui leak/churn fixes. Each test loads the real
// browser script into a vm context with a fake clock and stubbed globals.
// Run: node --test tests/webui/js/
// WAVE2_REPO_ROOT=<dir> points the same tests at another checkout (used to
// confirm they fail against the pre-fix sources).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.WAVE2_REPO_ROOT || path.resolve(HERE, '../../..');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeClock() {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    return {
        get now() { return now; },
        setTimeout(fn, ms = 0) {
            const id = nextId++;
            timers.set(id, { at: now + Math.max(0, ms), fn, every: null });
            return id;
        },
        setInterval(fn, ms) {
            const id = nextId++;
            timers.set(id, { at: now + ms, fn, every: ms });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
        clearInterval(id) { timers.delete(id); },
        async advance(ms) {
            const target = now + ms;
            for (;;) {
                let dueId = null;
                for (const [id, t] of timers) {
                    if (t.at <= target && (dueId === null || t.at < timers.get(dueId).at)) dueId = id;
                }
                if (dueId === null) break;
                const due = timers.get(dueId);
                now = due.at;
                if (due.every !== null) due.at += due.every;
                else timers.delete(dueId);
                due.fn();
                await flush();
            }
            now = target;
            await flush();
        },
    };
}

function makeContext(clock, globals = {}) {
    return createContext({
        console: { log() {}, warn() {}, error() {}, info() {} },
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        performance: { now: () => clock.now },
        setImmediate,
        queueMicrotask,
        ...globals,
    });
}

function runFile(ctx, rel) {
    runInContext(readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
}

// a tiny reactive core: proxies track reads per effect, writes re-run subscribers
function miniReactive() {
    let active = null;
    const reactive = (target) => {
        const subs = new Map();
        return new Proxy(target, {
            get(t, k) {
                if (active) {
                    if (!subs.has(k)) subs.set(k, new Set());
                    subs.get(k).add(active);
                }
                return t[k];
            },
            set(t, k, v) {
                t[k] = v;
                for (const e of [...(subs.get(k) ?? [])]) if (e !== active) e.run();
                return true;
            },
        });
    };
    const effect = (fn) => {
        const e = {
            runs: 0,
            run() {
                const prev = active;
                active = e;
                e.runs++;
                try { fn(); } finally { active = prev; }
            },
        };
        e.run();
        return e;
    };
    return { reactive, effect };
}

// -- 1. per-memo tick: a streaming view's tail bump must not re-run other views --

test('streamMemo: a tail bump re-runs only its own memo, never another view', () => {
    const clock = makeClock();
    const { reactive, effect } = miniReactive();
    const ctx = makeContext(clock, { Alpine: { reactive } });
    runFile(ctx, 'channels/webui/assets/js/renderers/custom_tool_views/shared.js');
    const src = reactive({ a: 'x', b: 'y' });
    let outA = null;
    const effA = effect(() => { outA = ctx.streamMemo('A', [src.a], () => 'A:' + src.a); });
    const effB = effect(() => { ctx.streamMemo('B', [src.b], () => 'B:' + src.b); });

    return (async () => {
        await clock.advance(10);
        src.a = 'xx'; // inside the 100ms throttle: keeps old output, schedules a tail bump
        assert.equal(outA, 'A:x');
        await clock.advance(100);
        assert.equal(outA, 'A:xx', 'tail bump re-ran the streaming view');
        assert.equal(effB.runs, 1, 'finished view B was re-evaluated by A\'s tick');
    })();
});

test('streamMemo: evicting a memo with a pending tail wakes its view to rebuild', () => {
    const clock = makeClock();
    const { reactive, effect } = miniReactive();
    const ctx = makeContext(clock, { Alpine: { reactive } });
    runFile(ctx, 'channels/webui/assets/js/renderers/custom_tool_views/shared.js');
    const src = reactive({ e: 'e1' });
    let outE = null;
    effect(() => { outE = ctx.streamMemo('E', [src.e], () => 'E:' + src.e); });
    // a throttled update leaves a tail bump pending on E
    src.e = 'e2';
    assert.equal(outE, 'E:e1');
    // churn enough other memos to evict E while its tail is still pending
    for (let i = 0; i < 24; i++) ctx.streamMemo('filler' + i, [i], () => i);
    assert.equal(outE, 'E:e2', 'evicted streaming view never rebuilt from its live inputs');
});

// -- 2. suspended AudioContext: no nodes allocated per token --

function makeAudioHarness(clock, initialState) {
    const stats = { sources: 0, gains: 0, resumes: 0 };
    const ctxObj = {
        state: initialState,
        currentTime: 0,
        destination: {},
        resume() { stats.resumes++; return Promise.resolve(); },
        createGain() { stats.gains++; return { gain: { value: 1 }, connect() {}, disconnect() {} }; },
        createBufferSource() {
            stats.sources++;
            return { buffer: null, connect() {}, disconnect() {}, start() {}, onended: null };
        },
    };
    const ctx = makeContext(clock, {
        // token sound is off by default; the user enables it through the audio store
        Alpine: { store: () => ({ sounds: { tokenSoundEnabled: true } }) },
        window: { AudioContext: function () { return ctxObj; } },
        document: { addEventListener() {} },
        localStorage: { getItem: () => null },
    });
    runFile(ctx, 'channels/webui/assets/js/utils/audio.js');
    const AudioManager = runInContext('AudioManager', ctx);
    AudioManager.buffers.token = {}; // a decoded token sample, so play() takes the buffer path
    AudioManager.getAudioContext(); // creates the master gain once; count from here on
    stats.gains = 0;
    stats.sources = 0;
    return { AudioManager, ctxObj, stats };
}

test('AudioManager: a suspended context allocates no BufferSource or GainNode per token', async () => {
    const clock = makeClock();
    const { AudioManager, stats } = makeAudioHarness(clock, 'suspended');
    for (let i = 0; i < 50; i++) AudioManager.play('token');
    await clock.advance(0);
    assert.equal(stats.sources, 0, 'BufferSource allocated while suspended');
    assert.equal(stats.gains, 0, 'GainNode allocated while suspended');
    assert.ok(stats.resumes >= 1, 'resume() should still be attempted');
});

test('AudioManager: a running context still plays tokens', async () => {
    const clock = makeClock();
    const { AudioManager, ctxObj, stats } = makeAudioHarness(clock, 'suspended');
    ctxObj.state = 'running';
    for (let i = 0; i < 5; i++) AudioManager.play('token');
    await clock.advance(0);
    assert.equal(stats.sources, 5);
    assert.equal(stats.gains, 5);
});

// -- 3. chat store: one older-fill loop, stagger refs dropped on switch --

function makeChatStore(clock, extra = {}) {
    const blockClasses = [];
    const ctx = makeContext(clock, {
        window: {
            matchMedia: () => ({ matches: false }),
            addEventListener() {},
        },
        localStorage: { getItem: () => null, setItem() {} },
        document: {
            createElement: () => ({ getContext: () => null }),
            querySelectorAll: () => blockClasses,
            body: { offsetHeight: 0 },
            addEventListener() {},
        },
        requestAnimationFrame: (cb) => setImmediate(() => cb(0)),
        Alpine: { nextTick: () => Promise.resolve(), store: () => ({}) },
        ...extra,
    });
    runFile(ctx, 'channels/webui/assets/js/stores/chat.js');
    return { store: ctx.CHAT_STORE, blockClasses };
}

function fakeBlock() {
    const classes = new Set();
    return {
        classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            contains: (c) => classes.has(c),
        },
        style: { setProperty() {}, removeProperty() {} },
    };
}

// the page only ever sees the store through Alpine's proxy, so wrap it with the shipped build
function alpineReactive(target) {
    const ctx = createContext({
        queueMicrotask() {}, // drops the DOM walk alpine queues at load
        addEventListener() {},
        document: { createElement: () => ({}), addEventListener() {} },
        MutationObserver: class {},
        Element: class {},
        ShadowRoot: class {},
    });
    ctx.window = ctx;
    runFile(ctx, 'channels/webui/assets/js/libs/alpine.min.js');
    return ctx.Alpine.reactive(target);
}

test('chat store: overlapping intersect entries run one older-fill loop, not one each', async () => {
    const clock = makeClock();
    const store = alpineReactive(makeChatStore(clock).store);
    store.invalidateMarkerPositions = () => {};
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    store.loadOlderTurns = async function () {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await null;
        await null;
        inFlight--;
        calls++;
        if (calls >= 3) this.hasMoreOlder = false;
    };
    store._lastUnloadAt = -1e9;
    store.hasMoreOlder = true;
    store.loadOlderTurnsFromIntersect();
    store.loadOlderTurnsFromIntersect();
    store.loadOlderTurnsFromIntersect();
    for (let i = 0; i < 50 && store._fillingOlder; i++) await flush();
    assert.equal(maxInFlight, 1, 'concurrent older-page requests');
    assert.equal(calls, 3);
    assert.equal(store._fillingOlder, null, 'guard not released when the loop finished');
});

test('chat store: resetWindow drops the previous chat\'s stagger refs and retires the fill loop', async () => {
    const clock = makeClock();
    const { store, blockClasses } = makeChatStore(clock);
    store.invalidateMarkerPositions = () => {};
    store.selectedChat = 'chat-b';
    const oldBlocks = [fakeBlock(), fakeBlock()];
    blockClasses.push(...oldBlocks);
    // stagger the chat's turns in, as a switch does
    store.staggerTurnEntry('chat-a', 'chat-b', true);
    assert.ok(oldBlocks.every((b) => b.classList.contains('turn-load-in')));

    store._fillingOlder = Symbol('fill');
    store.resetWindow();
    assert.ok(
        oldBlocks.every((b) => !b.classList.contains('turn-load-in')),
        'stagger still holds the previous chat\'s turn blocks after resetWindow',
    );
    assert.equal(store._fillingOlder, null);
});

// -- 4. websocket: one teardown per outage, capped backoff, instant retry on online --

function makeWsHarness(clock) {
    const sockets = [];
    const listeners = {};
    const clears = { count: 0 };
    const stores = {
        ui: {},
        stream: { clear: async () => { clears.count++; } },
        chat: { clearPendingUserMessage() {}, reloadChat: async () => {} },
        system: { restarting: false },
    };
    class FakeSocket {
        constructor(url) {
            this.url = url;
            sockets.push(this);
        }
    }
    FakeSocket.OPEN = 1;
    const ctx = makeContext(clock, {
        WebSocket: FakeSocket,
        Alpine: { store: (name) => stores[name] },
        window: {
            location: { protocol: 'http:', host: 'localhost', pathname: '/', reload() {} },
            matchMedia: () => ({ matches: false }),
            addEventListener: (type, fn) => { listeners[type] = fn; },
        },
        Date,
    });
    runFile(ctx, 'channels/webui/assets/js/services/websockets.js');
    return {
        connect: () => ctx.connectWebSocket(),
        fail: () => sockets.at(-1).onclose({ code: 1006, reason: '' }),
        open: () => sockets.at(-1).onopen(),
        online: () => listeners.online(),
        sockets,
        clears,
    };
}

test('websocket: a run of failed reconnects tears down once and backs off 1s,1.5s,2s,3s,5s,5s', async () => {
    const clock = makeClock();
    const ws = makeWsHarness(clock);
    await ws.connect();
    const delays = [1000, 1500, 2000, 3000, 5000, 5000];
    for (const [i, delay] of delays.entries()) {
        ws.fail();
        await flush();
        await clock.advance(delay - 1);
        assert.equal(ws.sockets.length, i + 1, `retry ${i} fired early`);
        await clock.advance(1);
        assert.equal(ws.sockets.length, i + 2, `retry ${i} did not fire at ${delay}ms`);
    }
    assert.equal(ws.clears.count, 1, 'teardown (stream.clear) ran once per failed attempt');
});

test('websocket: the online event retries immediately, skipping the pending backoff', async () => {
    const clock = makeClock();
    const ws = makeWsHarness(clock);
    await ws.connect();
    for (let i = 0; i < 4; i++) {
        ws.fail();
        await flush();
        await clock.advance(5000); // walk the backoff up to its cap
    }
    const before = ws.sockets.length;
    ws.online();
    await flush();
    assert.equal(ws.sockets.length, before + 1, 'online did not reconnect immediately');
    // the backoff timer that was pending is gone: nothing else connects on its schedule
    await clock.advance(5000);
    assert.equal(ws.sockets.length, before + 1);
});

test('websocket: a successful open resets the backoff and arms a fresh teardown for the next outage', async () => {
    const clock = makeClock();
    const ws = makeWsHarness(clock);
    await ws.connect();
    for (let i = 0; i < 4; i++) {
        ws.fail();
        await flush();
        await clock.advance(5000);
    }
    ws.open();
    await flush();
    ws.fail();
    await flush();
    assert.equal(ws.clears.count, 2, 'new outage after a good open was not torn down');
    const before = ws.sockets.length;
    await clock.advance(999);
    assert.equal(ws.sockets.length, before, 'backoff not reset to 1s after open');
    await clock.advance(1);
    assert.equal(ws.sockets.length, before + 1);
});

// -- 5. animation preferences: coalesce, skip text-only churn, cancel on disable --

function makeAnimationHarness(clock) {
    const observers = [];
    let animationsCalls = 0;
    let rafCalls = 0;
    let cancelled = 0;
    class FakeMutationObserver {
        constructor(callback) {
            this.callback = callback;
            this.disconnected = false;
            observers.push(this);
        }
        observe() { this.disconnected = false; }
        disconnect() { this.disconnected = true; }
    }
    const ctx = makeContext(clock, {
        Node: { ELEMENT_NODE: 1 },
        MutationObserver: FakeMutationObserver,
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
        Element: { prototype: { animate: undefined } },
        document: {
            documentElement: { classList: { toggle() {} }, style: { setProperty() {} } },
            getAnimations: () => { animationsCalls++; return []; },
            addEventListener() {},
        },
        localStorage: {
            getItem: (key) => ({ animationSpeed: '1', animationsEnabled: 'true' })[key] ?? null,
            setItem() {},
        },
        window: { dispatchEvent() {} },
        requestAnimationFrame: (cb) => { rafCalls++; return clock.setTimeout(() => cb(clock.now), 16); },
        cancelAnimationFrame: (id) => { cancelled++; clock.clearTimeout(id); },
    });
    runFile(ctx, 'channels/webui/assets/js/utils/animation_preferences.js');
    return {
        observer: observers[0],
        prefs: ctx.window.animationPreferences,
        counts: () => ({ animationsCalls, rafCalls, cancelled }),
        resetCounts() { animationsCalls = 0; rafCalls = 0; cancelled = 0; },
    };
}

const textMutation = () => ({ addedNodes: [{ nodeType: 3 }] });
const elementMutation = () => ({ addedNodes: [{ nodeType: 1 }] });

test('animation preferences: text-only DOM churn queues no tune frame', async () => {
    const clock = makeClock();
    const h = makeAnimationHarness(clock);
    h.resetCounts();
    h.observer.callback(Array.from({ length: 100 }, textMutation));
    await clock.advance(32);
    assert.equal(h.counts().rafCalls, 0, 'text-only mutations scheduled a tune frame');
    assert.equal(h.counts().animationsCalls, 0, 'document.getAnimations ran for text-only churn');
});

test('animation preferences: a burst of element inserts coalesces into one tune frame', async () => {
    const clock = makeClock();
    const h = makeAnimationHarness(clock);
    h.resetCounts();
    h.observer.callback(Array.from({ length: 100 }, elementMutation));
    await clock.advance(32);
    assert.equal(h.counts().rafCalls, 1, 'burst did not coalesce into one frame');
    assert.equal(h.counts().animationsCalls, 1, 'getAnimations ran more than once for the burst');
});

test('animation preferences: disabling tuning cancels the pending frame and stops observing', async () => {
    const clock = makeClock();
    const h = makeAnimationHarness(clock);
    h.resetCounts();
    h.observer.callback([elementMutation()]);
    assert.equal(h.counts().rafCalls, 1);
    h.prefs.setSpeed(0);
    assert.equal(h.observer.disconnected, true, 'still observing the document after speed reset');
    assert.equal(h.counts().cancelled, 1, 'pending frame was not cancelled on disable');
    await clock.advance(32);
    assert.equal(h.counts().animationsCalls, 0, 'tune ran after disable');
});

// -- 6. coder: re-init destroys the live CodeMirror and its theme listener --

function makeCoderHarness(clock) {
    const themeListeners = new Set();
    const removedWrappers = [];
    let gate = null;
    const ctx = makeContext(clock, {
        localStorage: { getItem: () => null, setItem() {} },
        Alpine: { store: () => ({}) },
        document: {
            addEventListener() {},
            documentElement: { getAttribute: () => null, classList: { contains: () => false } },
            getElementById: () => null,
        },
        window: {
            addEventListener(type, fn) { if (type === 'theme-changed') themeListeners.add(fn); },
            removeEventListener(type, fn) { if (type === 'theme-changed') themeListeners.delete(fn); },
        },
        CodeMirror: function (host, opts) {
            let wrapper = { remove() { removedWrappers.push(wrapper); } };
            const base = {
                options: { ...opts },
                getWrapperElement: () => wrapper,
                getOption: (k) => base.options[k],
                setOption: (k, v) => { base.options[k] = v; },
                getValue: () => base.options.value ?? '',
                on() {},
                focus() {},
            };
            return new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => undefined) });
        },
    });
    runFile(ctx, 'modules/coder/webui/assets/js/coder.js');
    ctx.coderLoadCodeMirror = () => gate ?? Promise.resolve();
    const comp = runInContext('CODER_PANEL', ctx);
    comp.revealPending = () => {};
    comp.applyDiffMarks = () => {};
    comp.clearDiffMarks = () => {};
    comp._cancelAutosave = () => {};
    comp.editor = { content: 'hello', mode: '', dirty: false, saving: false, error: '', saved: '', cmReady: false, maximized: false, vimMode: 'normal', vimSubMode: '' };
    comp.editor_mode = 'standard';
    return {
        comp,
        host: { isConnected: true },
        themeListeners,
        removedWrappers,
        current: () => runInContext('CODER_CM', ctx),
        // makes the next coderLoadCodeMirror() wait; returns the function that releases it
        holdLoad() {
            let release;
            gate = new Promise((resolve) => { release = resolve; });
            return release;
        },
    };
}

test('coder: re-init tears down the live CodeMirror and its theme listener', async () => {
    const clock = makeClock();
    const h = makeCoderHarness(clock);
    await h.comp.initEditor(h.host);
    const first = h.current();
    assert.equal(h.themeListeners.size, 1);
    await h.comp.initEditor(h.host);
    assert.notEqual(h.current(), first);
    assert.equal(h.themeListeners.size, 1, 'old theme-changed listener is still attached');
    assert.equal(h.removedWrappers.length, 1, 'old CodeMirror wrapper is still in the DOM');
});

test('coder: overlapping mounts leave exactly one CodeMirror and one theme listener', async () => {
    const clock = makeClock();
    const h = makeCoderHarness(clock);
    const release = h.holdLoad();
    const a = h.comp.initEditor(h.host);
    const b = h.comp.initEditor(h.host);
    release();
    await Promise.all([a, b]);
    assert.equal(h.themeListeners.size, 1, 'overlapping mount orphaned a theme listener');
    assert.equal(h.removedWrappers.length, 1, 'overlapping mount left a second editor in the DOM');
});
