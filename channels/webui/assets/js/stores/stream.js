let STREAM_STORE = {
    state: 'idle',
    generation: 0,
    streamingChatIds: [],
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
        peekLine() {
            const raw = this.peek();
            if (!raw) return '';
            const lines = raw.trimEnd().split('\n');
            return lines[lines.length - 1] || '';
        },
        reasoningPeekLine() {
            const raw = Alpine.store('chat').reasoningPeekPreview(this.sid);
            if (!raw) return '';
            const lines = raw.trimEnd().split('\n');
            return lines[lines.length - 1] || '';
        },
        toolName() {
            return (Alpine.store('stream').chatToolNames ?? {})[this.sid] || '';
        },
        toolLabel() {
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
            if (this.state() !== 'processing') return null;
            const p = (Alpine.store('stream').chatProgress ?? {})[this.sid];
            return p && p.percent > 0 ? Math.min(p.percent, 100) : null;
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

window.initPeekScroller = function (el) {
    if (el._peekScroller) return;
    const follow = () => {
        if (el.clientWidth === 0) return;
        el.scrollTo({ left: el.scrollWidth, behavior: 'smooth' });
    };
    const observer = new MutationObserver(follow);
    if (el.firstElementChild) {
        observer.observe(el.firstElementChild, { childList: true, characterData: true, subtree: true });
    }
    el._peekScroller = observer;
    follow();
};
