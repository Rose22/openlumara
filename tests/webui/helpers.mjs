import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const REPO_ROOT = new URL('../../', import.meta.url);

// evaluates a classic browser script (not a module) against stubbed globals
// and returns its context, so its top-level functions and stores are reachable
export function loadBrowserScript(relPath, globals) {
    const sandbox = { console, setTimeout, clearTimeout, performance, URL, ...globals };
    sandbox.window = sandbox;

    const context = vm.createContext(sandbox);
    const source = readFileSync(new URL(relPath, REPO_ROOT), 'utf8');
    vm.runInContext(source, context, { filename: relPath });
    return context;
}

// MutationObserver fake that records each observe() registration, so a test can
// dispatch a mutation and see which observers a real browser would have woken
export function fakeMutationObserverClass(observers) {
    return class FakeMutationObserver {
        constructor(callback) {
            this.callback = callback;
            this.queued = [];
            this.registrations = [];
            observers.push(this);
        }
        observe(target, options = {}) {
            this.registrations.push({ target, subtree: Boolean(options.subtree) });
        }
        disconnect() { this.registrations = []; }
        takeRecords() {
            const records = this.queued;
            this.queued = [];
            return records;
        }
    };
}

// delivers a mutation record the way the browser does: a childList observer hears
// only its own target, and a subtree observer also hears any descendant of it
export function deliverMutation(observers, record) {
    for (const observer of observers) {
        for (const { target, subtree } of observer.registrations) {
            const heard = record.target === target || (subtree && isWithin(record.target, target));
            if (heard) observer.callback([record]);
        }
    }
}

function isWithin(node, root) {
    for (let n = node; n; n = n.parentNode) {
        if (n === root) return true;
    }
    return false;
}

export function fakeMarker(index) {
    const wrapper = {};
    const turn = {
        matches: (sel) => sel === '.turn',
        querySelector: (sel) => (sel === ':scope > .message-wrapper.user' ? wrapper : null),
        dataset: { turnIndex: String(index) },
        offsetHeight: 40,
    };
    return {
        nodeType: 1,
        nextElementSibling: turn,
        matches: (sel) => sel === '.pin-marker',
        querySelector: () => null,
        getBoundingClientRect: () => ({ top: index * 100 }),
    };
}

export function fakeMessages(markers) {
    return {
        scrollTop: 0,
        clientHeight: 500,
        markers,
        queries: 0,
        querySelectorAll(sel) {
            if (sel !== '.pin-marker') throw new Error(`unexpected selector ${sel}`);
            this.queries++;
            return this.markers;
        },
    };
}

// loads the real chat store with stubbed browser globals
export function loadChatStore() {
    const observers = [];
    const context = loadBrowserScript('channels/webui/assets/js/stores/chat.js', {
        MutationObserver: fakeMutationObserverClass(observers),
        document: { getElementById: () => null },
        localStorage: { getItem: () => null },
        matchMedia: () => ({ matches: false }),
        addEventListener: () => {},
        requestAnimationFrame: () => 0,
    });
    return { store: context.CHAT_STORE, observers };
}
