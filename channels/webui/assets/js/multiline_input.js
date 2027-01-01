/* -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: 2026-11-27 harness:openlumara */
function initMultilineInput() {
    const wrapper = document.querySelector('.input-wrapper');
    const textarea = wrapper?.querySelector('#user-input');
    if (!wrapper || !textarea) return;

    if (textarea._multilineObserver) {
        textarea._multilineObserver.disconnect();
    }

    // 48px single-line height + borders - 2; clone height excludes borders
    const MIN_MULTILINE_HEIGHT = 54;
    const CLONE_PROPS = [
        'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize',
        'fontFamily', 'lineHeight', 'letterSpacing', 'wordSpacing',
        'textRendering', 'paddingTop', 'paddingRight', 'paddingBottom',
        'paddingLeft', 'boxSizing', 'wordBreak', 'overflowWrap', 'whiteSpace',
    ];

    if (window._multilineInputClone && !window._multilineInputClone.isConnected) {
        window._multilineInputClone.remove();
    }

    let clone = window._multilineInputClone?.isConnected ? window._multilineInputClone : null;

    // measure at the buttons-visible width so the wrap point never moves with
    // the class; both class flips are in one sync block, so no frame ever
    // renders the intermediate state.
    const referenceWidth = () => {
        const wasMultiline = wrapper.classList.contains('is-multiline');
        if (wasMultiline) wrapper.classList.remove('is-multiline');
        const width = textarea.clientWidth;
        if (wasMultiline) wrapper.classList.add('is-multiline');
        return width;
    };

    const measure = () => {
        if (!clone) {
            clone = document.createElement('div');
            clone.setAttribute('aria-hidden', 'true');
            clone.style.position = 'absolute';
            clone.style.top = '0';
            clone.style.left = '-9999px';
            clone.style.visibility = 'hidden';
            clone.style.pointerEvents = 'none';
            clone.style.overflow = 'hidden';
            clone.style.height = 'auto';
            document.body.appendChild(clone);
            window._multilineInputClone = clone;
        }
        const styles = getComputedStyle(textarea);
        for (const prop of CLONE_PROPS) clone.style[prop] = styles[prop];
        // mirror the max-height scrollbar so both widths exclude it consistently
        const hasScrollbar = textarea.scrollHeight > textarea.clientHeight;
        clone.style.overflowY = hasScrollbar ? 'scroll' : 'hidden';
        clone.style.width = referenceWidth() + 'px';
        clone.textContent = textarea.value;
        return clone.offsetHeight;
    };

    const update = () => wrapper.classList.toggle('is-multiline', measure() > MIN_MULTILINE_HEIGHT);

    let updateQueued = false;
    const scheduleUpdate = () => {
        if (updateQueued) return;
        updateQueued = true;
        requestAnimationFrame(() => {
            updateQueued = false;
            update();
        });
    };

    if (textarea._multilineReschedule) {
        textarea.removeEventListener('input', textarea._multilineReschedule);
        textarea.removeEventListener('autosize:resized', textarea._multilineReschedule);
    }
    textarea.addEventListener('input', scheduleUpdate);
    textarea.addEventListener('autosize:resized', scheduleUpdate);
    textarea._multilineReschedule = scheduleUpdate;
    // resizes/sidebar toggles move the wrap point
    const observer = new ResizeObserver(scheduleUpdate);
    observer.observe(textarea);
    textarea._multilineObserver = observer;

    update();
}

initMultilineInput();
