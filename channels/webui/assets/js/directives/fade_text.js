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
    const exactMax = 65536;
    let lastValue = null;
    let lastLen = -1;
    let lastHash = -1;
    let pending = null;
    const pacer = new FramePacer(TOKEN_PAINT_INTERVAL_MS, () => frame(tokenFadeDuration()));

    // O(1) fingerprint for strings past exactMax: head, middle and tail plus
    // length. a full scan on every streamed token was O(N^2) over a stream.
    // only same-length values reach this, and streams grow, so it rarely decides
    const hashValue = (value) => {
        const n = value.length;
        let h = 2166136261;
        const mix = (from, to) => {
            for (let i = from; i < to; i++) {
                h ^= value.charCodeAt(i);
                h = Math.imul(h, 16777619) >>> 0;
            }
        };
        mix(0, Math.min(512, n));
        const mid = n >>> 1;
        mix(Math.max(0, mid - 256), Math.min(n, mid + 256));
        mix(Math.max(0, n - 1024), n);
        h ^= n;
        return Math.imul(h, 16777619) >>> 0;
    };

    const matchesLast = (value) => {
        if (value === lastValue) return true;
        if (lastLen !== value.length) return false;
        if (lastLen <= exactMax) return false;
        if (lastHash === -1) return false;
        return hashValue(value) === lastHash;
    };

    const noteValue = (value) => {
        lastLen = value.length;
        if (value.length <= exactMax) {
            lastValue = value;
            lastHash = -1;
        } else {
            lastValue = null;
            lastHash = hashValue(value);
        }
    };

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
        lastLen = -1;
        lastHash = -1;
    });

    const getData = evaluateLater(expression);

    effect(() => {
        getData((value) => {
            value = String(value ?? '');
            if (matchesLast(value)) return;

            const first = lastLen === -1;
            noteValue(value);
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
