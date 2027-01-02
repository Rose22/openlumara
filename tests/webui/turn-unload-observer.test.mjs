// turn-unload: one shared IntersectionObserver for every .turn, vs the x-intersect
// baseline (one observer per directive instance). Loads the real browser sources into
// a vm context with a fake IntersectionObserver so no DOM is needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WEBUI_JS = path.join(ROOT, 'channels/webui/assets/js');
const TURN_UNLOAD_SRC = fs.readFileSync(path.join(WEBUI_JS, 'directives/turn_unload.js'), 'utf8');
const X_INTERSECT_SRC = fs.readFileSync(path.join(WEBUI_JS, 'libs/alpine-intersect.min.js'), 'utf8');
const TURN_COUNT = 160;

function makeFakeObserverClass() {
    class FakeIntersectionObserver {
        static instances = [];
        constructor(callback, options = {}) {
            this.callback = callback;
            this.options = options;
            this.observed = new Set();
            this.unobserveCalls = 0;
            FakeIntersectionObserver.instances.push(this);
        }
        observe(el) { this.observed.add(el); }
        unobserve(el) { this.unobserveCalls++; this.observed.delete(el); }
        disconnect() { this.observed.clear(); }
    }
    return FakeIntersectionObserver;
}

function makeChatStore() {
    const store = { calls: 0, scheduleUnloadCheck() { store.calls++; } };
    return store;
}

function loadTurnUnload() {
    const FakeIO = makeFakeObserverClass();
    const chatStore = makeChatStore();
    const ctx = { IntersectionObserver: FakeIO, console };
    ctx.window = ctx;
    ctx.Alpine = { store: (name) => (name === 'chat' ? chatStore : undefined) };
    vm.createContext(ctx);
    vm.runInContext(TURN_UNLOAD_SRC, ctx);
    return { ctx, FakeIO, chatStore };
}

// the real alpine-intersect plugin, registered against a recording Alpine stub
function loadLegacyXIntersect() {
    const FakeIO = makeFakeObserverClass();
    const directives = {};
    const alpineInitListeners = [];
    const Alpine = {
        directive: (name, handler) => { directives[name] = handler; },
        plugin: (fn) => fn(Alpine),
        skipDuringClone: (fn) => fn,
    };
    const ctx = {
        IntersectionObserver: FakeIO,
        document: {
            hidden: false,
            addEventListener: (type, fn) => { if (type === 'alpine:init') alpineInitListeners.push(fn); },
            removeEventListener() {},
        },
        console,
    };
    ctx.window = ctx;
    ctx.Alpine = Alpine;
    vm.createContext(ctx);
    vm.runInContext(X_INTERSECT_SRC, ctx);
    alpineInitListeners.forEach((fn) => fn());
    return { FakeIO, directives };
}

function fakeTurns(count) {
    return Array.from({ length: count }, (_, i) => ({ id: `turn-${i}` }));
}

test('160 mounted turns allocate exactly one IntersectionObserver', () => {
    const { ctx, FakeIO } = loadTurnUnload();
    const turns = fakeTurns(TURN_COUNT);

    turns.forEach((el) => ctx.turnUnload(el));

    assert.equal(FakeIO.instances.length, 1);
    assert.equal(FakeIO.instances[0].observed.size, TURN_COUNT);
    assert.equal(FakeIO.instances[0].options.root, undefined, 'viewport root, same as x-intersect');
});

test('legacy x-intersect baseline: 160 turns with enter+leave allocate 320 observers', () => {
    const { FakeIO, directives } = loadLegacyXIntersect();

    fakeTurns(TURN_COUNT).forEach((el) => {
        for (const value of ['enter', 'leave']) {
            directives.intersect(el, { value, expression: 'x', modifiers: [] }, { evaluateLater: () => () => {}, cleanup() {} });
        }
    });

    assert.equal(FakeIO.instances.length, 2 * TURN_COUNT);
});

test('a 20-entry batch coalesces into a single scheduleUnloadCheck call', () => {
    const { ctx, FakeIO, chatStore } = loadTurnUnload();
    fakeTurns(20).forEach((el) => ctx.turnUnload(el));

    const observer = FakeIO.instances[0];
    const entries = fakeTurns(20).map((el) => ({ target: el, isIntersecting: true }));
    observer.callback(entries, observer);

    assert.equal(chatStore.calls, 1);
});

test('an empty batch does not call scheduleUnloadCheck', () => {
    const { ctx, FakeIO, chatStore } = loadTurnUnload();
    ctx.turnUnload({ id: 'only' });

    FakeIO.instances[0].callback([], FakeIO.instances[0]);

    assert.equal(chatStore.calls, 0);
});

test('every turn is unobserved on unmount, and the shared observer stays single', () => {
    const { ctx, FakeIO } = loadTurnUnload();
    const turns = fakeTurns(TURN_COUNT);
    const cleanups = turns.map((el) => ctx.turnUnload(el));

    cleanups.forEach((cleanup) => cleanup());

    const observer = FakeIO.instances[0];
    assert.equal(observer.observed.size, 0);
    assert.equal(observer.unobserveCalls, TURN_COUNT);
    assert.equal(FakeIO.instances.length, 1);
});

test('a turn mounted after others were unmounted still uses the shared observer', () => {
    const { ctx, FakeIO } = loadTurnUnload();
    const first = { id: 'first' };
    const cleanupFirst = ctx.turnUnload(first);
    cleanupFirst();

    const later = { id: 'later' };
    ctx.turnUnload(later);

    assert.equal(FakeIO.instances.length, 1);
    assert.ok(FakeIO.instances[0].observed.has(later));
});
