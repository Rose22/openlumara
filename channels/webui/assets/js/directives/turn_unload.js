// one IntersectionObserver shared by every .turn in the chat.
// x-intersect allocates a fresh observer per directive instance, so enter+leave on
// each of 160 turns cost 320 observers all firing the same callback. root stays null
// (the viewport, same as x-intersect) so the trigger geometry is unchanged.
let sharedTurnObserver = null;

function getTurnObserver() {
    if (sharedTurnObserver) return sharedTurnObserver;

    sharedTurnObserver = new IntersectionObserver((entries) => {
        if (entries.length === 0) return;
        // scheduleUnloadCheck is rAF-coalesced too, but one call per batch avoids the churn
        window.Alpine?.store?.('chat')?.scheduleUnloadCheck?.();
    });

    return sharedTurnObserver;
}

function turnUnload(el) {
    const observer = getTurnObserver();
    observer.observe(el);
    return () => observer.unobserve(el);
}
