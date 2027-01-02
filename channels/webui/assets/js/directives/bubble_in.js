const _bubbleInReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function bubbleIn(el) {
    if (_bubbleInReducedMotion.matches) {
        return () => {};
    }

    const animated = new WeakSet();
    let queued = [];
    let frameId = null;

    const flush = () => {
        frameId = null;
        const blocks = queued;
        queued = [];

        if (window.animationPreferences?.isEnabled() === false) return;

        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;

        for (const block of blocks) {
            if (!block.isConnected) continue;
            if (animated.has(block)) continue;

            if (distance > 240 + block.offsetHeight) continue;

            animated.add(block);
            block.classList.add('bubble-enter');

            const done = (event) => {
                if (event.animationName !== 'bubble-enter') return;
                block.classList.remove('bubble-enter');
                block.removeEventListener('animationend', done);
            };
            block.addEventListener('animationend', done);
        }
    };

    const isCandidate = (node) => {
        const cl = node.classList;
        if (!cl) return false;
        if (cl.contains('turn-block')) return !!node.querySelector('.message.pending, .live-turn-shell');
        return cl.contains('live-turn-shell') || (cl.contains('message') && cl.contains('pending'));
    };

    const observer = new MutationObserver(records => {
        const found = [];

        for (const record of records) {
            for (const node of record.addedNodes) {
                if (node.nodeType !== 1 || !isCandidate(node)) continue;
                const block = node.classList.contains('turn-block') ? node : node.closest('.turn-block');
                if (block && !animated.has(block) && !found.includes(block)) found.push(block);
            }
        }

        if (found.length === 0 || found.length > 2) return;

        for (const block of found) {
            if (!queued.includes(block)) queued.push(block);
        }

        if (frameId === null) frameId = requestAnimationFrame(flush);
    });

    observer.observe(el, { childList: true, subtree: true });

    return () => {
        observer.disconnect();
        if (frameId !== null) cancelAnimationFrame(frameId);
    };
}
