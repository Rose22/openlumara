function ordinal(n) {
    const mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 13) return n + 'th';
    switch (n % 10) {
        case 1: return n + 'st';
        case 2: return n + 'nd';
        case 3: return n + 'rd';
        default: return n + 'th';
    }
}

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

    queuedInfo(chatId) {
        if (!chatId) return null;
        const entry = (this.requestQueue ?? []).find(q => q && q.chat_id === chatId);
        if (!entry) return null;
        const position = Math.max(1, Number(entry.position) || 1);
        const total = Math.max(position, Number(entry.total) || 1);
        const label = total <= 1
            ? 'Queued: next in line'
            : `Queued: ${ordinal(position)} of ${total} in line`;
        return { position, total, label };
    },

    // attach_step 0 == spawned before the parent's first step
    nestedChildren(parentStreamId, attachStep) {
        if (parentStreamId == null) return [];
        return Object.values(this.nestedChains).filter(
            c => c.parent_id === parentStreamId && c.attach_step === attachStep
        );
    },

    // llama.cpp router model-load progress ({status, stage, percent}), null when idle
    modelLoad: null,

    finalMessage: [],

    // pending ui.ask question ({id, question, options}), set by the ask ws event
    pendingAsk: null,

    // queue of pending confirmation prompts ({id, prompt}), appended by the confirm ws event
    confirmQueue: [],

    // api request gate queue: [{chat_id, position, total}], full-state pushes
    // from the request_queue ws event. deliberately not touched by clear():
    // the backend is the source of truth and re-syncs via the stream snapshot
    requestQueue: [],

    // pending ui.wizard flow ({id, title, description, steps}), set by the wizard ws event
    pendingWizard: null,

    async clear() {
        if (typeof AudioManager !== 'undefined') AudioManager.stopProcessingSound();
        this.state = 'idle';
        this.turn = [];
        this.nestedChains = {};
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
            const mode = localStorage.getItem('stepDisplayMode') || 'default';
            if (mode === 'steps') return true;
            if (localStorage.getItem('collapseChainDefault') === 'true') return true;
            return window.CHAIN_EXPANSION_ENABLED === false;
        },
        thinkingHidden() {
            const mode = localStorage.getItem('stepDisplayMode') || 'default';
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
            const p = (Alpine.store('stream').chatProgress ?? {})[this.sid];
            if (!p) return null;
            const v = Number(p.percent);
            return Number.isFinite(v) ? Math.min(Math.max(v, 0), 100) : 0;
        }
    };
}

function peekVisibilityData(chatId) {
    return {
        peekObserver: null,
        initPeek(el) {
            let peekVisible = false;
            const observer = new IntersectionObserver((obs) => {
                const ratio = obs[0].intersectionRatio;
                const next = peekVisible ? ratio > 0.15 : ratio > 0.5;
                if (next !== peekVisible) {
                    peekVisible = next;
                    Alpine.store('stream').setEntryVisible(chatId, next);
                }
            }, { root: el.closest('.chats'), threshold: [0, 0.15, 0.5, 1] });
            observer.observe(el);
            this.peekObserver = observer;
        },
        destroy() {
            if (this.peekObserver) {
                this.peekObserver.disconnect();
                this.peekObserver = null;
            }
            Alpine.store('stream').setEntryVisible(chatId, false);
        }
    };
}

window.PEEK_SCROLL_DAMP ??= 0.35;

window.initPeekScroller = function (el) {
    if (el._peekScroller) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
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
    if (el.firstElementChild) {
        observer.observe(el.firstElementChild, { childList: true, characterData: true, subtree: true });
    }
    el._peekScroller = observer;

    if (el.clientWidth > 0) el.scrollLeft = el.scrollWidth;
};
