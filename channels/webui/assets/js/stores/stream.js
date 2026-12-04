let STREAM_STORE = {
    state: 'idle',
    streamingChatIds: [],
    chatTitles: {},
    chatStates: {},
    chatProgress: {},
    turn: [],
    processing: {},

    nestedChains: {},

    isStreaming() {
        return (this.streamingChatIds ?? []).length > 0;
    },

    isStreamingChat(chatId) {
        return Boolean(chatId) && (this.streamingChatIds ?? []).includes(chatId);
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

    // pending confirmation prompt ({id, prompt}), set by the confirm ws event
    pendingConfirm: null,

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
        this.pendingConfirm = null;
        this.pendingWizard = null;
    }
}
