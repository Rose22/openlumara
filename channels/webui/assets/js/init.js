marked.setOptions({
    breaks: true,
    gfm: true
});

document.body.classList.toggle('no-frosted', localStorage.getItem('frostedGlassEnabled') === 'false');

document.addEventListener('contextmenu', (event) => event.preventDefault(), true);

history.pushState(null, '', location.href);
window.addEventListener('popstate', () => history.pushState(null, '', location.href));

async function initializeOpenLumara() {
    Alpine.store("system", SYSTEM_STORE);
    Alpine.store("ui", UI_STORE);
    Alpine.store("settings", SETTINGS_STORE);
    Alpine.store("chat", CHAT_STORE);
    Alpine.store('stream', STREAM_STORE);
    Alpine.store('theme', THEME_STORE);
    Alpine.store('audio', AUDIO_STORE);
    Alpine.store('background', BACKGROUND_STORE);
    Alpine.store('upload', UPLOAD_STORE);
    Alpine.store('htmlPreview', HTML_PREVIEW_STORE);
    Alpine.store('palette', PALETTE);
    
    Alpine.store('audio').init();
    Alpine.store('background').init();

    // stray file drops must never navigate away from a live chat (see UPLOAD_STORE.init)
    if (document.body.hasAttribute('data-file-upload')) Alpine.store('upload').init();
    
    Alpine.store('keyboard', KEYBOARD_STORE);
    
    Alpine.store('keyboard').init();

    Alpine.store('notifications', NOTIFY_STORE);
    Alpine.store('notifications').init();

    // pass Alpine's cleanup hook through, or autoScroll's teardown is ignored and its listeners leak per element
    Alpine.directive('auto-scroll', (el, modifiers, { cleanup }) => cleanup(autoScroll(el)));
    Alpine.directive('md', markdownRender);

    // fade-in variants for streamed text (reasoning, tool args/results)
    Alpine.directive('fade-text', Alpine.skipDuringClone(fadeTextRender));
    Alpine.directive('fade-html', Alpine.skipDuringClone((el, d, c) => fadeTextRender(el, d, c, true)));

    // .boxed only when content overflows max-height (only scrollable tool values get the soft bg)
    Alpine.directive('box', (el, modifiers, { cleanup }) => cleanup(boxIfScrolls(el)));

    // bubbles only grow during a stream, never shrink - makes step/toolcall collapse look seamless
    Alpine.directive('height-ratchet', (el, { expression }, { evaluateLater, effect, cleanup }) =>
        heightRatchet(el, evaluateLater(expression), effect, cleanup));

    // fading indicators hold their vertical spot instead of being shoved down by the
    // bubble that replaces them. that bubble lands in the same tick as the leave
    // classes, so the spot is only knowable from the frame before: track it per frame
    Alpine.directive('hold-on-leave', (el, { expression, modifiers }, { cleanup }) => cleanup(holdOnLeave(el, expression, modifiers.includes('out-of-flow'))));

    // sticky user message floating above the assistant message being viewed
    Alpine.directive('prompt-marker', (el, { expression }, { evaluateLater, cleanup }) => {
        const run = evaluateLater(expression);
        cleanup(promptMarker(el, (intersecting) => run(() => {}, { scope: { intersecting } })));
    });

    // every turn reports enter/leave to one shared observer instead of one observer per turn
    Alpine.directive('turn-unload', Alpine.skipDuringClone((el, modifiers, { cleanup }) => cleanup(turnUnload(el))));

    Alpine.directive('long-press', (el, modifiers, { cleanup }) => cleanup(longPressBind(el)));

    Alpine.directive('peek-scroller', (el, modifiers, { cleanup }) => cleanup(window.initPeekScroller(el)));

    // shared per-list IntersectionObserver; cleanup unobserves the row when it unmounts
    Alpine.directive('peek-visibility', (el, { expression }, { evaluate, cleanup }) => cleanup(observePeekVisibility(el, evaluate(expression))));

    // click-away for popups that mount when opened. Alpine's .away would attach its listener
    // during the click that opened the popup, so that click would close it again. Arm a task later.
    Alpine.directive('dismiss', (el, { expression }, { evaluateLater, cleanup }) => {
        const dismiss = evaluateLater(expression);
        let armed = false;
        const arm = setTimeout(() => { armed = true; });
        const onClick = (e) => { if (armed && !el.contains(e.target)) dismiss(); };
        document.addEventListener('click', onClick);
        cleanup(() => {
            clearTimeout(arm);
            document.removeEventListener('click', onClick);
        });
    });

    Alpine.directive('cmd-icon', (el, { expression }, { evaluate }) => {
        el.replaceChildren();

        const sprite = document.getElementById('cmd-icons');
        const src = sprite && sprite.querySelector(`[data-cmdi="${evaluate(expression)}"]`);
        const fallback = sprite && sprite.querySelector('[data-cmdi="sparkle"]');

        if (src || fallback) el.appendChild((src ?? fallback).firstElementChild.cloneNode(true));
    });

    await connectWebSocket();

    if ('serviceWorker' in navigator) {
        // updateViaCache 'none': never answer sw.js update checks from the HTTP cache
        navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });

        if (navigator.serviceWorker.controller) {
            let swReloadDone = false;
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                if (swReloadDone) { return; }
                swReloadDone = true;
                console.log('Service worker updated: reloading for fresh assets..');
                window.location.reload();
            });
        }
    }

    await Alpine.store('ui').init();

    await Alpine.store('system').loadData();

    if (!window.ADMIN_SETTINGS_DISABLED && SYSTEM_STORE.autoCheckEnabled()) {
        setTimeout(() => Alpine.store('system').checkForUpdates(), 4000);
    }

    try {
        await Alpine.store('chat').load();

        // masked scroll-to-bottom: never paint the chat top first
        await Alpine.store('chat').anchorToBottom();
    } finally {
        // never leave the chat hidden, whatever happened above
        document.getElementById('messages')?.classList.remove('anchor-hidden');
    }

    // static element: attached here rather than via directive, so this
    // never depends on alpine's tree-walk timing
    const messagesEl = document.getElementById('messages');
    if (messagesEl) bubbleIn(messagesEl);
    if (messagesEl) Alpine.nextTick(() => Alpine.store('chat').observeOlderTurns());

    document.getElementById('user-input')?.focus();

    await registerKeyboardShortcuts();
}

document.addEventListener('alpine:init', async () => {
    try {
        await initializeOpenLumara();
    } catch (error) {
        console.error('OpenLumara initialization failed:', error);
        window.hidePageLoader?.();
    } finally {
        Alpine.nextTick(() => window.hidePageLoader?.());
    }
});
