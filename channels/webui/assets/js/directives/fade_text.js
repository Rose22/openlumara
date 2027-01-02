// -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-16) status:reviewed
/* drop-in replacements for x-text / x-html that fade newly streamed
   content in (reasoning text, tool call args, tool responses).
   live paints coalesce to one per frame; the fade survives content
   replacement via the shared timeline in fade_tail.js.

   usage:
     x-fade-text="message.reasoning_content"
     x-fade-html="toolResultsRenderer(...)"
*/
function fadeTextRender(el, { expression }, { evaluateLater, effect, cleanup }, asHtml = false) {
    const timeline = new TailFadeTimeline();
    let lastValue = null;  // null until the first value
    let pending = null;
    const pacer = new FramePacer(TOKEN_PAINT_INTERVAL_MS, () => frame(tokenFadeDuration()));

    // fadeMs 0 paints without fading (the first value of an element: history must not flash in)
    const frame = (fadeMs) => {
        const value = pending;
        pending = null;

        Alpine.mutateDom(() => {
            if (asHtml) el.innerHTML = value;
            else el.textContent = value;

            const total = asHtml ? el.textContent.length : value.length;
            const now = performance.now();

            if (fadeMs <= 0) {
                timeline.record(total, now, 0);
                return;
            }

            // shrinking text is not a stream continuation: repaint clean, no fade
            const shrank = total < timeline.lastLen;
            if (shrank) timeline.reset();

            const batches = timeline.record(total, now, fadeMs);
            if (!shrank && batches.length) {
                const nodes = collectTailTextNodes(el, batchCharCount(batches) + 64);
                for (const b of batches) wrapTailChars(nodes, b.count, b.delay);
            }
        });
    };

    cleanup(() => {
        pacer.cancel();
        pending = null;
        lastValue = null;
    });

    const getData = evaluateLater(expression);

    effect(() => {
        getData((value) => {
            value = String(value ?? '');
            if (value === lastValue) return;

            const first = lastValue === null;
            lastValue = value;
            pending = value;

            if (first) {
                pacer.cancel();
                frame(0);
            } else {
                pacer.request();
            }
        });
    });
}
