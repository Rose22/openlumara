import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeMarker, fakeMessages, loadBrowserScript, loadChatStore } from './helpers.mjs';

const SCRIPT = 'channels/webui/assets/js/directives/prompt_marker.js';

// chatStore, when given, is what window.Alpine.store('chat') returns in the page
function loadPromptMarker({ messagesEl = { id: 'messages' }, chatStore = null } = {}) {
    const observers = [];
    class FakeIntersectionObserver {
        constructor(callback, options) {
            this.callback = callback;
            this.options = options;
            this.observed = new Set();
            observers.push(this);
        }
        observe(el) { this.observed.add(el); }
        unobserve(el) { this.observed.delete(el); }
        disconnect() { this.observed.clear(); }
    }

    const globals = {
        IntersectionObserver: FakeIntersectionObserver,
        document: { getElementById: (id) => (id === 'messages' ? messagesEl : null) },
    };
    if (chatStore) {
        globals.Alpine = { store: (name) => (name === 'chat' ? chatStore : undefined) };
    }

    const context = loadBrowserScript(SCRIPT, globals);
    return { promptMarker: context.promptMarker, observers, messagesEl };
}

test('50 markers share a single IntersectionObserver rooted at #messages', () => {
    const { promptMarker, observers, messagesEl } = loadPromptMarker();
    const markers = Array.from({ length: 50 }, (_, i) => ({ id: i }));

    for (const marker of markers) promptMarker(marker, () => {});

    assert.equal(observers.length, 1);
    assert.equal(observers[0].options.root, messagesEl);
    assert.equal(observers[0].observed.size, 50);
});

test('each intersection entry reaches only its own marker callback', () => {
    const { promptMarker, observers } = loadPromptMarker();
    const markers = Array.from({ length: 50 }, (_, i) => ({ id: i }));
    const calls = markers.map(() => []);
    markers.forEach((marker, i) => promptMarker(marker, (intersecting) => calls[i].push(intersecting)));

    observers[0].callback([
        { target: markers[7], isIntersecting: true },
        { target: markers[12], isIntersecting: false },
        { target: { id: 'stranger' }, isIntersecting: true },
    ]);

    assert.deepEqual(calls[7], [true]);
    assert.deepEqual(calls[12], [false]);
    calls.forEach((entries, i) => {
        if (i !== 7 && i !== 12) assert.deepEqual(entries, [], `marker ${i} must not fire`);
    });
});

test('cleanup unobserves only that marker and stops its callback', () => {
    const { promptMarker, observers } = loadPromptMarker();
    const markers = Array.from({ length: 3 }, (_, i) => ({ id: i }));
    const calls = [];
    const cleanups = markers.map((marker, i) => promptMarker(marker, () => calls.push(i)));

    cleanups[1]();
    observers[0].callback([{ target: markers[1], isIntersecting: true }]);

    assert.equal(observers[0].observed.has(markers[1]), false);
    assert.equal(observers[0].observed.has(markers[0]), true);
    assert.equal(observers[0].observed.has(markers[2]), true);
    assert.deepEqual(calls, []);
});

test('cleaning up every marker leaves nothing observed and keeps the shared observer', () => {
    const { promptMarker, observers } = loadPromptMarker();
    const markers = Array.from({ length: 50 }, (_, i) => ({ id: i }));
    const cleanups = markers.map((marker) => promptMarker(marker, () => {}));

    cleanups.forEach((cleanup) => cleanup());
    assert.equal(observers[0].observed.size, 0);

    promptMarker({ id: 'next' }, () => {});
    assert.equal(observers.length, 1);
    assert.equal(observers[0].observed.size, 1);
});

test('without a #messages root the marker is a no-op', () => {
    const observers = [];
    const context = loadBrowserScript(SCRIPT, {
        IntersectionObserver: class {
            constructor() { observers.push(this); }
        },
        document: { getElementById: () => null },
    });

    const cleanup = context.promptMarker({ id: 0 }, () => {});

    assert.equal(observers.length, 0);
    assert.equal(typeof cleanup, 'function');
    cleanup();
});

test('mounting a prompt marker invalidates the chat store so its pin is picked up', () => {
    const { store } = loadChatStore();
    const container = fakeMessages(Array.from({ length: 50 }, (_, i) => fakeMarker(i)));
    store.userPromptInView(container, 0);
    assert.equal(container.queries, 1);

    const { promptMarker } = loadPromptMarker({ chatStore: store });
    promptMarker({ id: 'mounted' }, () => {});

    assert.equal(store._markerEls, null);
    store.userPromptInView(container, 0);
    assert.equal(container.queries, 2);
});

test('unmounting a prompt marker invalidates the chat store so its pin is dropped', () => {
    const { store } = loadChatStore();
    const container = fakeMessages(Array.from({ length: 50 }, (_, i) => fakeMarker(i)));
    store.userPromptInView(container, 0);

    const { promptMarker } = loadPromptMarker({ chatStore: store });
    const cleanup = promptMarker({ id: 'unmounting' }, () => {});
    store.userPromptInView(container, 0);
    assert.equal(container.queries, 2);

    cleanup();

    assert.equal(store._markerEls, null);
    store.userPromptInView(container, 0);
    assert.equal(container.queries, 3);
});

test('a page without the chat store still mounts and unmounts prompt markers', () => {
    const { promptMarker } = loadPromptMarker({ chatStore: null });
    const cleanup = promptMarker({ id: 'orphan' }, () => {});
    assert.doesNotThrow(() => cleanup());
});
