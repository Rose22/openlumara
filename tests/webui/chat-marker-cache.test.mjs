import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliverMutation, fakeMarker, fakeMessages, loadChatStore } from './helpers.mjs';

const scrollTick = (store, container) => store.userPromptInView(container, 0);

// a '.turn-block' child of #messages, holding the given pin marker (or none)
function fakeTurnBlock(container, marker = null) {
    return {
        nodeType: 1,
        parentNode: container,
        matches: () => false,
        querySelector: (sel) => (sel === '.pin-marker' ? marker : null),
    };
}

test('scroll ticks reuse the cached marker list instead of querying the DOM each time', () => {
    const { store } = loadChatStore();
    const container = fakeMessages(Array.from({ length: 50 }, (_, i) => fakeMarker(i)));

    for (let tick = 0; tick < 50; tick++) scrollTick(store, container);

    assert.equal(container.queries, 1);
    assert.equal(store._markerPos.size, 50);
});

test('invalidateMarkerPositions makes the next scroll tick re-query the markers', () => {
    const { store } = loadChatStore();
    const container = fakeMessages(Array.from({ length: 50 }, (_, i) => fakeMarker(i)));

    for (let tick = 0; tick < 50; tick++) scrollTick(store, container);
    store.invalidateMarkerPositions();
    scrollTick(store, container);

    assert.equal(container.queries, 2);
});

test('a marker appended without invalidation is picked up after the DOM mutation', () => {
    const { store, observers } = loadChatStore();
    const markers = Array.from({ length: 50 }, (_, i) => fakeMarker(i));
    const container = fakeMessages(markers);
    scrollTick(store, container);

    // websockets.js pushes new turns straight into turnHistory, with no invalidate
    const appended = fakeMarker(50);
    container.markers = [...markers, appended];
    deliverMutation(observers, { target: container, addedNodes: [fakeTurnBlock(container, appended)], removedNodes: [] });

    scrollTick(store, container);

    assert.equal(container.queries, 2);
    assert.equal(store._markerPos.size, 51);
    assert.ok(store._markerPos.has(50));
});

test('a marker appended synchronously, before the observer callback, is still seen', () => {
    const { store, observers } = loadChatStore();
    const markers = Array.from({ length: 3 }, (_, i) => fakeMarker(i));
    const container = fakeMessages(markers);
    scrollTick(store, container);

    const appended = fakeMarker(3);
    container.markers = [...markers, appended];
    observers[0].queued = [{
        addedNodes: [{ nodeType: 1, matches: () => false, querySelector: () => appended }],
        removedNodes: [],
    }];

    scrollTick(store, container);

    assert.equal(container.queries, 2);
    assert.ok(store._markerPos.has(3));
});

test('text-only DOM mutations do not force a marker re-query', () => {
    const { store, observers } = loadChatStore();
    const container = fakeMessages(Array.from({ length: 50 }, (_, i) => fakeMarker(i)));
    scrollTick(store, container);

    for (let i = 0; i < 20; i++) {
        observers[0].callback([{ addedNodes: [{ nodeType: 3 }], removedNodes: [{ nodeType: 3 }] }]);
        scrollTick(store, container);
    }

    assert.equal(container.queries, 1);
});

test('the marker observer watches only the direct children of #messages', () => {
    const { store, observers } = loadChatStore();
    const container = fakeMessages(Array.from({ length: 3 }, (_, i) => fakeMarker(i)));
    scrollTick(store, container);

    assert.equal(observers.length, 1);
    assert.deepEqual(observers[0].registrations, [{ target: container, subtree: false }]);
});

test('streaming token inserts inside a turn never wake the marker observer or re-query pins', () => {
    const { store, observers } = loadChatStore();
    const container = fakeMessages(Array.from({ length: 50 }, (_, i) => fakeMarker(i)));
    scrollTick(store, container);

    // count the mutation batches the browser would hand to the marker observer
    let delivered = 0;
    const observer = observers[0];
    const callback = observer.callback;
    observer.callback = (records) => {
        delivered++;
        return callback(records);
    };

    // the turn that is currently streaming, and the .token-fade spans added into it
    const streamingTurn = fakeTurnBlock(container);
    for (let token = 0; token < 200; token++) {
        const span = { nodeType: 1, parentNode: streamingTurn, matches: () => false, querySelector: () => null };
        deliverMutation(observers, { target: streamingTurn, addedNodes: [span], removedNodes: [] });
        deliverMutation(observers, { target: span, addedNodes: [{ nodeType: 3 }], removedNodes: [] });
        scrollTick(store, container);
    }

    assert.equal(delivered, 0);
    assert.equal(container.queries, 1);
});

test('adding a turn-block with a pin marker invalidates the cache and pins the new prompt', () => {
    const { store, observers } = loadChatStore();
    const markers = Array.from({ length: 50 }, (_, i) => fakeMarker(i));
    const container = fakeMessages(markers);
    scrollTick(store, container);

    const appended = fakeMarker(50);
    container.markers = [...markers, appended];
    deliverMutation(observers, { target: container, addedNodes: [fakeTurnBlock(container, appended)], removedNodes: [] });
    assert.equal(store._markerEls, null);

    scrollTick(store, container);

    assert.equal(container.queries, 2);
    assert.ok(store._markerPos.has(50));
});

test('removing a turn-block drops its pinned prompt and the detached turn it held', () => {
    const { store, observers } = loadChatStore();
    const markers = Array.from({ length: 50 }, (_, i) => fakeMarker(i));
    const container = fakeMessages(markers);
    scrollTick(store, container);
    assert.ok(store._markerPos.has(7));

    const removed = markers[7];
    container.markers = markers.filter((m) => m !== removed);
    deliverMutation(observers, { target: container, addedNodes: [], removedNodes: [fakeTurnBlock(container, removed)] });

    scrollTick(store, container);

    assert.equal(container.queries, 2);
    assert.equal(store._markerPos.size, 49);
    assert.equal(store._markerPos.has(7), false);
});
