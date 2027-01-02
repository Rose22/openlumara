let STREAM_STORE = {
    state: 'idle',
    generation: 0,
    streamingChatIds: [],
    peekEnabled: localStorage.getItem('streamPeekEnabled') !== 'false',
    activePeekEnabled: localStorage.getItem('streamPeekActiveEnabled') === 'true',
    chatTitles: {},
    chatStates: {},
    chatProgress: {},
    chatToolNames: {},
    turn: [],
    processing: {},

    nestedChains: {},
    _nestedVersion: 0,
    _nestedCacheVersion: 0,
    _nestedCache: new Map(),

    isStreaming() {
        return (this.streamingChatIds ?? []).length > 0;
    },

    isStreamingChat(chatId) {
        return Boolean(chatId) && (this.streamingChatIds ?? []).includes(chatId);
    },

    entryVisible: {},

    setEntryVisible(chatId, visible) {
        if (visible) {
            this.entryVisible[chatId] = true;
        } else {
            delete this.entryVisible[chatId];
        }
    },

    isEntryVisible(chatId) {
        return Boolean(this.entryVisible[chatId]);
    },

    queuedLabel(chatId) {
        return (chatId && this.requestQueue[chatId]) || "";
    },

    // attach_step 0 == spawned before the parent's first step
    nestedChildren(parentStreamId, attachStep) {
        if (parentStreamId == null) return [];

        const key = parentStreamId + ':' + String(attachStep);

        if (this._nestedCacheVersion === this._nestedVersion && this._nestedCache.has(key)) {
            return this._nestedCache.get(key);
        }

        const children = [];
        for (const id in this.nestedChains) {
            const chain = this.nestedChains[id];
            if (chain.parent_id === parentStreamId && chain.attach_step === attachStep) children.push(chain);
        }

        if (this._nestedCache.size > 64) {
            this._nestedCache.clear();
        }

        this._nestedCache.set(key, children);
        this._nestedCacheVersion = this._nestedVersion;

        return children;
    },

    _invalidateNestedCache() {
        this._nestedVersion++;
        this._nestedCache.clear();
        this._nestedCacheVersion = this._nestedVersion;
    },

    hasNestedChildren(parentStreamId) {
        if (parentStreamId == null) return false;

        const key = 'has:' + parentStreamId;

        if (this._nestedCacheVersion === this._nestedVersion && this._nestedCache.has(key)) {
            return this._nestedCache.get(key);
        }

        let has = false;
        for (const id in this.nestedChains) {
            if (this.nestedChains[id].parent_id === parentStreamId) {
                has = true;
                break;
            }
        }

        if (this._nestedCache.size > 64) {
            this._nestedCache.clear();
        }

        this._nestedCache.set(key, has);
        this._nestedCacheVersion = this._nestedVersion;

        return has;
    },

    // llama.cpp router model-load progress ({status, stage, percent}), null when idle
    modelLoad: null,

    finalMessage: [],

    // pending ui.ask question ({id, question, options}), set by the ask ws event
    pendingAsk: null,

    // queue of pending confirmation prompts ({id, prompt}), appended by the confirm ws event
    confirmQueue: [],

    // api request gate queue: {chat_id: "Queued: 2 requests pending"},
    // full-state pushes from the request_queue ws event; the backend builds the
    // label text.
    // deliberately not touched by clear(): the backend is the source of truth
    // and re-syncs via the stream snapshot
    requestQueue: {},

    // pending ui.wizard flow ({id, title, description, steps}), set by the wizard ws event
    pendingWizard: null,

    async clear() {
        if (typeof AudioManager !== 'undefined') AudioManager.stopProcessingSound();
        this.state = 'idle';
        this.turn = [];
        this.nestedChains = {};
        this._invalidateNestedCache();
        this.userMsg = null;
        this.processing = {};
        this.modelLoad = null;
        this.pendingAsk = null;
        this.confirmQueue = [];
        this.pendingWizard = null;
    }
}

function streamCardData(chatId) {
    return {
        sid: chatId,
        title() {
            const t = Alpine.store('stream').chatTitles[this.sid];
            return t || 'generating..';
        },
        peek() {
            return Alpine.store('chat').peekPreview(this.sid);
        },
        detailsHidden() {
            const settings = Alpine.store('settings');
            const mode = settings?.stepDisplayMode ?? localStorage.getItem('stepDisplayMode') ?? 'default';
            if (mode === 'steps') return true;
            if (settings?.collapseChainDefault ?? localStorage.getItem('collapseChainDefault') === 'true') return true;
            return window.CHAIN_EXPANSION_ENABLED === false;
        },
        thinkingHidden() {
            const settings = Alpine.store('settings');
            const mode = settings?.stepDisplayMode ?? localStorage.getItem('stepDisplayMode') ?? 'default';
            return mode === 'thinking' || this.detailsHidden();
        },
        peekLine() {
            if (this.detailsHidden()) {
                return this.state() ? 'writing..' : '';
            }
            const raw = this.peek();
            if (!raw) return '';
            const lines = raw.trimEnd().split('\n');
            return lines[lines.length - 1] || '';
        },
        reasoningPeekLine() {
            if (this.thinkingHidden()) return '';
            const raw = Alpine.store('chat').reasoningPeekPreview(this.sid);
            if (!raw) return '';
            const lines = raw.trimEnd().split('\n');
            return lines[lines.length - 1] || '';
        },
        toolName() {
            return (Alpine.store('stream').chatToolNames ?? {})[this.sid] || '';
        },
        toolLabel() {
            if (this.detailsHidden()) return 'Processing..';
            const name = this.toolName();
            return name ? `calling ${name}` : 'calling tool';
        },
        state() {
            return (Alpine.store('stream').chatStates ?? {})[this.sid] || '';
        },
        toolBusy() {
            const s = this.state();
            return s === 'calling_tools' || s === 'processing_tools';
        },
        thinking() {
            return this.state() === 'thinking';
        },
        pct() {
            const progress = Alpine.store('stream').chatProgress;
            const p = progress ? progress[this.sid] : null;
            if (!p) return null;
            const v = Number(p.percent);
            return Number.isFinite(v) ? Math.min(Math.max(v, 0), 100) : 0;
        }
    };
}

// One IntersectionObserver per .chats scroll container, shared by every sidebar row.
// root -> { observer, rows: el -> { chatId, visible } }
const peekRoots = new WeakMap();

// Watches a sidebar row's peek visibility; returns the teardown for x-peek-visibility.
function observePeekVisibility(el, chatId) {
    const root = el.closest('.chats');
    if (!root) return () => {};

    let shared = peekRoots.get(root);
    if (!shared) {
        shared = { rows: new WeakMap() };
        shared.observer = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                const row = shared.rows.get(entry.target);
                if (!row) continue;
                const ratio = entry.intersectionRatio;
                const next = row.visible ? ratio > 0.15 : ratio > 0.5;
                if (next !== row.visible) {
                    row.visible = next;
                    Alpine.store('stream').setEntryVisible(row.chatId, next);
                }
            }
        }, { root, threshold: [0, 0.15, 0.5, 1] });
        peekRoots.set(root, shared);
    }

    shared.rows.set(el, { chatId, visible: false });
    shared.observer.observe(el);

    return () => {
        shared.observer.unobserve(el);
        shared.rows.delete(el);
        Alpine.store('stream').setEntryVisible(chatId, false);
    };
}

window.PEEK_SCROLL_DAMP ??= 0.35;

const _peekReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

window.initPeekScroller = function (el) {
    if (typeof el._peekScroller === 'function') el._peekScroller();

    const reducedMotion = _peekReducedMotion;
    let pumpRaf = null;
    let pumpLast = 0;

    const dampFor = (dt) => {
        const base = window.PEEK_SCROLL_DAMP;
        if (base >= 1) return 1;
        return 1 - Math.pow(1 - base, Math.min(dt, 100) / (1000 / 60));
    };

    const stopPump = () => {
        if (pumpRaf !== null) {
            cancelAnimationFrame(pumpRaf);
            pumpRaf = null;
        }
    };

    const pumpHop = (dt) => {
        if (el.clientWidth === 0) return false;
        const max = el.scrollWidth - el.clientWidth;
        const remaining = max - el.scrollLeft;
        if (remaining <= 1) {
            el.scrollLeft = max;
            return false;
        }
        el.scrollLeft += remaining * dampFor(dt);
        return true;
    };

    const pumpStep = (now) => {
        const dt = now - pumpLast;
        pumpLast = now;
        if (!pumpHop(dt)) {
            pumpRaf = null;
            return;
        }
        pumpRaf = requestAnimationFrame(pumpStep);
    };

    const startPump = () => {
        if (el.clientWidth === 0) return;
        const max = el.scrollWidth - el.clientWidth;
        if (reducedMotion.matches || max - el.scrollLeft <= 1) {
            el.scrollLeft = max;
            return;
        }
        if (pumpRaf === null) {
            pumpLast = performance.now();
            pumpRaf = requestAnimationFrame(pumpStep);
        }
    };

    const observer = new MutationObserver(startPump);
    observer.observe(el, { childList: true, characterData: true, subtree: true });

    const stop = () => {
        stopPump();
        observer.disconnect();
        el._peekScroller = null;
    };
    el._peekScroller = stop;

    if (el.clientWidth > 0) el.scrollLeft = el.scrollWidth;

    return stop;
};
