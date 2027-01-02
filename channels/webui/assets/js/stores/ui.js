const _interruptBound = new WeakSet();

// support phones and portrait-view on tablets
const _orientationPortrait = window.matchMedia('(orientation: portrait)');

window.isMobileViewport = () =>
    window.innerWidth <= 768 ||
    (_orientationPortrait.matches && window.innerWidth <= 1024);

// pure JS lerp pump knobs; see directives/autoscroll.js for the full story
window.AUTOSCROLL_DAMP ??= 0.1;
window.AUTOSCROLL_PUMP_MS ??= 0;

// resolved once; calling matchMedia per pump start allocates a fresh query
const _prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

UI_STORE = {
    scrollThreshold: 50,
    errors: [],
    currentModal: null,
    notice: null,

    shouldScroll: true,
    showScrollButton: false,
    scrollToTurnIndex: null,

    toastMsg: null,
    _toastTimer: null,

    toast(msg, ms = 2000) {
        this.toastMsg = msg;
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => { this.toastMsg = null; }, ms);
    },

    _suppressScroll: false,
    _pumpRaf: null,
    _pumpEl: null,
    _pumpLast: 0,
    _pumpPrevTop: 0,
    _pumpPrevHeight: 0,
    _pumpSettleUntil: 0,
    _pumpTick: null,
    _pumpScrollH: 0,
    _pumpClientH: 0,
    _pumpDirty: true,
    _pumpNeedsInit: false,

    _updateShouldScroll(el) {
        const top = el.scrollTop;
        const distFromBottom = el.scrollHeight - top - el.clientHeight;
        this.shouldScroll = distFromBottom < this.scrollThreshold;
        // baseline for the pump's scroll listener, which tracks the position itself once bound
        if (!_interruptBound.has(el)) this._pumpPrevTop = top;

        this.showScrollButton = distFromBottom > Math.max(el.clientHeight * 0.75, 400);
    },

    _stopPump() {
        if (this._pumpRaf !== null) cancelAnimationFrame(this._pumpRaf);
        this._pumpRaf = null;
        if (this._pumpEl) this._pumpEl.style.overflowAnchor = '';
        this._pumpEl = null;
        this._suppressScroll = false;
    },

    // one hop of the lerp pump: close DAMP of the remaining gap, dt-normalized
    // so frame starvation can't decay the speed. false once at the bottom.
    _lerpHop(dt) {
        const el = this._pumpEl;
        if (!el) return false;

        // measure at most once per frame, and only when something actually
        // changed: reading scrollHeight/clientHeight forces a reflow whose cost
        // grows with the chat, which is what made the tail crawl on phones
        if (this._pumpDirty) {
            this._pumpScrollH = el.scrollHeight;
            this._pumpClientH = el.clientHeight;
            this._pumpDirty = false;
        }

        // first hop after a start: seed prev-height from this frame's read,
        // so the start itself never forces a layout
        if (this._pumpNeedsInit) {
            this._pumpPrevHeight = this._pumpScrollH;
            this._pumpNeedsInit = false;
        }

        // already at the cached bottom: stop without a redundant scrollTo
        if (this._pumpScrollH - this._pumpClientH === el.scrollTop) {
            this._stopPump();
            this._pumpSettleUntil = performance.now() + 2000;
            this._updateShouldScroll(el);
            return false;
        }

        const bottom = this._pumpScrollH - this._pumpClientH;
        const remaining = bottom - el.scrollTop;

        // within 2px: snap (same reasoning as autoscroll.js pumpHop)
        if (remaining <= 2) {
            el.scrollTo({ top: bottom, behavior: 'instant' });
            this._stopPump();
            this._pumpSettleUntil = performance.now() + 2000;
            this._updateShouldScroll(el);
            return false;
        }

        this._pumpPrevHeight = this._pumpScrollH;
        el.scrollTo({ top: el.scrollTop + remaining * this._lerpDamp(dt), behavior: 'instant' });
        return true;
    },

    // DAMP is a per-hop fraction at a 60Hz reference; converting by actual
    // frame time keeps the on-screen speed identical at any refresh rate
    _lerpDamp(dt) {
        const base = window.AUTOSCROLL_DAMP;
        if (base >= 1) return 1;
        return 1 - Math.pow(1 - base, Math.min(dt, 100) / (1000 / 60));
    },

    _pumpStep(now) {
        // dt from rAF timestamps: hop size adapts to refresh rate and hiccups
        const dt = now - this._pumpLast;
        if (dt >= window.AUTOSCROLL_PUMP_MS) {
            this._pumpLast = now;
            if (!this._lerpHop(dt)) {
                this._pumpRaf = null;
                return;
            }
        }
        this._pumpRaf = requestAnimationFrame(this._pumpTick);
    },

    _pumpScrollToBottom(el) {
        if (window.animationPreferences?.isEnabled() === false || _prefersReducedMotion.matches) {
            this._stopPump();
            // instant: global scroll-behavior:smooth would animate this jump
            el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
            return;
        }

        if (!_interruptBound.has(el)) {
            _interruptBound.add(el);

            const abort = () => {
                if (this._pumpRaf !== null) {
                    this._stopPump();
                    this._updateShouldScroll(el);
                }
                if (this._chaseStop) this._chaseStop(true);
            };

            el.addEventListener('wheel', (e) => {
                if (e.deltaY < 0) abort();
            }, { passive: true });

            let touchY = null;
            el.addEventListener('touchstart', (e) => {
                touchY = e.touches.length ? e.touches[0].clientY : null;
            }, { passive: true });
            el.addEventListener('touchmove', (e) => {
                if (touchY === null || !e.touches.length) return;
                if (e.touches[0].clientY - touchY > 10) {
                    touchY = null;
                    abort();
                }
            }, { passive: true });

            el.addEventListener('scroll', () => {
                // tracked while idle too, so a jump up between a pump start and its first hop is seen
                const top = el.scrollTop;
                const wentUp = top < this._pumpPrevTop - 1;
                this._pumpPrevTop = top;
                if (this._pumpRaf === null || !wentUp) return;
                if (el.scrollHeight < this._pumpPrevHeight) return;
                this._stopPump();
                this._updateShouldScroll(el);
            }, { passive: true });

            el.addEventListener('load', () => {
                if (this._pumpRaf !== null) return;
                if (this._chaseStop) return;
                if (performance.now() > this._pumpSettleUntil) return;
                if (!this.shouldScroll) return;
                if (el.scrollHeight - el.clientHeight - el.scrollTop > 1) {
                    this._pumpScrollToBottom(el);
                }
            }, true);
        }

        this._suppressScroll = true;
        this._pumpEl = el;
        this._pumpDirty = true;
        this._pumpNeedsInit = true;

        if (this._pumpRaf === null) {
            // scroll anchoring may have just lowered scrollTop, its scroll event still
            // pending: without a fresh baseline that event reads as the user going up
            this._pumpPrevTop = el.scrollTop;
            // the pump owns the position until it stops: anchoring mid-glide would move
            // scrollTop up under it, which the scroll listener can't tell from the user
            el.style.overflowAnchor = 'none';
            // the height of a previous, taller chat would make the scroll listener
            // dismiss a jump up before the first hop as a shrink
            this._pumpPrevHeight = 0;
            // bind the driver once: reusing it drops a closure alloc per hop
            if (this._pumpTick === null) this._pumpTick = (t) => this._pumpStep(t);
            // seed with current time: the first hop must see a frame-sized dt
            this._pumpLast = performance.now();
            this._pumpRaf = requestAnimationFrame(this._pumpTick);
        }
    },

    windowWidth: window.innerWidth,
    isMobile: false,

    showSidebar: true,

    sidebarCollapsed: false,

    sidebarWidth: parseInt(localStorage.getItem('sidebarWidth')) || 288,
    sidebarResizing: false,

    startSidebarResize(e) {
        if (this._sidebarDrag) {
            e.preventDefault();
            return;
        }

        e.preventDefault();
        this.sidebarResizing = true;

        const startX = e.clientX;
        const startWidth = this.sidebarWidth;
        const pointerId = e.pointerId;
        const target = e.currentTarget || e.target;

        try {
            target.setPointerCapture(pointerId);
        } catch (err) {}

        let frameId = null;
        let pendingWidth = startWidth;

        const applyWidth = () => {
            frameId = null;
            this.sidebarWidth = Math.min(560, Math.max(220, pendingWidth));
        };

        const onMove = (ev) => {
            if (ev.pointerId !== undefined && ev.pointerId !== pointerId) return;

            pendingWidth = startWidth + ev.clientX - startX;
            if (frameId !== null) return;

            frameId = requestAnimationFrame(applyWidth);
        };

        let ended = false;
        const onEnd = (ev) => {
            if (ev && ev.pointerId !== undefined && ev.pointerId !== pointerId) return;
            if (ended) return;

            if (frameId !== null) {
                cancelAnimationFrame(frameId);
                applyWidth();
            }

            ended = true;
            this.sidebarResizing = false;
            this._sidebarDrag = null;
            localStorage.setItem('sidebarWidth', String(this.sidebarWidth));

            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onEnd);
            window.removeEventListener('pointercancel', onEnd);
            window.removeEventListener('blur', onEnd);
            if (target) target.removeEventListener('lostpointercapture', onEnd);

            try {
                if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
            } catch (err) {}
        };

        this._sidebarDrag = { pointerId, cleanup: onEnd };

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onEnd);
        window.addEventListener('pointercancel', onEnd);
        window.addEventListener('blur', onEnd);
        if (target) target.addEventListener('lostpointercapture', onEnd);
    },

    resetSidebarWidth() {
        if (this._sidebarDrag) this._sidebarDrag.cleanup();
        this.sidebarWidth = 288;
        localStorage.setItem('sidebarWidth', '288');
    },

    expandReasoning: true,
    _floatingInputObserver: null,
    _floatingInputEl: null,

    observeFloatingInput() {
        const input = document.getElementById('input');
        if (!input) return;

        if (this._floatingInputObserver && this._floatingInputEl === input && input.isConnected) {
            return;
        }

        if (this._floatingInputObserver) {
            this._floatingInputObserver.disconnect();
        }

        let lastHeight = -1;
        let first = true;

        const update = () => {
            const height = input.offsetHeight;
            if (height === lastHeight) return;

            lastHeight = height;
            document.documentElement.style.setProperty('--floating-input-height', `${height}px`);

            if (!first && this.shouldScroll) {
                this.forceScrollToBottom('messages');
            }

            first = false;
        };

        update();

        this._floatingInputObserver = new ResizeObserver(update);
        this._floatingInputObserver.observe(input);
        this._floatingInputEl = input;
    },

    _bottomAnchorObserver: null,
    _bottomAnchorEl: null,

    observeBottomAnchor() {
        const el = document.getElementById('messages');
        if (!el) return;

        if (this._bottomAnchorObserver && this._bottomAnchorEl === el && el.isConnected) {
            return;
        }

        if (this._bottomAnchorObserver) {
            this._bottomAnchorObserver.disconnect();
        }

        let lastClientHeight = el.clientHeight;

        this._bottomAnchorObserver = new ResizeObserver(() => {
            // box size moved (resize / on-screen keyboard): cached bottom is stale
            this._pumpDirty = true;

            const height = el.clientHeight;
            if (height === lastClientHeight) return;

            const shrunk = height < lastClientHeight;
            lastClientHeight = height;

            if (!shrunk || !this.shouldScroll) return;

            this.forceScrollToBottom('messages');
        });

        this._bottomAnchorObserver.observe(el);
        this._bottomAnchorEl = el;
    },

    _contentGrowthObserver: null,
    _contentGrowthEl: null,

    observeContentGrowth() {
        const el = document.getElementById('messages');
        if (!el) return;

        if (this._contentGrowthObserver && this._contentGrowthEl === el && el.isConnected) {
            return;
        }

        if (this._contentGrowthObserver) {
            this._contentGrowthObserver.disconnect();
        }

        this._contentGrowthObserver = new MutationObserver(() => {
            // never measure here: reading scrollHeight reflows the whole chat on
            // every mutation batch. flag it and let the hop remeasure once/frame.
            this._pumpDirty = true;

            if (!this.shouldScroll) return;
            if (this._pumpRaf !== null) return;
            if (this._chaseStop) return;

            this._pumpScrollToBottom(el);
        });

        this._contentGrowthObserver.observe(el, { childList: true, subtree: true });
        this._contentGrowthEl = el;
    },

    applySidebarViewport() {
        if (this.isMobile) { this.showSidebar = false; return; }

        this.showSidebar = localStorage.getItem('showSidebar') !== 'false';
    },

    // i dunno wtf is going on here but somehow theres some race condition in alpine's x-show that makes the sidebarShown flag get desynced. qwen flash next made a hacky fix here but wtf
    // here's qwen flash next's original comment that attempts to explain this:
    //
    // hacky workaround for an alpine x-show desync (mobile, 2026-12-20):
    // the showSidebar flag is sync but display:none lands frames later via a promise
    // chain. racing toggles drop one hide on purpose (cancelled-transition rejections
    // are swallowed), leaving flag=false while the sidebar stays visible. that sticks
    // forever, because x-show ignores same-value writes from then on.
    //
    // so we reconcile: after each write, wait out alpine's chain, then force
    // _x_doHide/_x_doShow if the element still disagrees. mobile only.
    //
    // x-if would make desync impossible but kills x-transition; the real fix might be
    // upstream in alpine. for now, this'll do.
    //
    // TODO: find a better way. this is ridiculous. ~Rose22
    //
    // BEGIN HACKY FIX
    syncSidebarDom() {
        const el = document.getElementById('sidebar');
        if (!el || !this.isMobile) return;

        const want = this.showSidebar;
        const visible = getComputedStyle(el).display !== 'none';
        if (want === visible) return;

        if (visible) {
            if (typeof el._x_doHide === 'function') el._x_doHide();
            else el.style.display = 'none';
        } else {
            if (typeof el._x_doShow === 'function') el._x_doShow();
            else el.style.removeProperty('display');
        }
    },

    checkSidebarLater(tries) {
        if (!this.isMobile) return;

        requestAnimationFrame(() => {
            const el = document.getElementById('sidebar');
            if (!el || !this.isMobile) return;
            if (tries > 0 && (el._x_hidePromise || el._x_transitioning)) {
                this.checkSidebarLater(tries - 1);
                return;
            }
            this.syncSidebarDom();
        });
    },

    _sidebarGuardObserver: null,

    armSidebarGuard() {
        if (this._sidebarGuardObserver) {
            this._sidebarGuardObserver.disconnect();
            this._sidebarGuardObserver = null;
        }

        const store = Alpine.store('ui');
        const probe = Object.getOwnPropertyDescriptor(store, 'showSidebar')
            || Object.getOwnPropertyDescriptor(UI_STORE, 'showSidebar');

        if (!probe || !('value' in probe)) return;

        let val = probe.value;

        Object.defineProperty(store, 'showSidebar', {
            configurable: true,
            enumerable: true,
            get: () => val,
            set: (v) => {
                const changed = v !== val;
                val = v;

                if (changed) {
                    this.checkSidebarLater(120);
                    return;
                }

                requestAnimationFrame(() => this.syncSidebarDom());
            },
        });

        const el = document.getElementById('sidebar');
        if (!el) return;

        this._sidebarGuardObserver = new MutationObserver(() => {
            if (!this.isMobile) return;

            requestAnimationFrame(() => this.checkSidebarLater(1));
        });
        this._sidebarGuardObserver.observe(el, { attributes: true, attributeFilter: ['style'] });
    },
    // END HACKY FIX

    async init() {
        this.windowWidth = window.innerWidth;
        this.isMobile = window.isMobileViewport();

        this.applySidebarViewport();

        this.sidebarCollapsed = localStorage.getItem("sidebarCollapsed") === 'true';

        this.expandReasoning = localStorage.getItem("expandReasoning") !== 'false';

        this.observeFloatingInput();
        this.observeBottomAnchor();
        this.observeContentGrowth();
        this.armSidebarGuard();
    },

    sidebarTab: localStorage.getItem('sidebarTab') || '',

    setSidebarCollapsed(collapsed) {
        this.sidebarCollapsed = Boolean(collapsed);
        localStorage.setItem('sidebarCollapsed', String(this.sidebarCollapsed));
    },

    sidebarTabs() {
        return [...document.querySelectorAll('.sidebar-tab-list .sidebar-tab[data-tab]')]
            .map(b => b.dataset.tab);
    },

    setSidebarTab(tab) {
        if (this.sidebarTab !== tab) {
            this.sidebarTab = tab;
            localStorage.setItem('sidebarTab', tab);
        }

        if (this.sidebarCollapsed) this.setSidebarCollapsed(false);
    },

    saveSidebarVisibility() {
        if (!this.isMobile) localStorage.setItem('showSidebar', String(this.showSidebar));
    },

    showSidebarPanel() {
        if (this.showSidebar) return;

        this.showSidebar = true;
        this.saveSidebarVisibility();
    },

    cycleSidebarTab(direction) {
        const tabs = this.sidebarTabs();
        if (tabs.length < 2) { this.toast('No sidebar tabs to cycle through'); return; }

        this.showSidebarPanel();

        const idx = tabs.indexOf(this.sidebarTab);
        if (idx === -1) {
            this.setSidebarTab(direction < 0 ? tabs[tabs.length - 1] : tabs[0]);
            return;
        }

        this.setSidebarTab(tabs[(idx + direction + tabs.length) % tabs.length]);
    },

    async toggleSidebar() {
        if (this._sidebarDrag) this._sidebarDrag.cleanup();
        this.showSidebar = !this.showSidebar;
        this.saveSidebarVisibility();
    },

    settingsCategory: null,

    async openModal(name, category = null) {
        if (this.currentModal === 'settings' && name !== 'settings') {
            const settings = Alpine.store('settings');
            if (settings.hasChanges &&
                !confirm('You have unsaved settings changes. Open the other dialog without saving?')) {
                return;
            }
        }

        this.settingsCategory = (name === 'settings') ? category : null;
        this._modalSession = (this._modalSession ?? 0) + 1;
        document.body.classList.remove('modal-leaving');
        this.currentModal = name;

        if (name === 'logs') {
            await Alpine.nextTick();

            const el = document.getElementById('log-container');
            if (el) el.scrollTop = el.scrollHeight;
        }
    },
    async closeModal() {
        const modal = this.currentModal;
        if (!modal || this._modalLeaving) return;

        const motionOk = window.animationPreferences?.isEnabled() !== false &&
            window.matchMedia('(prefers-reduced-motion: no-preference)').matches &&
            document.querySelector('.modal');

        if (!motionOk) {
            this.currentModal = null;
            return;
        }

        const session = this._modalSession;
        this._modalLeaving = true;
        document.body.classList.add('modal-leaving');
        const speed = window.animationPreferences?.factor() || 1;
        await new Promise(resolve => setTimeout(resolve, 190 / speed));
        this._modalLeaving = false;
        document.body.classList.remove('modal-leaving');

        if (this.currentModal !== modal || this._modalSession !== session) return;
        this.currentModal = null;
    },

    // @scroll handler: toggles shouldScroll when near the bottom
    onScroll(containerId = 'messages') {
        const el = document.getElementById(containerId);
        if (!el) return;

        if (this._suppressScroll) return;

        this._updateShouldScroll(el);

        Alpine.store('chat').schedulePromptPinRecompute();
    },

    _chaseStop: null,
    _chaseDone: null,

    _chaseToBottom(el) {
        this._stopPump();
        // -- AI GENERATED CODE (qwen3-8-flash-next) :: 2027-01-05 harness:openlumara
        // true = aborted: the superseded chase must skip its final scroll
        if (this._chaseStop) this._chaseStop(true);
        if (this._chaseDone) this._chaseDone();

        this._suppressScroll = true;

        const onImg = () => {
            el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
        };

        let finished = false;
        const done = new Promise((resolve) => {
            const finish = (aborted) => {
                if (finished) return;
                finished = true;
                el.removeEventListener('load', onImg, true);
                this._chaseStop = null;
                this._chaseDone = null;
                this._suppressScroll = false;
                if (!aborted) el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
                this._updateShouldScroll(el);
                resolve();
            };

            el.addEventListener('load', onImg, true);

            this._chaseStop = finish;
            this._chaseDone = resolve;

            (async () => {
                let lastHeight = -1;
                let quiet = 0;
                let atBottomQuiet = 0;

                for (let frame = 0; frame < 90; frame++) {
                    await Alpine.nextTick();
                    el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
                    await new Promise(resolve => requestAnimationFrame(resolve));
                    if (finished) return;
                    if (!this.shouldScroll) break;

                    if (el.scrollHeight === lastHeight) quiet++;
                    else quiet = 0;
                    lastHeight = el.scrollHeight;

                    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
                    atBottomQuiet = remaining <= 1 ? atBottomQuiet + 1 : 0;

                    if (quiet >= 2 && atBottomQuiet >= 2) break;
                }

                await Alpine.nextTick();
                await new Promise(resolve => requestAnimationFrame(resolve));
                finish();
            })();
        });

        return done;
    },

    async scrollToBottom(containerId = 'messages', instant = false) {
        if (!this.shouldScroll) return;

        const el = document.getElementById(containerId);
        if (!el) return;

        if (instant) {
            await this._chaseToBottom(el);
            return;
        }

        // pump follows the stream; mid-glide tokens extend it (hops re-read the bottom).
        // already gliding on this element: just flag a remeasure, no nextTick per token
        if (this._pumpRaf !== null && this._pumpEl === el) {
            this._pumpDirty = true;
            return;
        }

        Alpine.nextTick(() => {
            this._pumpScrollToBottom(el);
        });
    },

    async forceScrollToBottom(containerId = 'messages') {
        const el = document.getElementById(containerId);
        if (!el) return;

        this.shouldScroll = true;
        this.showScrollButton = false;

        await this._chaseToBottom(el);
    },

    async scrollToTurn(turnIndex) {
        if (turnIndex === null || turnIndex === undefined) return;

        const container = document.getElementById('messages');
        if (!container) return;

        this._stopPump();

        let lastTop = -1;
        for (let i = 0; i < 24; i++) {
            await Alpine.nextTick();

            const el = document.querySelector(`[data-turn-index="${turnIndex}"]`);
            if (!el) { break; }

            const containerRect = container.getBoundingClientRect();
            const elementRect = el.getBoundingClientRect();
            const offset = elementRect.top - containerRect.top - (containerRect.height / 2) + (elementRect.height / 2);
            container.scrollTo({ top: container.scrollTop + offset, behavior: 'instant' });

            await new Promise(resolve => requestAnimationFrame(resolve));
            if (container.scrollTop === lastTop) break;
            lastTop = container.scrollTop;
        }

        this.scrollToTurnIndex = null;
    }
}
