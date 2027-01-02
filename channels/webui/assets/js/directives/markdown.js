/* x-md: renders markdown, doing the work only when it matters:
 *   x-md="{ message: message, live: message.is_tail === true }"
 * live paints are paced (TOKEN_PAINT_INTERVAL_MS) and each one re-renders only
 * the tail: blocks that have settled are appended once and left alone, so their
 * dom, <pre> scroll and highlighting are never redone.
 * finalized messages serve from cache and rebuild nothing the stream kept.
 * unlike x-html this does NOT run initTree() on the injected subtree: no
 * alpine directives survive rendered markdown (copy buttons go through the
 * delegated listener below), so the per-token walk was pure overhead.
 */
function markdownRender(el, { expression }, { evaluateLater, effect, cleanup }) {
    const stream = new LiveMarkdown();
    const timeline = new TailFadeTimeline();
    const pacer = new FramePacer(TOKEN_PAINT_INTERVAL_MS, () => paintLive());

    let pending = null;  // { content, raw }: newest live content, painted on the next paced frame
    let painted = null;  // { live, raw, content }: what is on screen, to skip no-op paints
    let lastLen = 0;
    // a comment before the unsettled tail: everything after it is the tail. found by position,
    // because fade wrappers can move a tail text node under a span that is no direct child of el
    let tailMarker = null;

    const tailNodes = () => {
        const nodes = [];
        for (let node = tailMarker ? tailMarker.nextSibling : null; node; node = node.nextSibling) nodes.push(node);
        return nodes;
    };

    const parseFragment = (html) => {
        const template = document.createElement('template');
        template.innerHTML = html;
        return template.content;
    };

    // every <pre> within `nodes`, in document order
    const preBlocksIn = (nodes) => nodes.flatMap((node) => [
        ...(node.matches?.('pre') ? [node] : []),
        ...(node.querySelectorAll?.('pre') ?? []),
    ]);

    // -- AI GENERATED CODE (Qwen4-35B-A3B) :: (2026-12-21) harness:openlumara
    // a rebuilt <pre> is a fresh node with scrollTop 0: carry the old offset and
    // whether the user was still following the bottom across the rebuild
    const releasePreBlocks = (pres) => {
        for (const pre of pres) {
            if (pre._mdPreScrollCleanup) pre._mdPreScrollCleanup();
            pre._mdPreScrollCleanup = null;
        }
    };

    const takePreState = (pres) => {
        const states = pres.map((pre) => ({
            top: pre.scrollTop,
            follow: pre._autoScrollFollow ? pre._autoScrollFollow() : true,
        }));
        releasePreBlocks(pres);
        return states;
    };

    // rebuilt <pre>s are matched to the old ones by position; only those from
    // `followFrom` on are live tail blocks, and only they keep following the bottom
    const applyPreState = (pres, states, followFrom) => {
        pres.forEach((pre, i) => {
            const state = states[i];
            if (state) pre.scrollTop = Math.min(state.top, Math.max(0, pre.scrollHeight - pre.clientHeight));
            if (i >= followFrom && (state ? state.follow : true)) pre._mdPreScrollCleanup = autoScroll(pre);
        });
    };

    // swaps the live tail for `tailHtml`; `settledHtml` goes before the marker and stays.
    // returns the top-level nodes it added
    const paintTail = (settledHtml, tailHtml, live) => {
        if (!tailMarker) el.append((tailMarker = document.createComment('')));

        const old = tailNodes();
        const states = takePreState(preBlocksIn(old));
        for (const node of old) node.remove();

        const settled = parseFragment(settledHtml);
        const tail = parseFragment(tailHtml);
        const added = { settled: [...settled.childNodes], tail: [...tail.childNodes] };
        const settledPres = preBlocksIn(added.settled);
        const tailPres = preBlocksIn(added.tail);
        tailMarker.before(settled);
        el.append(tail);

        applyPreState([...settledPres, ...tailPres], states, live ? settledPres.length : Infinity);
        return added;
    };

    // replaces everything, for a finished message whose settled blocks cannot be reused
    const paintAll = (html) => {
        const states = takePreState(preBlocksIn([...el.childNodes]));
        const fragment = parseFragment(html);
        const pres = preBlocksIn([...fragment.childNodes]);
        tailMarker = document.createComment('');
        el.replaceChildren(tailMarker, fragment);
        applyPreState(pres, states, Infinity);
    };

    // forgets everything on screen: a different message, or content that was rewritten
    const clearAll = () => {
        releasePreBlocks(preBlocksIn([...el.childNodes]));
        el.replaceChildren();
        tailMarker = null;
    };

    // the text nodes holding the last `need` characters of sibling `nodes`, in document order
    const tailTextIn = (nodes, need) => {
        const found = [];
        for (let i = nodes.length - 1; i >= 0 && need > 0; i--) {
            const texts = collectTailTextNodes(nodes[i], need);
            for (const text of texts) need -= text.nodeValue.length;
            found.unshift(...texts);
        }
        return found;
    };

    // fades only what this paint added: blocks settled earlier keep the wrappers they have.
    // `tailChars` of the batches belong to the tail and the rest to the blocks that just
    // settled, so syntax the tail does not show cannot push a fade back onto older text
    // NOTE: [] is truthy, must check length - otherwise a disabled fade still pays for the subtree walk
    const fadeIn = (batches, added, tailChars) => {
        if (!batches.length) return;
        const need = batchCharCount(batches) + 64;
        const settled = tailTextIn(added.settled, need);
        const tail = tailTextIn(added.tail, need);
        // newest batch first (wrapTailChars skips already-wrapped nodes)
        for (const { count, delay } of batches) {
            const inTail = Math.min(count, tailChars);
            tailChars -= inTail;
            wrapTailChars(tail, inTail, delay);
            wrapTailChars(settled, count - inTail, delay);
        }
    };

    const paintLive = () => {
        if (!pending) return;
        const { raw } = pending;
        const content = raw ? pending.content : normalizeNewlines(pending.content);
        pending = null;

        if (painted && painted.live && painted.raw === raw && painted.content === content) return;
        painted = { live: true, raw, content };

        // content shrank (regenerate/edit): repaint clean, no fade
        if (content.length < lastLen) timeline.reset();
        lastLen = content.length;

        const fresh = !stream.matches(content, raw);
        if (fresh) stream.reset(raw);
        const { settledRaw, settledHtml, tailHtml } = stream.advance(content);
        // the blank lines and closing marks that end a settled block show no text: count them to the tail
        const shownEnd = stream.settledText.length - settledRaw.length + shownTextEnd(settledRaw);
        const now = performance.now();

        Alpine.mutateDom(() => {
            if (fresh) clearAll();
            const added = paintTail(settledHtml, tailHtml, true);
            fadeIn(timeline.record(content.length, now), added, content.length - shownEnd);
        });
    };

    const paintFinal = (content, raw) => {
        if (!raw) content = normalizeNewlines(content);
        if (painted && !painted.live && painted.raw === raw && painted.content === content) return;
        painted = { live: false, raw, content };

        timeline.reset();
        lastLen = content.length;

        Alpine.mutateDom(() => {
            const finished = stream.finish(content, raw);
            if (finished) {
                // settled blocks kept their fade wrappers: a finished message has none, like a full render
                for (const span of el.querySelectorAll('.token-fade')) span.replaceWith(...span.childNodes);
                paintTail('', finished.tailHtml, false);
            } else {
                stream.reset(raw);  // the dom no longer holds its settled blocks
                paintAll(renderMarkdownFinal(content, raw));
            }
        });
    };

    cleanup(() => {
        pacer.cancel();
        pending = null;
        painted = null;
        releasePreBlocks(preBlocksIn([...el.childNodes]));
    });

    const getData = evaluateLater(expression);

    effect(() => {
        getData((data) => {
            if (!data || !data.message) return;

            // read here, inside the effect: alpine only tracks what runs synchronously,
            // and deltas append to message.content in place
            const content = data.message.content || '';
            const raw = Boolean(data.raw);

            if (data.live) {
                // the render happens on the next paced frame; only the newest content is kept
                pending = { content, raw };
                pacer.request();
                return;
            }

            // the final render replaces any live paint still waiting
            pacer.cancel();
            pending = null;
            paintFinal(content, raw);
        });
    });
}

// where the text that a settled block shows ends: after it come only blank lines and closing marks
function shownTextEnd(source) {
    let end = source.length;
    while (end > 0 && /[\s`~*_]/.test(source[end - 1])) end--;
    return end;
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
