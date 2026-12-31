function holdOnLeave(el, duringClass, outOfFlow) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return () => {};
    }

    let spot = null;
    let frameId = null;
    let holding = false;

    const measure = (raw = false) => {
        const parent = el.offsetParent;
        if (! parent) return null;

        let top = el.offsetTop;
        let left = el.offsetLeft;

        if (! raw) {
            for (let node = el.parentElement; node && node !== parent; node = node.parentElement) {
                top -= node.scrollTop;
                left -= node.scrollLeft;
            }
        }

        return { top: top, left: left, width: el.offsetWidth };
    };

    const stop = () => {
        if (frameId === null) return;
        cancelAnimationFrame(frameId);
        frameId = null;
    };

    const pin = () => {
        const raw = measure(true);
        if (raw === null) return false;

        el.style.position = 'absolute';
        el.style.top = `${raw.top}px`;
        el.style.left = `${raw.left}px`;
        el.style.width = `${raw.width}px`;
        el.style.minWidth = `${raw.width}px`;
        el.style.boxSizing = 'border-box';
        el.style.margin = '0';
        el.style.pointerEvents = 'none';
        return true;
    };

    const unpin = () => {
        ['position', 'top', 'left', 'width', 'min-width', 'box-sizing', 'margin', 'pointer-events'].forEach(prop => {
            el.style.removeProperty(prop);
        });
    };

    const release = () => {
        holding = false;
        spot = null;

        if (outOfFlow) unpin();
        else el.style.removeProperty('translate');

        el.style.removeProperty('pointer-events');
    };

    const compensatePin = (current) => {
        if (current === null || spot === null) return;

        const deltaTop = spot.top - current.top;
        const deltaLeft = spot.left - current.left;

        if (Math.abs(deltaTop) < 0.01 && Math.abs(deltaLeft) < 0.01) return;

        const top = parseFloat(el.style.top) || 0;
        const left = parseFloat(el.style.left) || 0;
        el.style.top = `${top + deltaTop}px`;
        el.style.left = `${left + deltaLeft}px`;
    };

    const loop = () => {
        const current = measure();

        if (current === null) {
            spot = null;
            frameId = null;
            return;
        }

        if (! holding) {
            spot = current;
        } else if (outOfFlow) {
            compensatePin(current);
        } else {
            el.style.translate = `${spot.left - current.left}px ${spot.top - current.top}px`;
        }

        frameId = requestAnimationFrame(loop);
    };

    const sync = () => {
        const leaving = el.classList.contains(duringClass);

        if (! leaving && holding) release();

        if (! leaving && el.offsetParent === null) {
            stop();
            spot = null;
            return;
        }

        if (leaving && ! holding) {
            const current = measure();

            if (current !== null) {
                spot = current;
                holding = true;

                if (outOfFlow) {
                    stop();

                    if (pin()) {
                        compensatePin(measure());
                        frameId = requestAnimationFrame(loop);
                    } else {
                        holding = false;
                        spot = null;
                    }
                } else {
                    el.style.pointerEvents = 'none';
                }
            }
        }

        if (el.offsetParent === null) {
            stop();
        } else {
            if (! leaving && ! holding && spot === null) spot = measure();
            if (frameId === null && ! (outOfFlow && holding)) {
                frameId = requestAnimationFrame(loop);
            }
        }
    };

    sync();

    const observer = new MutationObserver(sync);
    observer.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'x-cloak'] });

    return () => {
        observer.disconnect();
        stop();
        holding = false;
        el.style.removeProperty('translate');
        unpin();
    };
}
