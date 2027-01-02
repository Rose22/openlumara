import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadBrowserScript } from './helpers.mjs';

const SCRIPT = 'channels/webui/assets/js/stores/ui.js';

function loadUiStore() {
    const nextTicks = [];
    const frames = new Map();
    let nextFrameId = 1;

    const makeEl = (id) => ({
        id,
        style: {},
        scrollTop: 0,
        scrollHeight: 1000,
        clientHeight: 400,
        scrollTo() {},
        addEventListener() {},
    });
    const elements = { messages: makeEl('messages'), other: makeEl('other') };

    const context = loadBrowserScript(SCRIPT, {
        Alpine: {
            nextTick: (callback) => { nextTicks.push(callback); return Promise.resolve(); },
        },
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        localStorage: { getItem: () => null },
        document: { getElementById: (id) => elements[id] ?? null },
        requestAnimationFrame: (callback) => {
            const id = nextFrameId++;
            frames.set(id, callback);
            return id;
        },
        cancelAnimationFrame: (id) => frames.delete(id),
        innerWidth: 1280,
    });

    const flushNextTicks = () => {
        for (const callback of nextTicks.splice(0)) callback();
    };

    return { store: context.UI_STORE, nextTicks, frames, flushNextTicks, elements };
}

test('an idle pump gets one nextTick, which starts it on the container', async () => {
    const { store, nextTicks, frames, flushNextTicks, elements } = loadUiStore();
    store.shouldScroll = true;

    await store.scrollToBottom('messages');
    assert.equal(nextTicks.length, 1);

    flushNextTicks();
    assert.notEqual(store._pumpRaf, null);
    assert.equal(store._pumpEl, elements.messages);
    assert.equal(frames.size, 1);
});

test('mid-glide tokens skip nextTick and only mark the pump dirty', async () => {
    const { store, nextTicks, flushNextTicks } = loadUiStore();
    store.shouldScroll = true;
    await store.scrollToBottom('messages');
    flushNextTicks();

    store._pumpDirty = false;
    for (let token = 0; token < 20; token++) await store.scrollToBottom('messages');

    assert.equal(nextTicks.length, 0);
    assert.equal(store._pumpDirty, true);
});

test('a running pump on a different container still goes through nextTick', async () => {
    const { store, nextTicks, flushNextTicks } = loadUiStore();
    store.shouldScroll = true;
    await store.scrollToBottom('messages');
    flushNextTicks();

    await store.scrollToBottom('other');

    assert.equal(nextTicks.length, 1);
});

test('no scroll is scheduled when the user has scrolled away from the bottom', async () => {
    const { store, nextTicks } = loadUiStore();
    store.shouldScroll = false;

    await store.scrollToBottom('messages');

    assert.equal(nextTicks.length, 0);
});
