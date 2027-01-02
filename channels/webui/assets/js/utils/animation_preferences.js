(() => {
    const root = document.documentElement;
    const originalAnimate = Element.prototype.animate;
    const storedSpeed = Number.parseFloat(localStorage.getItem('animationSpeed') || '0');
    const initialSpeed = Number.isFinite(storedSpeed) ? Math.max(-2, Math.min(2, storedSpeed)) : 0;
    const state = {
        enabled: localStorage.getItem('animationsEnabled') !== 'false',
        speed: initialSpeed,
        factor: Math.pow(2, initialSpeed)
    };

    const factor = () => state.factor;
    const needsTuning = () => state.enabled && state.speed !== 0;
    const animations = () => typeof document.getAnimations === 'function' ? document.getAnimations() : [];

    const tune = () => {
        if (! needsTuning()) return;
        const rate = factor();
        for (const animation of animations()) {
            animation.playbackRate = rate;
        }
    };

    let tuneQueued = false;
    let tuneFrame = 0;
    const queueTune = () => {
        if (tuneQueued || ! needsTuning()) return;
        tuneQueued = true;
        tuneFrame = requestAnimationFrame(() => {
            tuneQueued = false;
            tune();
        });
    };

    const apply = () => {
        root.classList.toggle('animations-disabled', ! state.enabled);
        root.style.setProperty('--animation-speed-factor', String(factor()));
        watchAnimations();

        if (state.enabled) {
            tune();
        } else {
            for (const animation of animations()) {
                try {
                    const timing = animation.effect?.getTiming();
                    if (timing && timing.iterations === Infinity) animation.cancel();
                    else animation.finish();
                } catch {}
            }
        }

        window.dispatchEvent(new CustomEvent('animation-preferences-changed', {
            detail: { enabled: state.enabled, speed: state.speed }
        }));
    };

    if (originalAnimate) {
        Element.prototype.animate = function(keyframes, options) {
            if (! state.enabled) {
                const disabledOptions = options && typeof options === 'object' && ! Array.isArray(options)
                    ? { ...options }
                    : {};
                disabledOptions.duration = 0;
                disabledOptions.delay = 0;
                return originalAnimate.call(this, keyframes, disabledOptions);
            }

            const rate = factor();

            if (options && typeof options === 'object' && ! Array.isArray(options)) {
                if (rate !== 1) {
                    options = {
                        ...options,
                        playbackRate: (options.playbackRate ?? 1) * rate
                    };
                }
            } else if (options === undefined && rate !== 1) {
                options = { playbackRate: rate };
            }

            return originalAnimate.call(this, keyframes, options);
        };
    }

    document.addEventListener('animationstart', queueTune, true);
    document.addEventListener('transitionstart', queueTune, true);

    // only inserted elements can start an animation: text-only churn queues nothing
    const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                if (node.nodeType === Node.ELEMENT_NODE) {
                    queueTune();
                    return;
                }
            }
        }
    });
    const watchAnimations = () => {
        if (needsTuning()) {
            observer.observe(root, { childList: true, subtree: true });
        } else {
            observer.disconnect();
            if (tuneQueued) {
                cancelAnimationFrame(tuneFrame);
                tuneQueued = false;
            }
        }
    };
    watchAnimations();

    window.animationPreferences = {
        get enabled() { return state.enabled; },
        get speed() { return state.speed; },
        isEnabled() { return state.enabled; },
        factor,
        setEnabled(value) {
            state.enabled = Boolean(value);
            localStorage.setItem('animationsEnabled', String(state.enabled));
            apply();
        },
        setSpeed(value) {
            const next = Number(value);
            if (! Number.isFinite(next)) return;
            state.speed = Math.max(-2, Math.min(2, next));
            state.factor = Math.pow(2, state.speed);
            localStorage.setItem('animationSpeed', String(state.speed));
            apply();
        },
        apply
    };

    apply();
})();
