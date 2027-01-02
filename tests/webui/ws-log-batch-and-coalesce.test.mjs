// run from the repo root:
//   node --test tests/webui/ws-log-batch-and-coalesce.test.mjs
//
// loads the real browser scripts into a vm context with stubbed globals, so the
// assertions run the shipped code, not a copy of it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WS_SRC = fs.readFileSync(path.join(ROOT, 'channels/webui/assets/js/services/websockets.js'), 'utf8');
const SD_SRC = fs.readFileSync(path.join(ROOT, 'modules/stable_diffusion/webui/assets/js/sd_images.js'), 'utf8');

const plain = (v) => JSON.parse(JSON.stringify(v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeChatStore(reloads) {
    return {
        selectedChat: 'active',
        chat: null,
        reloadChats: async () => { reloads.count++; await sleep(20); },
        reloadChat: async () => {},
        pulseChatActivity() {},
        clearPendingUserMessage() {},
        setPendingUserMessage() {},
        supersedePendingUserMessage() {},
    };
}

function loadWebsockets({ logs = [], reloads = { count: 0 } } = {}) {
    const stores = {
        stream: { chatTitles: {}, streamingChatIds: [], chatStates: {}, clear() {} },
        chat: makeChatStore(reloads),
        ui: {},
        system: { logs },
    };
    const ctx = {
        console,
        Promise,
        JSON,
        Date,
        Math,
        Error,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        matchMedia: () => ({}),
        addEventListener() {},
        Alpine: { store: (name) => stores[name] },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(WS_SRC, ctx);
    return {
        stores,
        api: vm.runInContext(
            '({ handleWebSocketMessage, scheduleBackgroundChatsReload, cancelBackgroundChatsReload, connectWebSocket })',
            ctx,
        ),
        ctx,
    };
}

test('log_batch appends every entry with category and message intact', async () => {
    const { api, stores } = loadWebsockets({ logs: [] });
    await api.handleWebSocketMessage({
        type: 'log_batch',
        entries: [
            { category: 'agent', message: 'one' },
            { category: 'tool', message: 'two' },
            { category: 'agent', message: 'three' },
        ],
    });
    assert.deepEqual(plain(stores.system.logs), [
        { category: 'agent', message: 'one' },
        { category: 'tool', message: 'two' },
        { category: 'agent', message: 'three' },
    ]);
});

test('log_batch keeps the log buffer capped at 1000 entries', async () => {
    const existing = Array.from({ length: 999 }, (_, i) => ({ category: 'old', message: String(i) }));
    const { api, stores } = loadWebsockets({ logs: existing });
    const entries = Array.from({ length: 5 }, (_, i) => ({ category: 'new', message: `n${i}` }));
    await api.handleWebSocketMessage({ type: 'log_batch', entries });

    const logs = plain(stores.system.logs);
    assert.ok(logs.length <= 1000, `expected cap, got ${logs.length}`);
    assert.equal(logs.length, 500);
    assert.deepEqual(logs.slice(-5), entries);
});

test('single log frame still appends one line', async () => {
    const { api, stores } = loadWebsockets({ logs: [] });
    await api.handleWebSocketMessage({ type: 'log', category: 'system', message: 'hi' });
    assert.deepEqual(plain(stores.system.logs), [{ type: 'log', category: 'system', message: 'hi' }]);
});

test('10 rapid background pushes coalesce into at most 2 sidebar reloads', async () => {
    const reloads = { count: 0 };
    const { api, stores } = loadWebsockets({ reloads });
    // chat_id differs from selectedChat, so these take the background path
    await Promise.all(
        Array.from({ length: 10 }, () =>
            api.handleWebSocketMessage({ type: 'push', chat_id: 'background-chat' })),
    );
    await sleep(300); // let any trailing run finish
    assert.equal(reloads.count, 2);
    assert.equal(stores.chat.selectedChat, 'active');
});

test('a single background push still reloads immediately', async () => {
    const reloads = { count: 0 };
    const { api } = loadWebsockets({ reloads });
    await api.handleWebSocketMessage({ type: 'push', chat_id: 'background-chat' });
    assert.equal(reloads.count, 1);
});

test('cancelBackgroundChatsReload drops the queued trailing reload', async () => {
    const reloads = { count: 0 };
    const { api } = loadWebsockets({ reloads });
    const first = api.handleWebSocketMessage({ type: 'push', chat_id: 'background-chat' });
    const queued = api.handleWebSocketMessage({ type: 'push', chat_id: 'background-chat' });
    await sleep(5); // first reload is in flight, second is queued behind it
    api.cancelBackgroundChatsReload();
    await first;
    await queued; // must resolve, not hang
    await sleep(400);
    assert.equal(reloads.count, 1);
});

test('socket close cancels a queued background reload', async () => {
    const reloads = { count: 0 };
    const sockets = [];
    const { api, ctx } = loadWebsockets({ reloads });
    ctx.WebSocket = class {
        constructor(url) {
            this.url = url;
            this.listeners = {};
            sockets.push(this);
        }
        addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
        // fires only the addEventListener('close') path, the one the app relies on
        dispatchCloseListeners(event) { (this.listeners.close ?? []).forEach((fn) => fn(event)); }
        close() {}
    };
    ctx.location = { protocol: 'http:', host: 'localhost', pathname: '/' };
    ctx.window.location = ctx.location;
    ctx.window.apiToken = '';

    await api.connectWebSocket();
    const first = api.handleWebSocketMessage({ type: 'push', chat_id: 'background-chat' });
    const queued = api.handleWebSocketMessage({ type: 'push', chat_id: 'background-chat' });
    await sleep(5);
    sockets[0].dispatchCloseListeners({ code: 1000, reason: '' });
    await first;
    await queued;
    await sleep(400);
    assert.equal(reloads.count, 1);
});

function loadSd() {
    const timers = [];
    const messages = {
        scans: 0,
        querySelectorAll() { this.scans++; return []; },
        querySelector() { return null; },
    };
    const observers = [];
    const ctx = {
        console,
        Promise,
        JSON,
        Date,
        Math,
        Error,
        Object,
        Array,
        String,
        Number,
        setInterval: () => 0,
        clearInterval() {},
        clearTimeout() {},
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        fetch: () => new Promise(() => {}),
        requestAnimationFrame: () => 0,
        document: {
            readyState: 'complete',
            documentElement: { classList: { contains: () => false } },
            getElementById: (id) => (id === 'messages' ? messages : null),
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener() {},
        },
        MutationObserver: class {
            constructor(cb) { this.cb = cb; observers.push(this); }
            observe(target, opts) { this.target = target; this.opts = opts; }
        },
        addEventListener() {},
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(SD_SRC, ctx);
    const observer = observers.find((o) => o.target === messages);
    assert.ok(observer, 'sd_images.js should observe #messages');
    timers.length = 0; // drop whatever boot armed; only the observer's timers matter
    return { observer, timers, messages };
}

const textNode = () => ({ nodeType: 3 });
const elem = (classes = [], firstElementChild = null) => ({
    nodeType: 1,
    classList: { contains: (c) => classes.includes(c) },
    firstElementChild,
});
const rec = (added = [], removed = []) => ({ addedNodes: added, removedNodes: removed });

test('SD observer ignores streamed text and token-fade mutations', () => {
    const { observer, timers } = loadSd();
    observer.cb([rec([textNode()])]);
    observer.cb([rec([elem(['token-fade'])])]);
    observer.cb([rec([], [textNode()]), rec([elem(['token-fade'])], [textNode()])]);
    assert.equal(timers.length, 0);
});

test('SD observer still refills for real SD nodes', () => {
    const { observer, timers, messages } = loadSd();
    observer.cb([rec([elem(['sd-img-wrap', 'sd-img-left'])])]);
    assert.equal(timers.length, 1);
    timers[0].fn();
    assert.ok(messages.scans >= 1, 'sdFillImgs should have scanned #messages');
});

test('SD observer treats a token-fade span that holds an element as real', () => {
    const { observer, timers } = loadSd();
    const img = elem(['sd-img']);
    observer.cb([rec([elem(['token-fade'], img)])]);
    assert.equal(timers.length, 1);
});

test('SD observer arms a single pass for a real node inside a text burst', () => {
    const { observer, timers } = loadSd();
    observer.cb([rec([textNode()]), rec([elem(['sd-img-wrap'])]), rec([textNode()])]);
    observer.cb([rec([elem(['sd-img-wrap'])])]);
    assert.equal(timers.length, 1);
});
