import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadBrowserScript } from './helpers.mjs';

const SCRIPT = 'channels/webui/pwa/sw.js';
const ORIGIN = 'https://openlumara.test';

function loadServiceWorker() {
    const listeners = {};
    const fetches = [];
    const self = {
        location: new URL(`${ORIGIN}/`),
        addEventListener: (type, callback) => { listeners[type] = callback; },
        skipWaiting() {},
        clients: { claim: () => Promise.resolve() },
    };

    loadBrowserScript(SCRIPT, {
        self,
        caches: { keys: () => Promise.resolve([]), delete: () => Promise.resolve(true) },
        fetch: (request, init) => {
            fetches.push({ url: request.url, init });
            return Promise.resolve('network');
        },
    });

    // returns the promise the worker handed to respondWith, or null when it let the browser fetch
    const dispatch = (url, method = 'GET') => {
        let responded = null;
        listeners.fetch({
            request: { method, url },
            respondWith(promise) { responded = promise; },
        });
        return responded;
    };

    return { dispatch, fetches };
}

test('unversioned HTML and JS are still force-revalidated with no-cache', async () => {
    const { dispatch, fetches } = loadServiceWorker();

    for (const path of ['/', '/assets/js/init.js']) {
        const responded = dispatch(`${ORIGIN}${path}`);
        assert.notEqual(responded, null, `${path} must be answered by the worker`);
        assert.equal(await responded, 'network');
    }

    assert.deepEqual(fetches.map((f) => f.init.cache), ['no-cache', 'no-cache']);
});

test('versioned ?v= requests are left to the HTTP cache', () => {
    const { dispatch } = loadServiceWorker();

    assert.equal(dispatch(`${ORIGIN}/assets/js/init.js?v=abc123`), null);
    assert.equal(dispatch(`${ORIGIN}/assets/css/app.css?v=abc123`), null);
});

test('immutable font files are left to the HTTP cache', () => {
    const { dispatch } = loadServiceWorker();

    assert.equal(dispatch(`${ORIGIN}/assets/fonts/inter/inter.woff2`), null);
    assert.equal(dispatch(`${ORIGIN}/assets/js/libs/katex/fonts/KaTeX_Main-Regular.woff2`), null);
});

test('the stylesheet beside the font files is still force-revalidated', async () => {
    const { dispatch, fetches } = loadServiceWorker();

    assert.equal(await dispatch(`${ORIGIN}/assets/fonts/fonts.css`), 'network');
    assert.deepEqual(fetches.map((f) => f.init.cache), ['no-cache']);
});

test('a font file outside the immutable folders is still force-revalidated', async () => {
    const { dispatch, fetches } = loadServiceWorker();

    assert.equal(await dispatch(`${ORIGIN}/ext-assets/theme/custom.woff2`), 'network');
    assert.deepEqual(fetches.map((f) => f.init.cache), ['no-cache']);
});

test('cross-origin and non-GET requests are never intercepted', () => {
    const { dispatch } = loadServiceWorker();

    assert.equal(dispatch('https://cdn.example.test/lib.js'), null);
    assert.equal(dispatch(`${ORIGIN}/api/chat`, 'POST'), null);
});
