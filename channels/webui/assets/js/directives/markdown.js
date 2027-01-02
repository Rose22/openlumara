/* x-md: renders markdown, doing the work only when it matters:
 *   x-md="{ message: message, live: message.is_tail === true }"
 * live paints coalesce to one per animation frame; highlighting stays live
 * (cheap: renderMarkdown caches blocks, only the growing one re-highlights).
 * finalized messages serve from cache and never touch the dom.
 * unlike x-html this does NOT run initTree() on the injected subtree: no
 * alpine directives survive rendered markdown (copy buttons go through the
 * delegated listener below), so the per-token walk was pure overhead.
 */
function markdownRender(el, { expression }, { evaluateLater, effect, cleanup }) {
    let paintedMessage = null;
    let paintedLive = null;
    let paintedRaw = null;
    let paintedLen = -1;

    let pendingHtml = null;
    let pendingLen = 0;
    let pendingMessage = null;
    let pendingRaw = false;
    let rafId = null;

    // -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-16) status:reviewed
    // per-token fade via the shared timeline machinery (fade_tail.js)
    const timeline = new TailFadeTimeline();
    let lastLen = 0;

    // -- AI GENERATED CODE (Qwen4-35B-A3B) :: (2026-12-21) harness:openlumara
    // every live paint replaces el.innerHTML, so each <pre> is a fresh node
    // with scrollTop 0: snapshot the old blocks (offset + whether the user
    // was still following the bottom), restore them after the swap, and
    // re-attach autoScroll on the blocks that were following (alpine
    // directives don't run inside rendered markdown, so attach by hand)
    const snapshotPreScroll = () => {
        const snaps = [];
        for (const pre of el.querySelectorAll('pre')) {
            const follow = pre._autoScrollFollow ? pre._autoScrollFollow() : true;
            if (pre._mdPreScrollCleanup) pre._mdPreScrollCleanup();
            pre._mdPreScrollCleanup = null;
            snaps.push({ top: pre.scrollTop, follow });
        }
        return snaps;
    };

    const restorePreScroll = (snaps, live) => {
        let i = 0;
        for (const pre of el.querySelectorAll('pre')) {
            const snap = snaps[i];
            i++;
            if (!snap) {
                if (live) pre._mdPreScrollCleanup = autoScroll(pre);
                continue;
            }
            pre.scrollTop = Math.min(snap.top, Math.max(0, pre.scrollHeight - pre.clientHeight));
            if (live && snap.follow) pre._mdPreScrollCleanup = autoScroll(pre);
        }
    };

    const paint = (html, batches, message, live, raw) => {
        const len = message && message.content ? message.content.length : 0;
        if (paintedMessage === message && paintedLive === live && paintedRaw === raw && paintedLen === len) return;

        paintedMessage = message;
        paintedLive = live;
        paintedRaw = raw;
        paintedLen = len;

        Alpine.mutateDom(() => {
            const snaps = snapshotPreScroll();
            el.innerHTML = html;
            restorePreScroll(snaps, live);
            // NOTE: [] is truthy, must check length - otherwise a disabled
            // fade still pays for the full subtree walk every frame
            if (batches && batches.length) {
                const nodes = collectTailTextNodes(el, batchCharCount(batches) + 64);
                // newest batch first (wrapTailChars skips already-wrapped nodes)
                for (const b of batches) wrapTailChars(nodes, b.count, b.delay);
            }
        });
    };

    cleanup(() => {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = null;
        pendingHtml = null;
        pendingMessage = null;
        paintedMessage = null;
        for (const pre of el.querySelectorAll('pre')) {
            if (pre._mdPreScrollCleanup) pre._mdPreScrollCleanup();
            pre._mdPreScrollCleanup = null;
        }
    });

    const getData = evaluateLater(expression);

    effect(() => {
        getData((data) => {
            if (!data || !data.message) return;

            const live = Boolean(data.live);
            const raw = Boolean(data.raw);

            if (live) {
                // keep only the newest html; one paint per frame at vsync

                // -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-16) status:reviewed
                // each paint frame becomes a timeline sample for fade continuation
                pendingHtml = renderMarkdownFor(data.message, true, raw);
                pendingLen = (data.message.content || '').length;
                pendingMessage = data.message;
                pendingRaw = raw;

                if (rafId === null) {
                    rafId = requestAnimationFrame(() => {
                        rafId = null;
                        const latest = pendingHtml;
                        const latestLen = pendingLen;
                        const latestMessage = pendingMessage;
                        const latestRaw = pendingRaw;
                        pendingHtml = null;
                        pendingMessage = null;
                        if (latest === null) return;

                        const now = performance.now();

                        // content shrank (regenerate/edit): no fade, reset
                        if (latestLen < lastLen) timeline.reset();
                        lastLen = latestLen;

                        paint(latest, timeline.record(latestLen, now), latestMessage, true, latestRaw);
                    });
                }
                return;
            }

            // final render: cancel any pending frame paint and replace it
            // immediately with the definitive (cached) version
            if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; pendingHtml = null; pendingLen = 0; pendingMessage = null; }

            const finalLen = (data.message.content || '').length;
            if (paintedMessage === data.message && paintedLive === false &&
                paintedRaw === raw && paintedLen === finalLen) return;

            timeline.reset();
            lastLen = finalLen;
            paint(renderMarkdownFor(data.message, false, raw), [], data.message, false, raw);
        });
    });
}

// delegated listener for the injected copy buttons (replaces x-copy-code)
document.addEventListener('click', async (e) => {
    const btn = e.target.closest('.copy-btn');
    if (!btn) return;

    const pre = btn.closest('pre');
    const code = pre?.querySelector('code')?.textContent || pre?.textContent;

    try {
        await navigator.clipboard.writeText(code);
        btn.textContent = '✓ Copied';
    } catch (err) {
        btn.textContent = '✗ Failed';
    }

    clearTimeout(btn._copyResetTimer);
    btn._copyResetTimer = setTimeout(() => {
        btn._copyResetTimer = null;
        btn.textContent = 'Copy';
    }, 1500);
});

// delegated listener for the Preview button on HTML code blocks
// (pushes raw code into the docked panel - stores/html_preview.js)
document.addEventListener('click', (e) => {
    const btn = e.target.closest('.preview-btn');
    if (!btn) return;

    const code = btn.closest('pre')?.querySelector('code')?.textContent;
    if (code) Alpine.store('htmlPreview').show(code);
});
