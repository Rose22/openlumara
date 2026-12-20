function longPressBind(el) {
    const DELAY = 450;
    const SLOP = 10;

    let timer = null;
    let fired = false;
    let startX = 0;
    let startY = 0;

    const clearTimer = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };

    const onTouchStart = (e) => {
        fired = false;

        if (e.touches.length !== 1) {
            clearTimer();
            return;
        }

        if (e.target.closest('input, textarea, select, button, a')) {
            clearTimer();
            return;
        }

        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;

        timer = setTimeout(() => {
            timer = null;
            fired = true;
            el.dispatchEvent(new CustomEvent('long-press', {
                detail: { x: startX, y: startY },
                cancelable: true
            }));
        }, DELAY);
    };

    const onTouchMove = (e) => {
        if (timer === null || !e.touches.length) return;

        const t = e.touches[0];
        if (Math.abs(t.clientX - startX) > SLOP || Math.abs(t.clientY - startY) > SLOP) {
            clearTimer();
        }
    };

    const onTouchEnd = (e) => {
        clearTimer();

        if (fired) {
            e.preventDefault();
        }
    };

    const onTouchCancel = () => clearTimer();

    const onClickCapture = (e) => {
        if (!fired) return;

        fired = false;
        e.preventDefault();
        e.stopImmediatePropagation();
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd);
    el.addEventListener('touchcancel', onTouchCancel, { passive: true });
    el.addEventListener('click', onClickCapture, true);

    return () => {
        clearTimer();
        el.removeEventListener('touchstart', onTouchStart);
        el.removeEventListener('touchmove', onTouchMove);
        el.removeEventListener('touchend', onTouchEnd);
        el.removeEventListener('touchcancel', onTouchCancel);
        el.removeEventListener('click', onClickCapture, true);
    };
}