// one IntersectionObserver per #messages root, shared by every user-turn marker
const _promptObservers = new WeakMap();

function sharedPromptObserver(root) {
    let shared = _promptObservers.get(root);
    if (shared) return shared;

    const callbacks = new WeakMap();
    const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            const callback = callbacks.get(entry.target);
            if (callback) callback(entry.isIntersecting);
        }
    }, { root });

    shared = { observer, callbacks };
    _promptObservers.set(root, shared);
    return shared;
}

// a '.pin-marker' mounting or unmounting changes the chat store's cached marker list,
// and #messages is not observed deeply, so the store is told directly. raw, because
// this runs inside the mounting x-if/x-for effect, which would subscribe to _markerPos
function invalidateChatMarkers() {
    const chat = window.Alpine?.store?.('chat');
    if (chat) (window.Alpine.raw ? window.Alpine.raw(chat) : chat).invalidateMarkerPositions?.();
}

function promptMarker(el, evaluate) {
    const root = document.getElementById('messages');
    if (!root) return () => {};

    const shared = sharedPromptObserver(root);
    shared.callbacks.set(el, evaluate);
    shared.observer.observe(el);
    invalidateChatMarkers();

    return () => {
        shared.observer.unobserve(el);
        shared.callbacks.delete(el);
        invalidateChatMarkers();
    };
}
