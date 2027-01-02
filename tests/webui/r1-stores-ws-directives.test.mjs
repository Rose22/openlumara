// Regression tests for the round-1 review findings in the webui stores, websocket
// service, service worker, directives and coder panel.
// Run from the repo root: node --test tests/webui/r1-stores-ws-directives.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadBrowserScript } from './helpers.mjs';

const ROOT = new URL('../../', import.meta.url);
const JS = 'channels/webui/assets/js/';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runFile(context, relPath) {
    vm.runInContext(readFileSync(new URL(relPath, ROOT), 'utf8'), context, { filename: relPath });
}

// the shipped alpine.min.js, minus the DOM walk it queues at load
function loadAlpine(globals = {}) {
    let started = false;
    const context = loadBrowserScript(`${JS}libs/alpine.min.js`, {
        queueMicrotask: (callback) => {
            if (started) queueMicrotask(callback);
            started = true;
        },
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        Element: class {},
        ShadowRoot: class {},
        addEventListener() {},
        ...globals,
        document: {
            createElement: () => ({ getContext: () => null }),
            addEventListener() {},
            getElementById: () => null,
            querySelectorAll: () => [],
            ...globals.document,
        },
    });
    return { context, Alpine: context.Alpine };
}

function loadReactiveChatStore() {
    const { context, Alpine } = loadAlpine({
        matchMedia: () => ({ matches: false }),
        localStorage: { getItem: () => null, setItem() {} },
        requestAnimationFrame: (callback) => setImmediate(() => callback(0)),
    });
    runFile(context, `${JS}stores/chat.js`);
    Alpine.store('chat', context.CHAT_STORE);
    return { context, Alpine, chat: Alpine.store('chat') };
}

// a clock that owns both Date and the timers. sleep() jumps Date while timers stand still,
// the way a suspended laptop does
function makeClock() {
    let now = 1_000_000;
    let nextId = 1;
    const timers = new Map();
    const clock = {
        Date: class extends Date { static now() { return now; } },
        setTimeout(fn, ms = 0) { timers.set(nextId, { at: now + ms, fn }); return nextId++; },
        clearTimeout(id) { timers.delete(id); },
        async advance(ms) {
            const target = now + ms;
            for (;;) {
                const due = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]);
                now = Math.max(now, due[1].at);
                due[1].fn();
                await flush();
            }
            now = target;
        },
        sleep(ms) { now += ms; },
    };
    return clock;
}

// -- chat.js: loading older turns through a real reactive store --

test('chat store: scrolling up loads older turns through the real Alpine proxy', async () => {
    const { Alpine, chat } = loadReactiveChatStore();
    assert.notEqual(Alpine.raw(chat), chat, 'the store must really be an Alpine proxy');

    let pages = 0;
    chat.loadOlderTurns = async function () {
        pages++;
        if (pages === 3) this.hasMoreOlder = false;
    };
    chat._lastUnloadAt = -1e9;
    chat.hasMoreOlder = true;

    chat.loadOlderTurnsFromIntersect();
    chat.loadOlderTurnsFromIntersect();
    // Alpine.nextTick waits on a real timer, so poll with one
    for (let i = 0; i < 100 && chat._fillingOlder; i++) await sleep(5);

    assert.equal(pages, 3, 'every older page is fetched while the trigger stays in view');
    assert.equal(chat._fillingOlder, null, 'the guard is released for the next scroll up');
});

test('chat store: a fill retired by resetWindow does not release the next chat\'s fill', async () => {
    const { chat } = loadReactiveChatStore();
    const gates = [];
    chat.loadOlderTurns = () => new Promise((resolve) => gates.push(resolve));
    const startFill = () => {
        chat._lastUnloadAt = -1e9;
        chat.hasMoreOlder = true;
        chat.loadOlderTurnsFromIntersect();
    };

    startFill();
    chat.resetWindow();
    startFill();
    assert.equal(gates.length, 2);

    gates[0]();
    await sleep(50);

    assert.equal(gates.length, 2, 'the retired loop must not fetch again');
    assert.notEqual(chat._fillingOlder, null, 'the live loop still holds the guard');
});

// -- ui.js: an upward jump between a pump start and its first hop --

function loadPump(scrollTop) {
    const frames = new Map();
    let nextFrameId = 1;
    const context = loadBrowserScript(`${JS}stores/ui.js`, {
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        localStorage: { getItem: () => null },
        document: { getElementById: () => el },
        Alpine: { nextTick: (callback) => callback() },
        requestAnimationFrame: (callback) => { frames.set(nextFrameId, callback); return nextFrameId++; },
        cancelAnimationFrame: (id) => frames.delete(id),
        innerWidth: 1280,
    });
    const listeners = {};
    const el = {
        style: {},
        scrollTop,
        scrollHeight: 5000,
        clientHeight: 400,
        scrollTo({ top }) { this.scrollTop = Math.min(top, this.scrollHeight - this.clientHeight); },
        addEventListener: (type, callback) => { listeners[type] = callback; },
    };
    let now = performance.now();
    return {
        store: context.UI_STORE,
        el,
        // the browser moves the element and then fires scroll, before the next frame's callbacks
        userScrollTo(top) { el.scrollTop = top; listeners.scroll?.(); },
        fireScroll() { listeners.scroll?.(); },
        runFrames(count) {
            for (let i = 0; i < count; i++) {
                now += 1000 / 60;
                for (const [id, callback] of [...frames]) {
                    frames.delete(id);
                    callback(now);
                }
                listeners.scroll?.();
            }
        },
    };
}

test('ui pump: a jump up before the very first hop is not pulled back down', () => {
    const { store, el, userScrollTo, runFrames } = loadPump(4600);
    store._updateShouldScroll(el); // what onScroll and the chat-load chase run before any pump
    el.scrollHeight = 5100;

    store._pumpScrollToBottom(el);
    userScrollTo(1000);
    runFrames(60);

    assert.equal(el.scrollTop, 1000);
    assert.equal(store.shouldScroll, false);
});

test('ui pump: a jump up before the first hop of a later pump is not pulled back down', () => {
    const { store, el, userScrollTo, runFrames } = loadPump(4500);
    store._updateShouldScroll(el);
    store._pumpScrollToBottom(el);
    runFrames(200);
    assert.equal(el.scrollTop, 4600, 'the first pump settles at the bottom');

    el.scrollHeight = 5100;
    store._pumpScrollToBottom(el);
    userScrollTo(1000);
    runFrames(60);

    assert.equal(el.scrollTop, 1000);
});

test('ui pump: without a jump it still glides to the bottom', () => {
    const { store, el, runFrames } = loadPump(4000);
    store._updateShouldScroll(el);
    store._pumpScrollToBottom(el);
    runFrames(200);
    assert.equal(el.scrollTop, 4600);
    assert.equal(store._pumpRaf, null);
});

function settledPump() {
    const pump = loadPump(4500);
    pump.store._updateShouldScroll(pump.el);
    pump.store._pumpScrollToBottom(pump.el);
    pump.runFrames(200);
    assert.equal(pump.el.scrollTop, 4600);
    assert.equal(pump.store._pumpRaf, null);
    return pump;
}

test('ui pump: scroll anchoring just before an idle start does not stop auto-follow', () => {
    const lost = [];
    for (const shrink of [100, 150, 200, 400, 600]) {
        for (const grow of [200, 300, 400]) {
            const { store, el, fireScroll, runFrames } = settledPump();

            // one mutation: content above shrinks, anchoring follows it, content below grows
            el.scrollHeight += grow - shrink;
            el.scrollTop -= shrink;
            store._pumpScrollToBottom(el);
            fireScroll(); // the browser reports the anchoring move only now

            const followed = store._pumpRaf !== null && store.shouldScroll;
            runFrames(300);
            const atBottom = el.scrollTop === el.scrollHeight - el.clientHeight;
            if (!followed || !atBottom || !store.shouldScroll) lost.push(`-${shrink}/+${grow}`);
        }
    }
    assert.deepEqual(lost, []);
});

test('ui pump: a single upward jump right after the pump arms still aborts it', () => {
    for (const [name, top] of [['PageUp', 4250], ['Home', 0], ['scrollbar', 2000]]) {
        const { store, el, userScrollTo, runFrames } = settledPump();
        el.scrollHeight += 300;
        store._pumpScrollToBottom(el);
        userScrollTo(top);

        assert.equal(store._pumpRaf, null, name);
        assert.equal(store.shouldScroll, false, name);
        runFrames(60);
        assert.equal(el.scrollTop, top, name);
    }
});

test('ui pump: calls during a glide read no layout', () => {
    const { store, el, runFrames } = loadPump(1000);
    store._pumpScrollToBottom(el);
    runFrames(3);
    assert.notEqual(store._pumpRaf, null);

    const reads = [];
    for (const key of ['scrollTop', 'scrollHeight', 'clientHeight']) {
        let value = el[key];
        Object.defineProperty(el, key, {
            get() { reads.push(key); return value; },
            set(next) { value = next; },
        });
    }
    for (let i = 0; i < 20; i++) store._pumpScrollToBottom(el);
    assert.deepEqual(reads, []);

    runFrames(1);
    assert.ok(reads.includes('scrollHeight'), 'the next frame does the measuring');
});

// a pump caught mid-glide, a few hops in and still far from the bottom
function glidingPump() {
    const pump = loadPump(1000);
    pump.store.scrollToBottom();
    pump.runFrames(5);
    assert.notEqual(pump.store._pumpRaf, null);
    assert.ok(pump.el.scrollTop < 4000);
    return pump;
}

test('ui pump: scroll anchoring mid-glide does not stop auto-follow while tokens arrive', () => {
    const lost = [];
    for (const shrink of [100, 150, 200, 400, 600]) {
        for (const grow of [200, 300, 400, 700]) {
            const { store, el, fireScroll, runFrames } = glidingPump();

            // one mutation: content above shrinks, anchoring follows it, content below grows
            store.scrollToBottom(); // runs before Alpine flushes the token into the DOM
            el.scrollHeight += Math.max(grow - shrink, 0);
            if (el.style.overflowAnchor !== 'none') el.scrollTop -= shrink;
            fireScroll(); // the browser reports the anchoring move only now

            const followed = store._pumpRaf !== null && store.shouldScroll;
            runFrames(300);
            const atBottom = el.scrollTop === el.scrollHeight - el.clientHeight;
            assert.equal(el.style.overflowAnchor, '', 'anchoring is back once the pump stops');
            if (!followed || !atBottom || !store.shouldScroll) lost.push(`-${shrink}/+${grow}`);
        }
    }
    assert.deepEqual(lost, []);
});

test('ui pump: a jump up mid-glide still aborts during a 5 ms token stream', () => {
    for (const [name, distance] of [['ArrowUp', 40], ['PageUp', 350], ['scrollbar', 800], ['Home', Infinity]]) {
        // a 60Hz frame holds about three 5 ms tokens: jump after the 1st, 2nd or 3rd
        for (const tokensBefore of [1, 2, 3]) {
            const { store, el, fireScroll, runFrames } = glidingPump();
            const label = `${name} after token ${tokensBefore}`;
            const top = Math.max(0, el.scrollTop - distance);

            for (let token = 1; token <= 3; token++) {
                el.scrollHeight += 20;
                store.scrollToBottom();
                if (token === tokensBefore) el.scrollTop = top;
            }
            fireScroll();

            assert.equal(store._pumpRaf, null, label);
            assert.equal(store.shouldScroll, false, label);
            for (let token = 0; token < 12; token++) {
                store.scrollToBottom();
                if (token % 3 === 2) runFrames(1);
            }
            assert.equal(el.scrollTop, top, label);
        }
    }
});

test('ui pump: a jump up in the first frame after switching to a shorter chat still aborts', () => {
    const { store, el, userScrollTo, runFrames } = settledPump(); // the 5000px chat
    el.scrollHeight = 1500;
    userScrollTo(1100); // the browser clamps to the new bottom

    store.scrollToBottom();
    userScrollTo(300);

    assert.equal(store._pumpRaf, null);
    assert.equal(store.shouldScroll, false);
    runFrames(60);
    assert.equal(el.scrollTop, 300);
});

test('ui pump: mid-glide tokens read scrollTop at most once per frame and never a height', () => {
    const { store, el, runFrames } = glidingPump();
    const reads = { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
    for (const key of Object.keys(reads)) {
        let value = el[key];
        Object.defineProperty(el, key, {
            get() { reads[key]++; return value; },
            set(next) { value = next; },
        });
    }

    for (let frame = 0; frame < 3; frame++) {
        Object.assign(reads, { scrollTop: 0, scrollHeight: 0, clientHeight: 0 });
        for (let token = 0; token < 20; token++) store.scrollToBottom();
        assert.ok(reads.scrollTop <= 1, `frame ${frame}`);
        assert.equal(reads.scrollHeight + reads.clientHeight, 0, `frame ${frame}`);
        runFrames(1);
    }
});

// -- websockets.js: reload rule, stale sockets, sidebar refresh on reconnect --

function loadWs({ system = { restarting: false } } = {}) {
    const clock = makeClock();
    const sockets = [];
    const counts = { pageReloads: 0, sidebarReloads: 0 };
    const gates = [];
    const stores = {
        ui: {},
        system,
        stream: { async clear() {} },
        chat: {
            selectedChat: 'active',
            clearPendingUserMessage() {},
            async reloadChat() {},
            reloadChats() { counts.sidebarReloads++; return new Promise((resolve) => gates.push(resolve)); },
        },
    };
    class FakeSocket {
        static OPEN = 1;
        constructor() { this.closeListeners = []; sockets.push(this); }
        addEventListener(type, callback) { if (type === 'close') this.closeListeners.push(callback); }
        close() {}
        // listeners registered before the onclose property was assigned run first
        async drop(code = 1006) {
            for (const callback of this.closeListeners) callback();
            await this.onclose?.({ code, reason: '' });
        }
    }
    const listeners = {};
    const context = loadBrowserScript(`${JS}services/websockets.js`, {
        console: { log() {}, error() {} },
        Date: clock.Date,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        setInterval: () => 0,
        clearInterval() {},
        WebSocket: FakeSocket,
        Alpine: { store: (name) => stores[name] },
        location: { protocol: 'http:', host: 'localhost', pathname: '/', reload() { counts.pageReloads++; } },
        matchMedia: () => ({ matches: false }),
        addEventListener: (type, callback) => { listeners[type] = callback; },
    });
    return {
        api: context,
        clock,
        sockets,
        counts,
        stores,
        online: () => listeners.online(),
        finishSidebarReload: async () => { gates.shift()(); await flush(); },
        async open() { const done = sockets.at(-1).onopen(); await flush(); return done; },
        async connect() { await context.connectWebSocket(); await this.open(); },
    };
}

// drops the live socket and refuses every retry until outageMs have passed
async function outage(ws, outageMs) {
    let elapsed = 0;
    let refused = ws.sockets.length;
    await ws.sockets.at(-1).drop();
    while (true) {
        await ws.clock.advance(50);
        elapsed += 50;
        if (ws.sockets.length === refused) continue;
        refused = ws.sockets.length;
        if (elapsed >= outageMs) break;
        await ws.sockets.at(-1).drop();
    }
    await ws.open();
}

for (const seconds of [2, 6, 15, 30]) {
    test(`websocket: a ${seconds}s outage reconnects without reloading the page`, async () => {
        const ws = loadWs();
        await ws.connect();
        await outage(ws, seconds * 1000);
        assert.equal(ws.counts.pageReloads, 0);

        await outage(ws, seconds * 1000);
        assert.equal(ws.counts.pageReloads, 0, 'nor on a second outage');
    });
}

test('websocket: a device that slept 10s past its retry reloads the page', async () => {
    const ws = loadWs();
    await ws.connect();
    await ws.sockets.at(-1).drop();
    ws.clock.sleep(10_000);
    await ws.clock.advance(0);
    await ws.open();
    assert.equal(ws.counts.pageReloads, 1);
});

test('websocket: a slept device also reloads after the backoff reached its cap', async () => {
    const ws = loadWs();
    await ws.connect();
    for (let i = 0; i < 6; i++) {
        await ws.sockets.at(-1).drop();
        await ws.clock.advance(5000);
    }
    await ws.sockets.at(-1).drop();
    ws.clock.sleep(5000 + 10_000);
    await ws.clock.advance(0);
    await ws.open();
    assert.equal(ws.counts.pageReloads, 1);
});

test('websocket: an online event that cuts a retry short does not reload the page', async () => {
    const ws = loadWs();
    await ws.connect();
    for (let i = 0; i < 6; i++) {
        await ws.sockets.at(-1).drop();
        await ws.clock.advance(5000);
    }
    await ws.sockets.at(-1).drop();
    await ws.clock.advance(4000);
    ws.online();
    await flush();
    await ws.open();
    assert.equal(ws.counts.pageReloads, 0);
});

test('websocket: a server that announced its shutdown still reloads the page', async () => {
    const ws = loadWs();
    await ws.connect();
    await ws.api.handleWebSocketMessage({ type: 'shutdown' });
    await outage(ws, 2000);
    assert.equal(ws.counts.pageReloads, 1);
});

test('websocket: a stale socket closing late keeps the new socket\'s queued sidebar reload', async () => {
    const ws = loadWs();
    await ws.connect();
    const stale = ws.sockets.at(-1);
    await ws.connect(); // replaces the live socket
    assert.notEqual(ws.sockets.at(-1), stale);
    await ws.finishSidebarReload(); // the reconnect refresh
    await ws.clock.advance(250);

    const before = ws.counts.sidebarReloads;
    ws.api.scheduleBackgroundChatsReload(ws.stores.chat);
    ws.api.scheduleBackgroundChatsReload(ws.stores.chat);
    await stale.drop(1000);
    await ws.finishSidebarReload();
    await ws.clock.advance(250);

    assert.equal(ws.counts.sidebarReloads - before, 2, 'the trailing reload still runs');
});

test('websocket: the live socket closing still drops its queued sidebar reload', async () => {
    const ws = loadWs();
    await ws.connect();
    ws.api.scheduleBackgroundChatsReload(ws.stores.chat);
    ws.api.scheduleBackgroundChatsReload(ws.stores.chat);
    await ws.sockets.at(-1).drop();
    await ws.finishSidebarReload();
    await ws.clock.advance(500);
    assert.equal(ws.counts.sidebarReloads, 1);
});

test('websocket: only a reconnect refreshes the sidebar list', async () => {
    const ws = loadWs();
    await ws.connect();
    assert.equal(ws.counts.sidebarReloads, 0, 'the first connect follows the boot load');

    await outage(ws, 2000);
    assert.equal(ws.counts.sidebarReloads, 1);
});

// -- system.js + the ready handler: a load in flight from before the drop --

function loadSystem() {
    const requests = [];
    const { context, Alpine } = loadAlpine({
        console: { log() {}, error() {} },
        ADMIN_SETTINGS_DISABLED: true, // one request per load
        simpleApiFetch: (url) => new Promise((resolve, reject) => requests.push({ url, resolve, reject })),
        matchMedia: () => ({ matches: false }),
        localStorage: { getItem: () => null, setItem() {} },
    });
    runFile(context, `${JS}stores/system.js`);
    runFile(context, `${JS}services/websockets.js`);
    for (const name of ['ui', 'chat', 'stream']) Alpine.store(name, {});
    Alpine.store('system', context.SYSTEM_STORE);
    return {
        requests,
        system: Alpine.store('system'),
        ready: () => context.handleWebSocketMessage({ type: 'ready' }),
    };
}

test('ready: a reconnect recovers when the load from before the drop fails', async () => {
    const { requests, system, ready } = loadSystem();
    const boot = system.loadData();
    requests[0].resolve({ max_context: 1 });
    await boot;
    await ready();
    assert.equal(requests.length, 1, 'the first ready reuses the boot load');

    const preDrop = system.loadData();
    preDrop.catch(() => {});
    const handled = ready();
    requests[1].reject(new Error('socket hang up'));
    await flush();
    assert.equal(requests.length, 3, 'ready starts a load of its own');
    requests[2].resolve({ max_context: 2 });
    await handled;

    assert.equal(system.data.max_context, 2);
    assert.equal(system._loadedOnce, true);
});

test('ready: the first ready retries a boot load that fails while it waits', async () => {
    const { requests, system, ready } = loadSystem();
    system.loadData().catch(() => {});
    const handled = ready();
    requests[0].reject(new Error('503'));
    await flush();
    assert.equal(requests.length, 2);
    requests[1].resolve({ max_context: 3 });
    await handled;
    assert.equal(system.data.max_context, 3);
});

test('ready: the first ready does not repeat a boot load that succeeds while it waits', async () => {
    const { requests, system, ready } = loadSystem();
    system.loadData();
    const handled = ready();
    requests[0].resolve({ max_context: 4 });
    await handled;
    assert.equal(requests.length, 1);
});

// -- theming.js: --button-text for a --button-bg that points at another variable --

function applyTheme(theme) {
    const vars = new Map();
    let styleReads = 0;
    const resolve = (name) => (vars.get(name) ?? '').replace(/var\((--[\w-]+)\)/g, (_, ref) => resolve(ref));
    const context = loadBrowserScript(`${JS}stores/theming.js`, {
        localStorage: { getItem: () => null, setItem() {} },
        document: {
            documentElement: { style: { setProperty: (name, value) => vars.set(name, value) }, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, dataset: {} },
            getElementById: () => null,
        },
        getComputedStyle: () => { styleReads++; return { getPropertyValue: (name) => ` ${resolve(name)}` }; },
        TOKEN_FADE_DEFAULT_MS: 350, // defined by directives/fade_tail.js
        CustomEvent: class {},
        dispatchEvent() {},
    });
    const store = context.THEME_STORE;
    store.themeCssStatus = { mine: false };
    store.themeCache = { base: { '--button-bg': '#000000' }, mine: { dark: theme } };
    store.apply('mine', 'dark');
    return { label: vars.get('--button-text'), styleReads };
}

test('theming: a var() button background gets a readable label', () => {
    assert.equal(applyTheme({ '--accent': '#ffee88', '--button-bg': 'var(--accent)' }).label, '#18181b');
    assert.equal(applyTheme({ '--accent': '#101040', '--button-bg': 'var(--accent)' }).label, '#fafafa');
});

test('theming: a literal button background never reads computed style', () => {
    assert.deepEqual(applyTheme({ '--button-bg': '#ffee88' }), { label: '#18181b', styleReads: 0 });
});

// -- prompt_marker.js: mounting inside an effect --

test('prompt marker: mounting a marker does not subscribe the surrounding effect to the store', async () => {
    const { context, Alpine, chat } = loadReactiveChatStore();
    context.document.getElementById = () => ({ id: 'messages' });
    context.IntersectionObserver = class { observe() {} unobserve() {} };
    runFile(context, `${JS}directives/prompt_marker.js`);

    let runs = 0;
    Alpine.effect(() => {
        runs++;
        if (runs > 20) return; // a self-triggering effect would spin forever
        context.promptMarker({ id: runs }, () => {});
    });
    chat._markerPos = new Map([[1, {}]]);
    chat.invalidateMarkerPositions();
    for (let i = 0; i < 5; i++) await flush();

    assert.equal(runs, 1);
});

test('prompt marker: mounting still invalidates the cached positions', () => {
    const { context, chat } = loadReactiveChatStore();
    context.document.getElementById = () => ({ id: 'messages' });
    context.IntersectionObserver = class { observe() {} unobserve() {} };
    runFile(context, `${JS}directives/prompt_marker.js`);

    chat._markerPos = new Map([[1, {}]]);
    chat._markerEls = [];
    context.promptMarker({ id: 0 }, () => {});

    assert.equal(chat._markerPos.size, 0);
    assert.equal(chat._markerEls, null);
});

// -- coder.js: diff marks waiting for the editor survive a re-init --

test('coder: re-init keeps the diff marks that are waiting to be applied', async () => {
    const lineClasses = [];
    const context = loadBrowserScript('modules/coder/webui/assets/js/coder.js', {
        localStorage: { getItem: () => null, setItem() {} },
        Alpine: { store: () => ({}) },
        document: {
            addEventListener() {},
            documentElement: { getAttribute: () => null, classList: { contains: () => false } },
            getElementById: () => null,
        },
        addEventListener() {},
        removeEventListener() {},
        CodeMirror: function () {
            const cm = {
                getWrapperElement: () => ({ remove() {} }),
                getValue: () => 'one\ntwo\nthree',
                lastLine: () => 2,
                getLineHandle: (line) => ({ line }),
                addLineClass: (handle, where, name) => lineClasses.push([handle.line, name]),
                getOption: () => [],
            };
            return new Proxy(cm, { get: (target, key) => target[key] ?? (() => undefined) });
        },
    });
    context.coderLoadCodeMirror = () => Promise.resolve();
    const panel = vm.runInContext('CODER_PANEL', context);
    panel.editor = { content: '', mode: '', error: '' };
    panel.editor_mode = 'standard';
    const host = { isConnected: true };

    await panel.initEditor(host);
    panel.setDiffMarks({ adds: [2], dels: [], label: 'changes' }); // content not fetched yet, so they wait
    assert.deepEqual(lineClasses, []);

    await panel.initEditor(host); // teardown syncs the text back, so the new editor can apply them

    assert.deepEqual(lineClasses, [[1, 'cm-diff-add']]);
    assert.equal(panel.diff.active, true);
    assert.equal(panel.diff.count, 1);
});
