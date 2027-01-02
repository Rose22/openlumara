import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadBrowserScript } from './helpers.mjs';

const SCRIPT = 'channels/webui/assets/js/directives/box_if_scrolls.js';

function loadBoxIfScrolls() {
    const observers = [];
    const frames = new Map();
    const cancelled = [];
    let nextFrameId = 1;

    class FakeObserver {
        constructor(kind, callback) {
            this.kind = kind;
            this.callback = callback;
            this.disconnected = false;
            observers.push(this);
        }
        observe() {}
        disconnect() { this.disconnected = true; }
    }

    const context = loadBrowserScript(SCRIPT, {
        ResizeObserver: class extends FakeObserver {
            constructor(callback) { super('resize', callback); }
        },
        MutationObserver: class extends FakeObserver {
            constructor(callback) { super('mutation', callback); }
        },
        requestAnimationFrame: (callback) => {
            const id = nextFrameId++;
            frames.set(id, callback);
            return id;
        },
        cancelAnimationFrame: (id) => {
            cancelled.push(id);
            frames.delete(id);
        },
    });

    const flushFrames = () => {
        for (const [id, callback] of [...frames]) {
            frames.delete(id);
            callback(0);
        }
    };

    return { boxIfScrolls: context.boxIfScrolls, observers, frames, cancelled, flushFrames };
}

// layout reads are counted so the test can prove how often the DOM was measured
function fakeElement({ scrollHeight, clientHeight }) {
    const classes = new Set();
    const el = {
        layoutReads: 0,
        get scrollHeight() { el.layoutReads++; return scrollHeight; },
        get clientHeight() { return clientHeight; },
        classList: {
            toggle(name, force) {
                if (force) classes.add(name); else classes.delete(name);
                return !!force;
            },
            contains: (name) => classes.has(name),
        },
    };
    return el;
}

test('a burst of 20 mutations costs one frame and one layout read', () => {
    const { boxIfScrolls, observers, frames, flushFrames } = loadBoxIfScrolls();
    const el = fakeElement({ scrollHeight: 120, clientHeight: 60 });

    boxIfScrolls(el);
    const mutation = observers.find((o) => o.kind === 'mutation');
    for (let i = 0; i < 20; i++) mutation.callback([]);

    assert.equal(frames.size, 1);
    assert.equal(el.layoutReads, 0, 'nothing is measured before the frame');

    flushFrames();

    assert.equal(el.layoutReads, 1);
    assert.equal(el.classList.contains('boxed'), true);
});

test('a resize is measured at once and replaces the frame that was pending', () => {
    const { boxIfScrolls, observers, frames } = loadBoxIfScrolls();
    const el = fakeElement({ scrollHeight: 120, clientHeight: 60 });

    boxIfScrolls(el);
    assert.equal(frames.size, 1);
    observers.find((o) => o.kind === 'resize').callback([]);

    assert.equal(el.classList.contains('boxed'), true, 'boxed in the same frame, before paint');
    assert.equal(frames.size, 0, 'the pending frame would only measure again');
    assert.equal(el.layoutReads, 1);
});

test('content that fits is not boxed', () => {
    const { boxIfScrolls, flushFrames } = loadBoxIfScrolls();
    const el = fakeElement({ scrollHeight: 60, clientHeight: 60 });

    boxIfScrolls(el);
    flushFrames();

    assert.equal(el.classList.contains('boxed'), false);
});

test('cleanup cancels the pending frame and disconnects both observers', () => {
    const { boxIfScrolls, observers, frames, cancelled, flushFrames } = loadBoxIfScrolls();
    const el = fakeElement({ scrollHeight: 120, clientHeight: 60 });

    const cleanup = boxIfScrolls(el);
    assert.equal(frames.size, 1);

    cleanup();
    flushFrames();

    assert.equal(cancelled.length, 1);
    assert.equal(frames.size, 0);
    assert.equal(el.layoutReads, 0, 'a cancelled check never measures');
    assert.ok(observers.every((o) => o.disconnected));
});
