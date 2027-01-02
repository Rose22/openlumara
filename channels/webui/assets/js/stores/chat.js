/*
 * splices a freshly fetched page of turns into the loaded window.
 */
function mergeTurnPage(existing, existingStart, incoming, incomingStart) {
    incoming = incoming || [];
    existing = existing || [];

    if (existing.length === 0) return incoming;

    const keptPrefix = existing.slice(0, Math.max(0, Math.min(existing.length, incomingStart - existingStart)));

    const merged = incoming.map((turn, i) => {
        const prev = existing[i + incomingStart - existingStart];
        return (prev && prev.hash && prev.hash === turn.hash) ? prev : turn;
    });

    const result = keptPrefix.concat(merged);

    const liveTails = existing.filter(t => t && t.live === true);
    const live = liveTails.length > 0 ? liveTails[liveTails.length - 1] : null;

    for (let i = result.length - 1; i >= 0; i--) {
        if (result[i] && result[i].live === true) result.splice(i, 1);
    }

    if (live) {
        let lastUser = -1;
        for (let i = result.length - 1; i >= 0; i--) {
            if (result[i].role === 'user') { lastUser = i; break; }
        }

        if (lastUser !== -1) result.length = lastUser + 1;
        result.push(live);
    }

    return result;
}

function parseStoredTags() {
    try {
        const parsed = JSON.parse(localStorage.getItem('sidebarTagFilter') || '[]');
        return Array.isArray(parsed) ? parsed.filter(t => typeof t === 'string') : [];
    } catch (err) {
        return [];
    }
}

let _peekCanvas = null;
let _peekCtx = null;
let _peekMetrics = null;
let _peekDomEl = null;
let _peekObservedWidth = 0;
let _peekResizeObserver = null;
// fitted output per raw text, reset whenever the metrics are recomputed
const _peekMemo = new Map();
const PEEK_MEMO_MAX = 32;
let _turnStaggerTimer = null;
let _turnStaggerBlocks = [];
let _turnStaggerGeneration = 0;
// only the newest turns (the ones at the bottom of the view) cascade in
const TURN_STAGGER_COUNT = 8;
const _chatReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// the peek element's width is read once on attach and then kept current by a
// ResizeObserver, so the per-token path never forces a layout
function bindPeekElement(el) {
    if (el === _peekDomEl) return;
    if (_peekResizeObserver) _peekResizeObserver.disconnect();
    _peekDomEl = el;
    if (!el) {
        _peekObservedWidth = 0;
        return;
    }
    _peekObservedWidth = el.clientWidth;
    if (!_peekResizeObserver) {
        _peekResizeObserver = new ResizeObserver(() => {
            if (_peekDomEl) _peekObservedWidth = _peekDomEl.clientWidth;
        });
    }
    _peekResizeObserver.observe(el);
}

function peekMeasureContext(font) {
    if (!_peekCanvas) {
        _peekCanvas = document.createElement('canvas');
        _peekCtx = _peekCanvas.getContext('2d');
    }
    if (_peekCtx.font !== font) _peekCtx.font = font;
    return _peekCtx;
}

function peekFitLine(line, ctx, maxWidth, ellipsisWidth) {
    if (ctx.measureText(line).width <= maxWidth) return line;

    const budget = maxWidth - ellipsisWidth * 2;
    if (budget <= 0) return '...';

    let lo = 0;
    let hi = line.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (ctx.measureText(line.slice(-mid)).width <= budget) lo = mid;
        else hi = mid - 1;
    }
    if (lo === 0) return '...';

    return '...' + line.slice(-lo).trimStart().trimEnd() + '...';
}

CHAT_STORE = {
    dayGroups: [],
    staggerSeenChats: new Set(),
    chatLimit: 10,

    serverRevision: null,

    _reloadInFlight: false,
    _reloadQueued: false,
    dayFetchGen: 0,

    moveChatTarget: null,

    multiSelect: [],
    selectionAnchor: null,

    categories: [],
    chat: {},
    selectedChat: null,
    _switchingTo: null,
    chatSwitchLoading: false,
    _chatLoadGeneration: 0,
    selectedCategory: localStorage.getItem('sidebarCategory') || 'general',

    chatView: localStorage.getItem('sidebarChatView') || '',

    activityChats: {},

    flagChatActivity(chatId) {
        if (!chatId || chatId === this.selectedChat) return;
        this.activityChats[chatId] = true;
    },

    pulseChatActivity(chatId) {
        this.flagChatActivity(chatId);
        if (chatId === this.selectedChat) return;

        this.clearChatPeek(chatId);

        const el = document.getElementById(`chat-${chatId}`);
        if (!el) return;

        if (window.animationPreferences?.isEnabled() === false || _chatReducedMotion.matches) {
            if (el._activityEnd) {
                el.removeEventListener('animationend', el._activityEnd);
                el._activityEnd = null;
            }
            el.classList.remove('activity-pulse');
            return;
        }

        if (el._activityEnd) {
            el.removeEventListener('animationend', el._activityEnd);
            el._activityEnd = null;
        }

        el.classList.remove('activity-pulse');
        void el.offsetWidth;
        el.classList.add('activity-pulse');

        const end = () => {
            el.removeEventListener('animationend', end);
            el._activityEnd = null;
            el.classList.remove('activity-pulse');
        };

        el._activityEnd = end;
        el.addEventListener('animationend', end);
    },

    clearChatActivity(chatId) {
        if (chatId && chatId in this.activityChats) delete this.activityChats[chatId];
        this.clearChatPeek(chatId);
    },

    chatPeeks: {},
    chatReasoningPeeks: {},

    peekPreview(chatId, rawOverride) {
        const raw = rawOverride ?? this.chatPeeks[chatId]?.text;
        if (!raw) return '';

        const lines = raw.trimEnd().split('\n').slice(-2);

        const el = _peekDomEl && _peekDomEl.isConnected ? _peekDomEl : document.querySelector('.stream-jump-peek');
        bindPeekElement(el);
        const width = el ? _peekObservedWidth : 0;
        if (!el || width === 0) return lines.join('\n');

        const now = Date.now();
        if (!_peekMetrics || now - _peekMetrics.at > 300 || _peekMetrics.elWidth !== width) {
            const cs = getComputedStyle(el);
            const inner = width - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
            if (inner > 0) {
                const ctx = peekMeasureContext(`${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`.trim());
                _peekMetrics = {
                    at: now,
                    elWidth: width,
                    width: inner,
                    ellipsis: ctx.measureText('...').width,
                    caret: ctx.measureText('▌').width,
                    ctx,
                };
                _peekMemo.clear();
            }
        }

        if (!_peekMetrics) return lines.join('\n');

        const memoKey = `${width}\0${raw}`;
        const memoHit = _peekMemo.get(memoKey);
        if (memoHit !== undefined) return memoHit;

        const last = lines.length - 1;
        let out = '';
        for (let i = 0; i < lines.length; i++) {
            if (i > 0) out += '\n';
            out += peekFitLine(lines[i], _peekMetrics.ctx,
                _peekMetrics.width - (i === last ? _peekMetrics.caret : 0),
                _peekMetrics.ellipsis);
        }

        if (_peekMemo.size >= PEEK_MEMO_MAX) _peekMemo.delete(_peekMemo.keys().next().value);
        _peekMemo.set(memoKey, out);
        return out;
    },

    reasoningPeekPreview(chatId) {
        return this.peekPreview(null, this.chatReasoningPeeks[chatId]?.text);
    },

    setChatPeek(chatId, text) {
        if (!text) return;
        const current = this.chatPeeks[chatId];
        if (current) {
            current.text = text.slice(-600);
            current.at = Date.now();
            return;
        }
        this.chatPeeks[chatId] = { text: text.slice(-600), at: Date.now() };
    },

    setChatReasoningPeek(chatId, text, stepNo) {
        if (!text) return;
        const current = this.chatReasoningPeeks[chatId];
        if (current) {
            current.text = text.slice(-600);
            current.at = Date.now();
            current.step = stepNo;
            return;
        }
        this.chatReasoningPeeks[chatId] = { text: text.slice(-600), at: Date.now(), step: stepNo };
    },

    appendChatReasoningPeek(chatId, chunk) {
        if (!chunk) return;
        const current = this.chatReasoningPeeks[chatId];
        if (current) {
            current.text = (current.text + chunk).slice(-600);
            current.at = Date.now();
            return;
        }
        this.chatReasoningPeeks[chatId] = { text: chunk.slice(-600), at: Date.now(), step: undefined };
    },

    clearChatReasoningPeek(chatId) {
        if (chatId && chatId in this.chatReasoningPeeks) delete this.chatReasoningPeeks[chatId];
    },

    appendChatPeek(chatId, chunk) {
        if (!chunk) return;
        const current = this.chatPeeks[chatId];
        if (current) {
            current.text = (current.text + chunk).slice(-600);
            current.at = Date.now();
            return;
        }
        this.chatPeeks[chatId] = { text: chunk.slice(-600), at: Date.now() };
    },

    clearChatPeek(chatId) {
        if (chatId && chatId in this.chatPeeks) delete this.chatPeeks[chatId];
        this.clearChatReasoningPeek(chatId);
    },

    async jumpToStreamingChat() {
        const target = (Alpine.store('stream').streamingChatIds ?? []).find(id => id !== this.selectedChat);
        if (!target) return;
        await this.loadChat(target);
        await this.reloadChats();
        if (Alpine.store('ui').isMobile) { Alpine.store('ui').showSidebar = false; }
    },

    turnHistory: [],
    // provisional echo of a user message that is still being preprocessed
    pendingUserTurn: null,
    turnStart: 0,
    totalTurns: 0,
    hasMoreOlder: false,
    loadingOlder: false,
    turnPageSize: 5,
    olderTriggerPx: 300,
    olderPrefetchPx: 600,
    _olderIntersecting: false,
    _olderSwitchActive: false,
    _olderSwitchGeneration: 0,
    _olderAnimationPromise: null,
    _olderObserver: null,
    _olderObserverEl: null,
    _olderAutoFollow: false,
    _olderSwitchCancels: null,
    _unloadQueued: false,
    _lastUnloadAt: 0,

    editingMessageIndex: null,
    editContent: '',

    pinnedTurnIndex: null,
    pinnedPromptHeight: 0,

    releasingTurnIndex: null,
    _releaseTimer: null,

    headerInset(container) {
        return parseFloat(getComputedStyle(container).getPropertyValue('--header-height')) || 0;
    },

    _markerPos: new Map(),
    _markerEls: null,
    _markerRoot: null,
    _markerObserver: null,

    invalidateMarkerPositions() {
        this._markerPos.clear();
        this._markerEls = null;
    },

    // turns are appended to the DOM without going through invalidateMarkerPositions,
    // so watch the direct children of #messages (each '.turn-block') for adds and removes.
    // A '.pin-marker' that mounts inside an existing turn calls invalidateMarkerPositions
    // itself (see directives/prompt_marker.js), so no subtree observation is needed.
    _watchMarkers(container) {
        if (this._markerRoot === container) return;

        if (this._markerObserver) this._markerObserver.disconnect();
        this._markerRoot = container;
        this.invalidateMarkerPositions();
        this._markerObserver = new MutationObserver((records) => this._noteMarkerMutations(records));
        this._markerObserver.observe(container, { childList: true });
    },

    _noteMarkerMutations(records) {
        for (let r = 0; r < records.length; r++) {
            const record = records[r];
            if (this._nodesHoldMarker(record.addedNodes) || this._nodesHoldMarker(record.removedNodes)) {
                this.invalidateMarkerPositions();
                return;
            }
        }
    },

    _nodesHoldMarker(nodes) {
        for (let i = 0; i < nodes.length; i++) {
            const node = nodes[i];
            if (node.nodeType === 1 && (node.matches('.pin-marker') || node.querySelector('.pin-marker'))) return true;
        }
        return false;
    },

    _ensureMarkerPos(container) {
        this._watchMarkers(container);
        this._noteMarkerMutations(this._markerObserver.takeRecords());

        if (this._markerEls === null) {
            this._markerEls = container.querySelectorAll('.pin-marker');
            this._markerPos.clear();
        }

        const markers = this._markerEls;
        if (this._markerPos.size === markers.length) return this._markerPos;

        this._markerPos.clear();

        const scrollTop = container.scrollTop;
        const fresh = new Map();

        for (const marker of markers) {
            const turnEl = marker.nextElementSibling;
            if (!turnEl || !turnEl.matches('.turn')) continue;
            if (!turnEl.querySelector(':scope > .message-wrapper.user')) continue;

            const idx = Number(turnEl.dataset.turnIndex);
            if (!Number.isFinite(idx)) continue;

            fresh.set(idx, {
                turnEl: turnEl,
                flowTop: marker.getBoundingClientRect().top + scrollTop,
                height: turnEl.offsetHeight,
            });
        }

        this._markerPos = fresh;
        return fresh;
    },

    userPromptInView(container, header = null) {
        const positions = this._ensureMarkerPos(container);
        if (positions.size === 0) return false;

        const scrollTop = container.scrollTop;
        const viewTop = scrollTop + (header === null ? this.headerInset(container) : header);
        const viewBottom = scrollTop + container.clientHeight;

        for (const pos of positions.values()) {
            if (pos.flowTop < viewBottom && pos.flowTop + pos.height > viewTop) return true;
        }

        return false;
    },

    updatePromptPin(turnIndex, intersecting, marker) {
        if (intersecting) {
            const cached = this._markerPos.get(turnIndex);
            if (cached) {
                const scroller = document.getElementById('messages');
                if (scroller) cached.flowTop = marker.getBoundingClientRect().top + scroller.scrollTop;
                if (cached.turnEl && cached.turnEl.isConnected) cached.height = cached.turnEl.offsetHeight;
            }

            if (this.pinnedTurnIndex !== turnIndex) return;

            this.pinnedTurnIndex = null;
            this.releasingTurnIndex = turnIndex;

            clearTimeout(this._releaseTimer);
            this._releaseTimer = setTimeout(() => {
                if (this.releasingTurnIndex === turnIndex) this.releasingTurnIndex = null;
            }, 350);
            return;
        }

        if (!this.pinnedPromptsEnabled()) return;

        const container = document.getElementById('messages');
        if (!container) return;

        const scrollTop = container.scrollTop;
        const header = this.headerInset(container);
        const entry = this._ensureMarkerPos(container).get(turnIndex);
        const markerFlowTop = entry ? entry.flowTop : marker.getBoundingClientRect().top + scrollTop;
        if (markerFlowTop - scrollTop > container.getBoundingClientRect().top + header) return;

        if (this.userPromptInView(container, header)) return;

        if (this.pinnedTurnIndex !== null && turnIndex <= this.pinnedTurnIndex) return;

        const turnEl = container.querySelector(`[data-turn-index="${turnIndex}"]`);
        if (!turnEl || turnEl.querySelector('.editing')) return;

        const wrapper = turnEl.querySelector(':scope > .message-wrapper.user');
        if (!wrapper) return;

        this.pinnedPromptHeight = wrapper.offsetHeight;
        this.pinnedTurnIndex = turnIndex;
    },

    _pinnedPromptsEnabled: null,

    refreshPinnedPromptsEnabled() {
        this._pinnedPromptsEnabled = localStorage.getItem('pinnedPromptsEnabled') !== 'false';
        return this._pinnedPromptsEnabled;
    },

    pinnedPromptsEnabled() {
        if (this._pinnedPromptsEnabled === null) this._pinnedPromptsEnabled = localStorage.getItem('pinnedPromptsEnabled') !== 'false';
        return this._pinnedPromptsEnabled;
    },

    clearPromptPin() {
        if (this.pinnedTurnIndex === null) return;

        const releasing = this.pinnedTurnIndex;
        this.pinnedTurnIndex = null;
        this.releasingTurnIndex = releasing;

        clearTimeout(this._releaseTimer);
        this._releaseTimer = setTimeout(() => {
            if (this.releasingTurnIndex === releasing) this.releasingTurnIndex = null;
        }, 350);
    },

    _pinRecomputeQueued: false,
    _pinRecomputeFrame: null,

    schedulePromptPinRecompute() {
        if (this._pinRecomputeQueued) return;

        this._pinRecomputeQueued = true;
        if (!this._pinRecomputeFrame) {
            this._pinRecomputeFrame = () => {
                this._pinRecomputeQueued = false;
                this.recomputePromptPin();
            };
        }
        requestAnimationFrame(this._pinRecomputeFrame);
    },

    recomputePromptPin() {
        const container = document.getElementById('messages');
        if (!container) return;

        if (!this.pinnedPromptsEnabled()) {
            this.clearPromptPin();
            return;
        }

        const scrollTop = container.scrollTop;
        const header = this.headerInset(container);
        if (this.userPromptInView(container, header)) {
            this.clearPromptPin();
            return;
        }

        const boundary = scrollTop + container.getBoundingClientRect().top + header;

        let activeIndex = null;
        let activeWrapper = null;

        for (const [idx, pos] of this._ensureMarkerPos(container)) {
            if (pos.flowTop > boundary) continue;

            const turnEl = pos.turnEl && pos.turnEl.isConnected
                ? pos.turnEl
                : container.querySelector(`[data-turn-index="${idx}"]`);
            if (!turnEl || turnEl.querySelector('.editing')) continue;

            const wrapper = turnEl.querySelector(':scope > .message-wrapper.user');
            if (!wrapper) continue;

            if (activeIndex === null || idx > activeIndex) {
                activeIndex = idx;
                activeWrapper = wrapper;
            }
        }

        if (activeIndex === this.pinnedTurnIndex) return;

        if (this.pinnedTurnIndex !== null) {
            const releasing = this.pinnedTurnIndex;
            this.releasingTurnIndex = releasing;

            clearTimeout(this._releaseTimer);
            this._releaseTimer = setTimeout(() => {
                if (this.releasingTurnIndex === releasing) this.releasingTurnIndex = null;
            }, 350);
        }

        if (activeIndex === null) {
            this.pinnedTurnIndex = null;
            return;
        }

        this.pinnedPromptHeight = activeWrapper.offsetHeight;
        this.pinnedTurnIndex = activeIndex;
    },

    user_input: '',
    last_user_input: '',

    inputHistory: JSON.parse(localStorage.getItem('input_history') || '[]'),
    historyIndex: -1,
    draftValue: '',

    async loadInputHistory() {
        try {
            const saved = await simpleApiFetch('/api/input_history');
            if (Array.isArray(saved)) {
                this.inputHistory = saved;
                localStorage.setItem('input_history', JSON.stringify(saved));
            }
        } catch (err) {
            console.warn('loading input history failed:', err);
        }
    },

    pushInputHistory(msg) {
        msg = (msg || '').trim();
        if (!msg) return;
        if (this.inputHistory[this.inputHistory.length - 1] !== msg) {
            this.inputHistory.push(msg);
            if (this.inputHistory.length > 100) this.inputHistory.shift();
            localStorage.setItem('input_history', JSON.stringify(this.inputHistory));
            // fire-and-forget: the backend is the source of truth now
            simpleApiPost('/api/input_history', { message: msg }).catch(() => {});
        }
        this.historyIndex = -1;
        this.draftValue = '';
    },

    unpushInputHistory(msg) {
        msg = (msg || '').trim();
        if (!msg) return;

        if (this.inputHistory[this.inputHistory.length - 1] === msg) {
            this.inputHistory.pop();
            localStorage.setItem('input_history', JSON.stringify(this.inputHistory));
        }
    },

    historyPrev() {
        if (!this.inputHistory.length) return;
        if (this.historyIndex === -1) {
            this.draftValue = this.user_input;
            this.historyIndex = this.inputHistory.length - 1;
        } else if (this.historyIndex > 0) {
            this.historyIndex--;
        }
        this.user_input = this.inputHistory[this.historyIndex];
    },

    historyNext() {
        if (this.historyIndex === -1) return;
        if (this.historyIndex < this.inputHistory.length - 1) {
            this.historyIndex++;
            this.user_input = this.inputHistory[this.historyIndex];
        } else {
            this.historyIndex = -1;
            this.user_input = this.draftValue;
            this.draftValue = '';
        }
    },

    currentTokenUsage: 0,

    contextBreakdown: null,

    /* ----------------------
     * turn pagination
     * ----------------------- */
    turnAt(absIndex) {
        return this.turnHistory[absIndex - this.turnStart];
    },

    resetWindow() {
        this.invalidateMarkerPositions();
        // drop stagger refs to the previous chat's turn blocks now, not after their 3s timer
        this.clearTurnEntryStagger();

        if (this._olderObserver) {
            this._olderObserver.disconnect();
            this._olderObserver = null;
            this._olderObserverEl = null;
        }
        this._fillingOlder = null;

        this.turnHistory = [];
        this.pendingUserTurn = null;
        this.turnStart = 0;
        this.totalTurns = 0;
        this.hasMoreOlder = false;
        this.loadingOlder = false;
        this.pinnedTurnIndex = null;
        this.pinnedPromptHeight = 0;
        this._olderIntersecting = false;
        this._unloadQueued = false;
        this._lastUnloadAt = 0;
    },

    windowSize() {
        const last = this.turnHistory[this.turnHistory.length - 1];
        const echoed = this.pendingUserTurn && this.turnHistory.includes(this.pendingUserTurn) ? 1 : 0;
        const loaded = this.turnHistory.length - (last && last.live === true ? 1 : 0) - echoed;
        return Math.max(this.turnPageSize, loaded);
    },

    applyTurnPage(result, merge) {
        this.invalidateMarkerPositions();

        const incoming = result.turn_history ?? [];
        const page = result.turn_page ?? {};
        const start = typeof page.start === 'number' ? page.start : Math.max(0, incoming.length - this.turnPageSize);
        const total = typeof page.total === 'number' ? page.total : start + incoming.length;

        if (merge) {
            const keptPrefix = this.turnHistory.length > 0 && this.turnStart < start;
            this.turnHistory = mergeTurnPage(this.turnHistory, this.turnStart, incoming, start);
            if (!keptPrefix) this.turnStart = start;
        } else {
            this.turnHistory = incoming;
            this.turnStart = start;
        }

        this.totalTurns = total;
        this.hasMoreOlder = this.turnStart > 0;
        this._reattachPendingUserTurn();
    },

    /* ----------------------
     * pending user message echo
     *
     * the backend emits user_message_pending the moment a message is accepted,
     * and the authoritative user_message once preprocessing settled it (module
     * hooks are allowed to rewrite the content). in between, reloads rebuild
     * turnHistory from the server page - which does not carry the message yet -
     * so the echo is re-attached after every page merge, and dropped the moment
     * the server page does carry it.
     * ----------------------- */
    _pendingText(content) {
        if (typeof content === 'string') return content;

        if (Array.isArray(content)) {
            return content
                .filter(block => block && typeof block.text === 'string')
                .map(block => block.text)
                .join('\n\n');
        }

        if (content && typeof content === 'object') {
            const inner = content.content ?? content.text ?? '';
            return typeof inner === 'string' ? inner : this._pendingText(inner);
        }

        return '';
    },

    setPendingUserMessage(content) {
        // a new send replaces an echo that never got confirmed
        this.clearPendingUserMessage();

        // the newest real user turn as it stands right now: the echo is only
        // superseded when the server page gains a *newer* one, otherwise sending
        // the same text twice in a row would consider the previous message the
        // real one. keep the absolute index, not the object: a reload can rebuild
        // turn history from fresh objects with the same content
        let baselineIndex = null;
        for (let i = this.turnHistory.length - 1; i >= 0; i--) {
            const turn = this.turnHistory[i];
            if (turn && turn.role === 'user' && turn.pending !== true && turn.live !== true) {
                baselineIndex = this.turnStart + i;
                break;
            }
        }

        this.pendingUserTurn = {
            role: 'user',
            pending: true,
            first_message_index: -1,
            baselineIndex: baselineIndex,
            messages: [{ role: 'user', content: this._pendingText(content) }]
        };

        this._reattachPendingUserTurn();
    },

    _reattachPendingUserTurn() {
        const pending = this.pendingUserTurn;
        if (!pending || pending.superseded === true) return;

        const index = this.turnHistory.indexOf(pending);

        // newest user turn the server knows about, the echo excluded
        let newest = null;
        let newestIndex = -1;
        for (let i = this.turnHistory.length - 1; i >= 0; i--) {
            const turn = this.turnHistory[i];
            if (turn === pending || !turn || turn.role !== 'user' || turn.live === true) continue;
            newest = turn;
            newestIndex = this.turnStart + i;
            break;
        }

        if (newest && (pending.baselineIndex == null || newestIndex > pending.baselineIndex) &&
                (newest.messages?.[0]?.content ?? '') === (pending.messages?.[0]?.content ?? '')) {
            // the real message arrived: replace the echo instead of doubling up
            if (index >= 0) this.turnHistory.splice(index, 1);
            this.pendingUserTurn = null;
            return;
        }

        if (index >= 0) return;

        // sits above the live assistant turn the stream is building
        const last = this.turnHistory[this.turnHistory.length - 1];
        if (last && last.live === true) this.turnHistory.splice(this.turnHistory.length - 1, 0, pending);
        else this.turnHistory.push(pending);
    },

    // the authoritative user_message has arrived: stop re-attaching the echo,
    // but keep it on screen until the reload carrying the real message landed
    supersedePendingUserMessage() {
        if (this.pendingUserTurn) this.pendingUserTurn.superseded = true;
    },

    clearPendingUserMessage() {
        const pending = this.pendingUserTurn;
        this.pendingUserTurn = null;
        if (!pending) return;

        const index = this.turnHistory.indexOf(pending);
        if (index >= 0) this.turnHistory.splice(index, 1);
    },

    async loadOlderTurns() {
        if (this.loadingOlder || !this.hasMoreOlder) return;

        this.loadingOlder = true;

        try {
            const result = await simpleApiFetch(
                `/api/chat/turns?before=${this.turnStart}&limit=${this.turnPageSize}`
            );
            if (!result) return;

            const turns = result.turns ?? [];
            if (turns.length === 0) {
                this.hasMoreOlder = false;
                return;
            }

            this.turnHistory = turns.concat(this.turnHistory);
            this.turnStart = result.start;
            this.totalTurns = result.total;
            this.hasMoreOlder = result.start > 0;
        } catch (err) {
            console.warn('loading older turns failed:', err);
        } finally {
            this.loadingOlder = false;
        }
    },

    async resyncWindow() {
        if (this.turnHistory.length === 0) {
            await this.reloadChat();
            return;
        }

        const size = Math.min(this.windowSize(), 200);
        const result = await simpleApiFetch(
            `/api/chat/turns?before=${this.turnStart + size}&limit=${size}`
        );
        if (!result) return;

        const turns = result.turns ?? [];
        const keepCount = Math.max(0, Math.min(this.turnHistory.length, result.start - this.turnStart));

        this.turnHistory = this.turnHistory.slice(0, keepCount).concat(turns);
        if (keepCount === 0) this.turnStart = result.start;
        this.totalTurns = result.total;
        this.hasMoreOlder = this.turnStart > 0;
        this._reattachPendingUserTurn();
    },

    observeOlderTurns() {
        const root = document.getElementById('messages');
        const el = root?.querySelector('.older-turns');
        if (!root || !el) {
            if (this._olderObserver) {
                this._olderObserver.disconnect();
                this._olderObserver = null;
                this._olderObserverEl = null;
            }
            return;
        }

        if (this._olderObserver) this._olderObserver.disconnect();

        this._olderObserverEl = el;
        this._olderObserver = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (entry.isIntersecting) this.loadOlderTurnsFromIntersect();
                else this.olderTurnsLeftIntersect();
            }
        }, { root, rootMargin: `${this.olderPrefetchPx}px 0px 0px 0px` });
        this._olderObserver.observe(el);
    },

    rearmOlderIntersect() {
        if (!this._olderObserver) {
            this.observeOlderTurns();
            return;
        }

        if (!this._olderObserverEl || !this._olderObserverEl.isConnected) {
            this.observeOlderTurns();
            return;
        }

        this._olderObserver.unobserve(this._olderObserverEl);
        this._olderObserver.observe(this._olderObserverEl);
    },

    _armSwitchFollow() {
        this._olderAutoFollow = true;
        if (this._olderSwitchCancels) return;
        const el = document.getElementById('messages');
        if (!el) return;
        const cancel = () => { this._olderAutoFollow = false; };
        const opts = { passive: true };
        el.addEventListener('wheel', cancel, opts);
        el.addEventListener('touchmove', cancel, opts);
        el.addEventListener('keydown', cancel);
        this._olderSwitchCancels = { el, cancel, opts };
    },

    _disarmSwitchFollow() {
        if (!this._olderSwitchCancels) return;
        const { el, cancel, opts } = this._olderSwitchCancels;
        el.removeEventListener('wheel', cancel, opts);
        el.removeEventListener('touchmove', cancel, opts);
        el.removeEventListener('keydown', cancel);
        this._olderSwitchCancels = null;
    },

    _finishOlderSwitch(generation) {
        if (this._olderSwitchGeneration !== generation) return;
        this._olderSwitchActive = false;
        this.rearmOlderIntersect();
        const follow = this._olderAutoFollow;
        this._disarmSwitchFollow();
        this._olderAutoFollow = false;
        if (follow) Alpine.store('ui').forceScrollToBottom();
    },

    loadOlderTurnsFromIntersect() {
        this._olderIntersecting = true;
        if (this._olderSwitchActive) return;
        this._fillOlderWhileIntersecting();
    },

    olderTurnsLeftIntersect() {
        this._olderIntersecting = false;
    },

    async _fillOlderWhileIntersecting() {
        // one fill loop at a time: each intersect enter would otherwise start another
        if (this._fillingOlder) return;
        // a Symbol, because Alpine hands plain objects back wrapped in a Proxy that never === the original
        const run = Symbol('fill');
        this._fillingOlder = run;
        try {
            // resetWindow() clears _fillingOlder, which retires this loop
            while (this._fillingOlder === run && this._olderIntersecting && this.hasMoreOlder && !this._olderSwitchActive) {
                const sinceUnload = performance.now() - this._lastUnloadAt;

                if (sinceUnload < 300) {
                    await new Promise(resolve => setTimeout(resolve, 300 - sinceUnload + 1));
                    if (!this._olderIntersecting || this._olderSwitchActive) return;
                    continue;
                }

                if (this.loadingOlder) {
                    await Alpine.nextTick();
                    continue;
                }

                await this.loadOlderTurns();
                await Alpine.nextTick();
                await new Promise(resolve => requestAnimationFrame(resolve));
            }
        } finally {
            if (this._fillingOlder === run) this._fillingOlder = null;
        }
    },

    scheduleUnloadCheck() {
        if (this._unloadQueued) return;
        this._unloadQueued = true;
        requestAnimationFrame(() => {
            this._unloadQueued = false;
            this._runUnloadCheck();
        });
    },

    _runUnloadCheck() {
        const messages = document.getElementById('messages');
        if (!messages || messages.classList.contains('anchor-hidden')) return;
        if (this.loadingOlder) return;
        if (this.turnHistory.length <= this.turnPageSize) return;

        const turnEls = [...messages.querySelectorAll('#messages > .turn-block .turn')];
        if (turnEls.length < 2) return;

        const keepAbove = Math.max(this.olderTriggerPx * 2 + 200, 600);
        const cutLine = messages.getBoundingClientRect().top - keepAbove;

        let maxDrop = this.turnHistory.length - this.turnPageSize;
        if (this.turnHistory[this.turnHistory.length - 1]?.live === true) {
            maxDrop = Math.min(maxDrop, this.turnHistory.length - 1);
        }

        let lastUser = -1;
        for (let i = this.turnHistory.length - 1; i >= 0; i--) {
            if (this.turnHistory[i]?.role === 'user') { lastUser = i; break; }
        }
        if (lastUser !== -1) maxDrop = Math.min(maxDrop, lastUser);

        const viewTop = messages.getBoundingClientRect().top + this.headerInset(messages);

        let drop = 0;
        for (let t = 0; t < turnEls.length; t++) {
            if (drop >= maxDrop) break;

            const turnEl = turnEls[t];
            const idx = Number(turnEl.dataset.turnIndex);
            if (!Number.isFinite(idx) || idx !== this.turnStart + drop) break;

            if (turnEl.getBoundingClientRect().bottom >= cutLine) break;

            if (turnEl.querySelector(':scope > .message-wrapper.user')) {
                let nextMarker = null;
                for (let u = t + 1; u < turnEls.length; u++) {
                    if (turnEls[u].querySelector(':scope > .message-wrapper.user')) {
                        nextMarker = turnEls[u].previousElementSibling;
                        break;
                    }
                }

                if (!nextMarker || nextMarker.getBoundingClientRect().top >= viewTop) break;
            }

            drop++;
        }
        if (drop <= 0) return;

        this._dropPrefixTurns(drop);
        this._lastUnloadAt = performance.now();

        Alpine.nextTick(() => {
            Alpine.store('ui')._updateShouldScroll(messages);
        });
    },

    _dropPrefixTurns(drop) {
        if (drop <= 0) return;

        this.invalidateMarkerPositions();

        if (this.pinnedTurnIndex !== null && this.pinnedTurnIndex - this.turnStart < drop) {
            this.clearPromptPin();
        }

        this.turnHistory = this.turnHistory.slice(drop);
        this.turnStart += drop;
        this.hasMoreOlder = this.turnStart > 0;
    },

    async fillViewport(maxPages = 8) {
        const el = document.getElementById('messages');
        if (!el) return;

        let pages = 0;
        while (this.hasMoreOlder && pages < maxPages && el.scrollHeight <= el.clientHeight + 8) {
            await this.loadOlderTurns();
            await Alpine.nextTick();
            pages++;
        }

        if (pages > 0 && Alpine.store('ui').shouldScroll) {
            el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
        }
    },

    async load() {
        try {
            const categoriesReady = this.reloadCategories();
            this.loadInputHistory();

            await categoriesReady;

            const cats = this.categories ?? [];
            if (this.selectedCategory && !cats.includes(this.selectedCategory)) {
                this.selectedCategory = cats.includes('general')
                    ? 'general'
                    : (cats[0] ?? 'general');
            }
            localStorage.setItem('sidebarCategory', this.selectedCategory);

            localStorage.removeItem('lastSelectedChat');

            await this.reloadChats(true);
        } finally {
            // the initial chat selection has now settled (it stays null when
            // no chat loads at startup, which is intended). module boots
            // wait on this flag instead of guessing: e.g. adventure_games
            // drops its pre-paint immersion guess when it settles on null.
            this._initialLoadDone = true;
        }
    },

    /* ----------------------
     * chat manipulation
     * ----------------------- */
    /*
     * scrolls the rendered chat to its end, loading older turns + waiting for
     * images to settle. leaves visibility to the caller (loader / anchor-hidden)
     */
    async settleToBottom() {
        const ui = Alpine.store('ui');
        const el = document.getElementById('messages');

        if (!el) {
            await ui.forceScrollToBottom();
            return;
        }

        await Alpine.nextTick();
        await ui.forceScrollToBottom();
        await this.fillViewport();
        await ui.forceScrollToBottom();

        this.recomputePromptPin();
        el.scrollTop = el.scrollHeight;
        await Alpine.nextTick();
        el.scrollTop = el.scrollHeight;
        ui.shouldScroll = true;
        ui.showScrollButton = false;
    },

    async anchorToBottom(beforeReveal = null) {
        const el = document.getElementById('messages');
        if (!el) {
            await Alpine.store('ui').forceScrollToBottom();
            return;
        }
        el.classList.add('anchor-hidden');
        try {
            await this.settleToBottom();
            this.chatSwitchLoading = false;
            if (beforeReveal) beforeReveal();
        } finally {
            el.classList.remove('anchor-hidden');
        }
    },

    pruneStaggerSeen() {
        const keep = new Set();
        for (const group of this.dayGroups) {
            for (const c of (group.chats ?? [])) keep.add(c.id);
        }
        for (const c of (this.customChats ?? [])) keep.add(c.id);
        for (const id of this.staggerSeenChats) {
            if (!keep.has(id)) this.staggerSeenChats.delete(id);
        }
    },

    clearTurnEntryStagger() {
        _turnStaggerGeneration += 1;
        if (_turnStaggerTimer !== null) {
            clearTimeout(_turnStaggerTimer);
            _turnStaggerTimer = null;
        }

        const blocks = new Set(_turnStaggerBlocks);
        document.querySelectorAll('#messages > .turn-block.turn-load-in').forEach(block => blocks.add(block));
        for (const block of blocks) {
            block.classList.remove('turn-load-in');
            block.style.removeProperty('--turn-load-delay');
        }
        _turnStaggerBlocks = [];
    },

    staggerTurnEntry(previous, chatId, force = false) {
        if (this.selectedChat !== chatId) return;
        this.clearTurnEntryStagger();
        if (((!previous || previous === chatId) && !force)
            || window.animationPreferences?.isEnabled() === false
            || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return;
        }

        // clearTurnEntryStagger() already stripped turn-load-in, so adding it here starts the animation
        const blocks = Array.from(document.querySelectorAll('#messages > .turn-block')).slice(-TURN_STAGGER_COUNT);
        if (blocks.length === 0) return;

        const last = blocks.length - 1;
        blocks.forEach((block, idx) => {
            block.style.setProperty('--turn-load-delay', `${(last - idx) * 24}ms`);
            block.classList.add('turn-load-in');
        });

        _turnStaggerBlocks = blocks;
        const generation = _turnStaggerGeneration;
        _turnStaggerTimer = setTimeout(() => {
            if (generation === _turnStaggerGeneration) {
                this.clearTurnEntryStagger();
            }
        }, 3000);
    },

    chatCarouselDirection(previous, chatId) {
        const cards = Array.from(document.querySelectorAll('#chat-list .item[id^="chat-"]'));
        const fromIndex = cards.findIndex(card => card.id === `chat-${previous}`);
        const toIndex = cards.findIndex(card => card.id === `chat-${chatId}`);
        return fromIndex >= 0 && toIndex >= 0 && toIndex < fromIndex ? -1 : 1;
    },

    chatCarouselMode() {
        return localStorage.getItem('chatSwitchAnimationsEnabled') === 'false' ? 'off' : 'horizontal';
    },

    chatAnimationsAllowed() {
        return this.chatCarouselMode() !== 'off'
            && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
            && window.animationPreferences?.isEnabled() !== false;
    },

    async runChatCarousel(update, previous, chatId, waitForFinish = false, trackFinish = false) {
        if (!previous || previous === chatId || !this.chatAnimationsAllowed()) {
            if (trackFinish) this._olderAnimationPromise = Promise.resolve();
            await update();
            return;
        }

        // swap the DOM first, then slide #messages in on the compositor. a view transition here
        // snapshotted and re-rasterized the whole message list twice per switch (GPU process hog).
        await update();
        const animation = this.playChatCarousel(previous, chatId);
        if (waitForFinish && animation) {
            await animation.finished.catch(() => {});
        }
        if (trackFinish) this._olderAnimationPromise = animation ? animation.finished.catch(() => {}) : Promise.resolve();
    },

    playChatCarousel(previous, chatId) {
        const element = document.getElementById('messages');
        if (!element || previous === chatId || typeof element.animate !== 'function' || !this.chatAnimationsAllowed()) return;

        const direction = this.chatCarouselDirection(previous, chatId);
        const speed = window.animationPreferences?.factor() || 1;
        element._chatCarouselAnimation?.cancel();
        element._chatCarouselAnimation = element.animate([
            { opacity: 0.4, transform: `translate3d(${direction * 140}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' }
        ], {
            duration: 300 / speed,
            easing: 'cubic-bezier(0.4, 0, 0.2, 1)'
        });
        return element._chatCarouselAnimation;
    },

    async runChatLoadCarousel(load, update, previous, chatId, generation, settle = null) {
        const targetId = () => typeof chatId === 'function' ? chatId() : chatId;
        const isCurrent = () => {
            if (generation !== this._chatLoadGeneration) return false;
            if (typeof chatId !== 'function') return this.selectedChat === chatId;
            return this.selectedChat === previous || this.selectedChat === targetId();
        };

        this.chatSwitchLoading = false;
        const fromEmpty = !previous;
        // same chat reselected, or a no-settle caller (new chat) with nothing to slide in
        // from: just load it, no transition. new chat auto-created from the empty state on
        // send lands here too, which is why it must stay animation-free.
        if (previous === targetId() || (fromEmpty && !settle)) {
            const result = await load();
            if (result && isCurrent()) await update(result);
            if (result && settle && isCurrent()) await settle();
            return result;
        }

        let timer = null;
        let loadingTransition = null;
        let settled = false;
        const loadPromise = (async () => {
            try {
                const result = await load();
                settled = true;
                return result;
            } catch (error) {
                settled = true;
                throw error;
            }
        })();

        timer = setTimeout(() => {
            const id = targetId();
            if (settled || !isCurrent() || !id || id === previous) return;
            if (fromEmpty) {
                this.chatSwitchLoading = true;
                return;
            }
            loadingTransition = this.runChatCarousel(async () => {
                if (!isCurrent()) return;
                this.chatSwitchLoading = true;
                await Alpine.nextTick();
            }, previous, id, true);
            loadingTransition.catch(() => {});
        }, 300);

        try {
            const result = await loadPromise;
            if (timer) clearTimeout(timer);
            if (loadingTransition) await loadingTransition.catch(() => {});

            if (result && isCurrent()) {
                if (!settle) {
                    await this.runChatCarousel(async () => {
                        if (!isCurrent()) return;
                        await update(result);
                    }, previous, targetId(), false, true);
                } else if (fromEmpty || this.chatSwitchLoading) {
                    // loader up (or nothing to slide from, so we raise our own cover).
                    // render + settle OUTSIDE a view transition (a pending one freezes the
                    // page); a fast load from empty has no loader so hide with anchor-hidden.
                    // then reveal on the live dom: clearing the loader and arming the stagger
                    // in the same tick bubbles the turns in bottom-first once loading is done.
                    const el = document.getElementById('messages');
                    const hide = el && !this.chatSwitchLoading;
                    if (hide) el.classList.add('anchor-hidden');
                    try {
                        await update(result);
                        if (!isCurrent()) return;
                        await settle();
                        if (!isCurrent()) return;
                        this.chatSwitchLoading = false;
                        this.staggerTurnEntry(previous, targetId(), true);
                        await Alpine.nextTick();
                    } finally {
                        if (hide) el.classList.remove('anchor-hidden');
                    }
                } else {
                    await this.runChatCarousel(async () => {
                        if (!isCurrent()) return;
                        await update(result);
                    }, previous, targetId(), false, true);
                    if (isCurrent()) {
                        await this.anchorToBottom(() => this.staggerTurnEntry(previous, targetId()));
                    }
                }
            } else if (generation === this._chatLoadGeneration) {
                this.chatSwitchLoading = false;
            }
            return result;
        } catch (error) {
            if (timer) clearTimeout(timer);
            if (loadingTransition) await loadingTransition.catch(() => {});
            if (generation === this._chatLoadGeneration) this.chatSwitchLoading = false;
            throw error;
        } finally {
            if (timer) clearTimeout(timer);
        }
    },

    async loadChat(chatId) {
        this.clearChatSelection();
        if (this.selectedChat === chatId || this._switchingTo === chatId) { return; }

        const generation = ++this._chatLoadGeneration;
        const stream = Alpine.store('stream');
        const previous = this.selectedChat;
        const previousCategory = this.selectedCategory;
        this.clearTurnEntryStagger();

        this._switchingTo = chatId;
        this._olderSwitchActive = true;
        this._olderSwitchGeneration = generation;
        this._olderAnimationPromise = null;
        this._armSwitchFollow();
        this.selectedChat = chatId;
        this.clearChatActivity(chatId);

        try {
            await stream.clear();
            if (generation !== this._chatLoadGeneration || this.selectedChat !== chatId) return;

            const result = await this.runChatLoadCarousel(
                () => simpleApiFetch(`/api/chat/load/${chatId}?limit=${this.turnPageSize}`),
                async (result) => {
                    if (this.selectedChat !== chatId) return;
                    if (Array.isArray(result.streaming_chat_ids)) {
                        stream.streamingChatIds = result.streaming_chat_ids;
                    }
                    this.resetWindow();
                    this.chat = result;
                    if (!result.custom) this.selectedCategory = result.category;
                    if (typeof result.revision === 'number') this.serverRevision = result.revision;
                    this.applyTurnPage(result, false);
                    this.currentTokenUsage = result.token_usage;

                    // chat/load just recorded this chat as seen on the backend -
                    // sync the local list so it drops out of the special area now
                    this.syncSpecialSeen(chatId);
                    await Alpine.nextTick();
                },
                previous,
                chatId,
                generation,
                () => this.settleToBottom()
            );

            if (this.selectedChat !== chatId) return;
            if (!result) {
                this._switchingTo = null;
                this.selectedChat = previous;
                if (previous) { await this.reloadChat(); }
                return;
            }

            const categoryChanged = !result.custom && result.category !== previousCategory;
            if (categoryChanged) {
                await this.reloadCategories();
                await this.reloadChats(true);
            }
            await this.ensureChatVisible(chatId);

            await simpleSocketSend({ type: 'attach_stream', chat_id: chatId });
            document.getElementById('user-input')?.focus();
        } finally {
            if (this._switchingTo === chatId) {
                this._switchingTo = null;
            }
            if (generation === this._chatLoadGeneration) {
                this.chatSwitchLoading = false;
            }
            if (this._olderSwitchGeneration === generation) {
                const olderAnimation = this._olderAnimationPromise;
                if (olderAnimation) {
                    this._olderAnimationPromise = null;
                    olderAnimation.then(() => this._finishOlderSwitch(generation));
                } else {
                    this._finishOlderSwitch(generation);
                }
            }
        }
    },

    /* ----------------------
     * sidebar search
     * ----------------------- */
    searchQuery: '',
    searchResults: [],
    searchLoading: false,
    searchDebounce: null,

    searchInContent: localStorage.getItem('sidebarSearchInContent') === 'true',

    get searching() { return Boolean(this.searchQuery.trim()); },

    /* ----------------------
     * tag filter (sidebar)
     * ----------------------- */
    selectedTags: parseStoredTags(),
    availableTags: [],

    tagParam() {
        return this.selectedTags.map(t => `&tags=${encodeURIComponent(t)}`).join('');
    },

    async loadTags() {
        const qs = this.catParam();
        const url = `/api/chats/tags${qs ? `?${qs.slice(1)}` : ''}`;

        let tags = null;
        try {
            tags = await simpleApiFetch(url);
        } catch (err) {
            console.warn('loading chat tags failed:', err);
            return;
        }

        this.availableTags = tags ?? [];

        // drop tag selections that no longer exist; the following refresh picks it up
        const pruned = this.selectedTags.filter(t => this.availableTags.includes(t));
        if (pruned.length !== this.selectedTags.length) {
            this.selectedTags = pruned;
            localStorage.setItem('sidebarTagFilter', JSON.stringify(pruned));
        }
    },

    async toggleTag(tag) {
        this.clearChatSelection();
        if (this.selectedTags.includes(tag)) {
            this.selectedTags = this.selectedTags.filter(t => t !== tag);
        } else {
            this.selectedTags = [...this.selectedTags, tag];
        }
        localStorage.setItem('sidebarTagFilter', JSON.stringify(this.selectedTags));
        await this.reloadChats();
    },

    async clearTags() {
        if (this.selectedTags.length === 0) { return; }
        this.clearChatSelection();
        this.selectedTags = [];
        localStorage.setItem('sidebarTagFilter', '[]');
        await this.reloadChats();
    },

    /* ----------------------
     * day groups (sidebar)
     * ----------------------- */
    collapsedDays: {},

    tzOffset() {
        // JS getTimezoneOffset: minutes behind UTC (CEST -> -120)
        return new Date().getTimezoneOffset();
    },

    catParam() {
        return this.selectedCategory ? `&category=${encodeURIComponent(this.selectedCategory)}` : '';
    },

    todayKey() {
        return localDayKey(new Date());
    },

    /* ----------------------
     * time tabs (sidebar): Today / Week / Older.
     * ----------------------- */
    timeTab: localStorage.getItem('sidebarTimeTab') || 'today',

    setTimeTab(tab) {
        if (this.timeTab === tab) { return; }
        this.clearChatSelection();
        this.timeTab = tab;
        localStorage.setItem('sidebarTimeTab', tab);
    },

    groupTab(key) {
        if (!key || key === 'undated') { return 'older'; }
        if (key === this.todayKey()) { return 'today'; }
        if (key.startsWith('last-week-')) { return 'week'; }
        return key.split('-').length >= 3 ? 'week' : 'older';
    },

    // the x-for source in sidebar.html (search results bypass the tabs)
    visibleGroups() {
        if (this.searching) { return this.displayGroups(); }
        return this.dayGroups.filter(g => this.groupTab(g.key) === this.timeTab);
    },

    isGroupCollapsed(group) {
        // never collapse search results: hiding matches behind a header is maddening
        if (this.searching) { return false; }
        if (group.key in this.collapsedDays) { return Boolean(this.collapsedDays[group.key]); }
        // Older-tab month groups start collapsed; Today/Week day groups stay expanded
        return this.groupTab(group.key) === 'older';
    },

    toggleDayGroup(group) {
        const collapse = !this.isGroupCollapsed(group);
        this.collapsedDays[group.key] = collapse;

        if (collapse) {
            group.chats = [];
            group.offset = 0;
            group.loaded = false;
            group.hasMore = group.count > 0;
        } else {
            Alpine.nextTick(() => this.ensureDayChatsFilled(group));
        }
    },

    async ensureDayChatsFilled(group, el) {
        while (true) {
            // the x-if may have (re)rendered the loader: re-resolve it
            if (!el || !el.isConnected) {
                el = document.querySelector(`[data-day-loader="${group.key}"]`);
            }
            if (!el || !el.isConnected) { break; }

            const container = el.closest('.chats');
            if (!container || !group.hasMore) { break; }

            // another call is fetching this group: wait for it
            if (group.loading) {
                await new Promise(resolve => setTimeout(resolve, 50));
                continue;
            }

            const rect = el.getBoundingClientRect();
            const crect = container.getBoundingClientRect();
            const visible = rect.top < crect.bottom && rect.bottom > crect.top;
            if (!visible) { break; }

            const progressed = await this.loadDayChats(group);
            if (!progressed) { break; }

            // let alpine render the new chats before re-measuring
            await Alpine.nextTick();
        }
    },

    // x-for source in sidebar.html: day groups, or bucketed search results while searching
    displayGroups() {
        if (!this.searching) { return this.dayGroups; }

        const groups = [];
        const byKey = {};

        for (const chat of this.searchResults) {
            const key = chat.group_key || 'undated';
            if (!(key in byKey)) {
                byKey[key] = { key: key, label: chat.group_label || 'Undated', chats: [] };
                groups.push(byKey[key]);
            }
            byKey[key].chats.push(chat);
        }

        return groups;
    },

    _reloadGroupsCycle: null,
    _reloadGroupsQueued: false,

    async reloadDayGroups() {
        // -- AI GENERATED CODE (qwen3-8-flash-next) :: 2027-01-05 harness:openlumara
        // one reload cycle at a time. a single delete fires a burst of reloads
        // (local reloadChats + the chat_deleted socket reload + a fallback chat
        // load); when they overlap, each pass resets day groups the previous
        // pass just refetched and discards the other's in-flight pages, so a
        // group can be left stuck at one page. concurrent callers now queue a
        // trailing pass and await this shared cycle, so the last writer always
        // lands a complete, filled group state.
        if (this._reloadGroupsCycle) {
            this._reloadGroupsQueued = true;
            return this._reloadGroupsCycle;
        }
        this._reloadGroupsCycle = this._runReloadDayGroups();
        return this._reloadGroupsCycle;
    },

    async _runReloadDayGroups() {
        try {
            do {
                this._reloadGroupsQueued = false;
                await this._reloadDayGroupsPass();
            } while (this._reloadGroupsQueued);
        } finally {
            this._reloadGroupsCycle = null;
        }
    },

    async _reloadDayGroupsPass() {
        const gen = ++this.dayFetchGen;

        const scroller = document.querySelector('.chats');
        const keepScroll = scroller ? scroller.scrollTop : 0;

        // tagParam() narrows day counts to the active tag filter
        const groupList = await simpleApiFetch(
            `/api/chats/days?tz_offset=${this.tzOffset()}${this.catParam()}${this.tagParam()}`
        );

        // stale: a newer reload superseded this one
        if (gen !== this.dayFetchGen) { return; }

        const incoming = groupList ?? [];

        const previousGroups = new Map(this.dayGroups.map(g => [g.key, g]));

        this.dayGroups = incoming.map(g => {
            const previous = previousGroups.get(g.key);
            if (!previous) {
                return {
                    key: g.key,
                    label: g.label,
                    count: g.count,
                    chats: [],
                    offset: 0,
                    reloadSize: 0,
                    hasMore: g.count > 0,
                    loading: false,
                    loaded: false
                };
            }

            const countChanged = previous.count !== g.count;
            previous.label = g.label;
            previous.count = g.count;

            const touched = countChanged || g.key === this.todayKey() ||
                previous.chats.some(c => c.id === this.selectedChat);
            if (touched) {
                previous.swapNext = true;
                // refetch the whole (bounded) group in one swap: at least what's
                // on screen now, and up to the new count so the swap doesn't
                // come up one chat short and make the loader flash again
                previous.reloadSize = Math.min(200, Math.max(this.chatLimit, g.count, previous.chats.length));
                previous.offset = 0;
                previous.hasMore = g.count > 0;
                previous.loaded = false;
            }

            return previous;
        });

        const needsFetch = g => !g.loaded && g.hasMore &&
            !this.isGroupCollapsed(g) && this.groupTab(g.key) === this.timeTab;

        await Promise.all(
            this.dayGroups.filter(needsFetch).map(g => this.loadDayChats(g))
        );

        await Alpine.nextTick();
        const canFill = g => g.hasMore &&
            !this.isGroupCollapsed(g) && this.groupTab(g.key) === this.timeTab;
        await Promise.all(
            this.dayGroups.filter(canFill).map(g => this.ensureDayChatsFilled(g))
        );

        await this.loadCustomChats();

        this.pruneStaggerSeen();

        if (scroller) {
            scroller.scrollTop = keepScroll;
        }
    },

    customChats: [],

    // the backend owns the 'has new activity' verdict: /api/chats/custom ships
    // special_updated per chat (chat.updated vs the server-side seen marker,
    // recorded when the chat is opened). the frontend only suppresses the dot
    // for the chat that's currently open.
    isSpecialUpdated(chat) {
        return Boolean(chat?.special_updated) && chat?.id !== this.selectedChat;
    },

    // mirrors the backend's seen verdict into the local custom-chat list.
    // the backend stays the source of truth (chat/load and /api/chat/seen
    // record the seen marker); this just stops the sidebar from showing a
    // stale 'updated' flag until the next full /api/chats/custom reload.
    syncSpecialSeen(chatId) {
        const entry = (this.customChats ?? []).find(c => c.id === chatId);
        if (entry?.special_updated) { entry.special_updated = false; }
    },

    updatedSpecialChats() {
        return (this.customChats ?? []).filter(c => this.isSpecialUpdated(c));
    },

    serviceUpdatedLabel(chat) {
        if (!chat || !chat.updated) { return ''; }
        return formatMessageTimestamp({ messages: [{ _metadata: { timestamp: Date.parse(chat.updated + 'Z') / 1000 } }] });
    },

    async loadCustomChats() {
        try {
            const result = await simpleApiFetch(
                `/api/chats/custom?tz_offset=${this.tzOffset()}`
            );
            this.customChats = result ?? [];
        } catch (err) {
            this.customChats = [];
        }
    },

    // one page for a day group; true = progress, false = nothing more can load
    async loadDayChats(group) {
        if (!group || group.loading || !group.hasMore) { return false; }

        group.loading = true;
        const gen = this.dayFetchGen;
        const before = group.chats.length;
        // a swapped-in first page refetches at least the size the group had
        // before a reload reset it, keeping the visible list stable
        const swapped = group.swapNext;
        const limit = swapped ? Math.max(this.chatLimit, group.reloadSize || 0) : this.chatLimit;

        let result = null;
        try {
            result = await simpleApiFetch(
                `/api/chats/day?day=${group.key}&offset=${group.offset}` +
                `&limit=${limit}&tz_offset=${this.tzOffset()}${this.catParam()}${this.tagParam()}`
            );
        } catch (err) {
            result = null;
        } finally {
            group.loading = false;
        }

        // stale or failed: treat as exhausted so loop callers can't spin
        if (gen !== this.dayFetchGen || !this.dayGroups.includes(group)) { return false; }

        if (!result) { group.hasMore = false; return false; }

        if (swapped) {
            group.swapNext = false;
            group.reloadSize = 0;
            group.chats = result.messages;
        } else {
            group.chats.push(...result.messages);
        }
        group.offset += result.messages.length;
        group.hasMore = result.has_more;
        group.loaded = true;

        return swapped || group.chats.length > before;
    },

    setSearchInContent(on) {
        this.searchInContent = Boolean(on);
        localStorage.setItem('sidebarSearchInContent', this.searchInContent);

        // re-run the active search so the mode switch applies immediately
        clearTimeout(this.searchDebounce);
        if (this.searching) {
            this.searchResults = [];
            this.searchLoading = true;
            this._runChatSearch(this.searchQuery.trim());
        }
    },

    setSearchQuery(q) {
        this.clearChatSelection();
        this.searchQuery = q;
        clearTimeout(this.searchDebounce);

        if (!q.trim()) {
            // visibleChats was frozen during the search: just switch back
            this.searchResults = [];
            this.searchLoading = false;
            return;
        }

        this.searchResults = [];
        this.searchLoading = true;

        // debounce so we don't hit the backend on every keystroke
        this.searchDebounce = setTimeout(() => this._runChatSearch(q.trim()), 200);
    },

    async _runChatSearch(q) {
        this.searchLoading = true;
        const results = await this.searchGlobal(q, this.searchInContent, this.selectedCategory, this.selectedTags);

        // stale: query changed or was cleared while the request was in flight
        if (this.searchQuery.trim() !== q) { return; }

        this.searchResults = results;
        this.searchLoading = false;
    },

    async reloadChats(refreshTags = false) {
        if (refreshTags) { await this.loadTags(); }
        await this.reloadDayGroups();

        // keep search results fresh too, so renames/deletes don't stale the search list
        if (this.searching) { await this._runChatSearch(this.searchQuery.trim()); }
    },

    async ensureChatVisible(chatId) {
        const found = await this._revealChatGroup(chatId);
        if (found) {
            await this.scrollEntryIntoView(chatId);
        }
        return found;
    },

    async _revealChatGroup(chatId) {
        if ((this.customChats ?? []).some(c => c.id === chatId)) { return true; }

        for (const group of this.dayGroups) {
            if (group.chats.some(c => c.id === chatId)) {
                this.collapsedDays[group.key] = false;
                this.setTimeTab(this.groupTab(group.key));
                return true;
            }

            while (group.hasMore) {
                // a concurrent per-group loader fetch is in flight: wait
                // for it instead of treating 'false' as 'no progress'
                while (group.loading) {
                    await new Promise(resolve => setTimeout(resolve, 50));
                }

                const progressed = await this.loadDayChats(group);
                if (group.chats.some(c => c.id === chatId)) {
                    this.collapsedDays[group.key] = false;
                    this.setTimeTab(this.groupTab(group.key));
                    return true;
                }
                if (!progressed) { break; }
            }
        }

        return false;
    },

    async scrollEntryIntoView(chatId) {
        await Alpine.nextTick();
        const el = document.getElementById(`chat-${chatId}`);
        if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    },

    async newChat(category = null, title = null, tags = []) {
        this.clearChatSelection();
        const stream = Alpine.store('stream');
        const previous = this.selectedChat;
        const generation = ++this._chatLoadGeneration;
        this.clearTurnEntryStagger();
        const body = { category: category ?? this.selectedCategory };
        if (title) { body.title = title; }
        if (tags && tags.length > 0) { body.tags = tags; }
        let targetId = '__new_chat__';

        const result = await this.runChatLoadCarousel(
            async () => {
                const created = await simpleApiPost('/api/chat/new', body);
                if (generation !== this._chatLoadGeneration) return null;
                if (created?.id) {
                    targetId = created.id;
                    this._switchingTo = created.id;
                    this.selectedChat = created.id;
                    await stream.clear();
                    if (generation !== this._chatLoadGeneration) return null;
                }
                const current = await simpleApiFetch(`/api/chat/current?limit=${this.turnPageSize}`);
                if (current?.id) {
                    targetId = current.id;
                    if (generation === this._chatLoadGeneration) this.selectedChat = targetId;
                }
                return current;
            },
            async (result) => {
                if (Array.isArray(result.streaming_chat_ids)) {
                    stream.streamingChatIds = result.streaming_chat_ids;
                }
                this.chat = result;
                this.selectedChat = result.id;
                this.selectedCategory = result.category;
                this.currentTokenUsage = result.token_usage;
                this.applyTurnPage(result, false);
                await Alpine.nextTick();
            },
            previous,
            () => targetId,
            generation
        );

        if (!result) {
            if (generation === this._chatLoadGeneration) {
                this._switchingTo = null;
                this.chatSwitchLoading = false;
            }
            return;
        }
        if (generation !== this._chatLoadGeneration || this.selectedChat !== result.id) return;

        await this.reloadCategories();
        this.collapsedDays[this.todayKey()] = false;
        await this.reloadChats(true);
        await this.reloadChat();
        await Alpine.nextTick();
        this.staggerTurnEntry(previous, result.id);

        if (this._switchingTo === result.id) {
            this._switchingTo = null;
        }

        await simpleSocketSend({ type: 'attach_stream', chat_id: result.id });
        document.getElementById('user-input')?.focus();
    },

    async renameChat(chat_id, newTitle) {
        await simpleApiPost(`/api/chat/rename/${chat_id}`, {title: newTitle});

        if (chat_id === this.selectedChat) { this.chat.title = newTitle; }

        window.dispatchEvent(new CustomEvent("chat-renamed", { detail: { id: chat_id, title: newTitle } }));

        await this.reloadChats();
    },

    visibleChatIds() {
        const ids = [];
        if (!this.searching) {
            for (const chat of this.updatedSpecialChats()) { ids.push(chat.id); }
        }
        for (const group of this.visibleGroups()) {
            for (const chat of group.chats ?? []) { ids.push(chat.id); }
        }
        return ids;
    },

    isChatSelected(chatId) {
        return this.multiSelect.includes(chatId);
    },

    clearChatSelection() {
        this.multiSelect = [];
        this.selectionAnchor = null;
    },

    selectOnlyChat(chatId) {
        this.multiSelect = [chatId];
        this.selectionAnchor = chatId;
    },

    shiftSelectChat(chatId) {
        const ids = this.visibleChatIds();
        if (!this.selectionAnchor || !ids.includes(this.selectionAnchor)) {
            this.selectOnlyChat(chatId);
            return;
        }
        const from = ids.indexOf(this.selectionAnchor);
        const to = ids.indexOf(chatId);
        if (to === -1) { this.selectOnlyChat(chatId); return; }
        const lo = Math.min(from, to);
        const hi = Math.max(from, to);
        this.multiSelect = ids.slice(lo, hi + 1);
    },

    toggleChatSelection(chatId) {
        if (this.multiSelect.includes(chatId)) {
            this.multiSelect = this.multiSelect.filter(id => id !== chatId);
            if (this.selectionAnchor === chatId) {
                this.selectionAnchor = this.multiSelect.length > 0
                    ? this.multiSelect[this.multiSelect.length - 1]
                    : null;
            }
        } else {
            this.multiSelect = [...this.multiSelect, chatId];
            this.selectionAnchor = chatId;
        }
    },

    menuSelectChat(chatId) {
        if (!this.multiSelect.includes(chatId)) { this.selectOnlyChat(chatId); }
    },

    menuTargets(chatId) {
        return this.multiSelect.includes(chatId) ? this.multiSelect : [chatId];
    },

    moveTargetIds() {
        const target = this.moveChatTarget;
        if (!target) { return []; }
        return this.multiSelect.includes(target.id) ? this.multiSelect : [target.id];
    },

    async moveChatsTo(chatIds, category) {
        const ids = (chatIds ?? []).filter(Boolean);
        if (ids.length === 0) { return; }

        for (const chat_id of ids) {
            await simpleApiPost(`/api/chat/set-category/${chat_id}`, { category: category });
        }

        if (ids.includes(this.selectedChat)) {
            this.selectedCategory = category;
            await this.reloadChat();
        }

        this.clearChatSelection();
        await this.reloadCategories();
        await this.reloadChats(true);
    },

    async moveChat(chat_id, category) {
        await simpleApiPost(`/api/chat/set-category/${chat_id}`, { category: category });

        if (chat_id === this.selectedChat) {
            this.selectedCategory = category;
            await this.reloadChat();
        }

        await this.reloadCategories();
        await this.reloadChats(true);
    },

    async deleteChats(chatIds) {
        const ids = (chatIds ?? []).filter(Boolean);
        if (ids.length === 0) { return; }

        const msg = ids.length === 1
            ? "Are you sure you want to delete this chat?"
            : `Are you sure you want to delete ${ids.length} chats?`;
        if (!confirm(msg)) { return; }

        for (const chat_id of ids) {
            await simpleApiPost(`/api/chat/delete/${chat_id}`);
        }

        if (ids.includes(this.selectedChat)) {
            this.selectedChat = null;
            this._switchingTo = null;
        }

        this.clearChatSelection();
        await this.reloadCategories();

        const cats = this.categories ?? [];
        if (this.selectedCategory && !cats.includes(this.selectedCategory)) {
            this.selectedCategory = cats.includes('general')
                ? 'general'
                : (cats[0] ?? 'general');
            localStorage.setItem('sidebarCategory', this.selectedCategory);
        }

        await this.reloadChats(true);
    },

    async deleteChat(chat_id) {
        await this.deleteChats([chat_id]);
    },

    // used when the viewed chat got deleted: picks the next chat from the
    // sidebar's day groups (newest first), or null when nothing is left
    pickFallbackChat() {
        for (const group of this.dayGroups ?? []) {
            for (const entry of group.chats ?? []) {
                const id = entry?.id ?? entry;
                if (id && id !== this.selectedChat) { return id; }
            }
        }

        return null;
    },

    async deleteCategory(name) {
        await simpleApiPost('/api/chats/categories/delete', { name: name });

        await this.reloadCategories();

        if (this.selectedCategory === name) {
            this.selectedCategory = 'general';
            localStorage.setItem('sidebarCategory', 'general');
        }

        await this.reloadChats(true);
        await this.reloadChat();
    },

    async reloadChat() {
        const stream = Alpine.store("stream");

        if (!this.selectedChat) {
            console.log("tried to reload the chat, but no chat is loaded!");
            return;
        }

        const result = await simpleApiFetch(`/api/chat/current?limit=${this.windowSize()}`);
        if (!result) { return }

        if (Array.isArray(result.streaming_chat_ids)) {
            stream.streamingChatIds = result.streaming_chat_ids;
        }

        if (result.id !== this.selectedChat) {
            await this.loadChat(result.id);
            return;
        }

        const prevCategory = this.selectedCategory;

        this.chat = result;
        this.selectedChat = result.id;
        if (!result.custom) this.selectedCategory = result.category;
        if (typeof result.revision === 'number') this.serverRevision = result.revision;

        this.applyTurnPage(result, true);

        if (!result.custom && result.category !== prevCategory) {
            await this.reloadCategories();
            await this.reloadChats(true);
            await this.ensureChatVisible(result.id);
        }
    },

    async queueReloadChat() {
        if (this._reloadInFlight) {
            this._reloadQueued = true;
            return;
        }

        this._reloadInFlight = true;
        try {
            await this.reloadChat();
            while (this._reloadQueued) {
                this._reloadQueued = false;
                await this.reloadChat();
            }
        } finally {
            this._reloadInFlight = false;
        }
    },

    async reloadCategories() {
        this.categories = await simpleApiFetch('/api/chats/categories');
    },

    dropdownCategories() {
        let cats = [...(this.categories ?? [])];
        if (this.selectedCategory && !cats.includes(this.selectedCategory)) {
            cats.push(this.selectedCategory);
        }

        return cats;
    },

    dropdownValue() {
        void (this.categories ?? []).length;
        return this.selectedCategory;
    },

    setChatView(view) {
        this.chatView = view || '';
        localStorage.setItem('sidebarChatView', this.chatView);
    },

    chatViewExists(view) {
        const [module, name] = (view || '').split('/');
        return Boolean(module && name
            && (window.__chatViews?.[module] ?? []).includes(name));
    },

    async selectCategory(category) {
        // no-op when the dropdown fires a change back to the current value
        if (category === this.selectedCategory) { return; }

        this.clearChatSelection();
        this.selectedCategory = category;
        localStorage.setItem('sidebarCategory', category);
        await this.reloadChats(true);
    },

    async clearInput() {
        // keep last input for placeholder message bubbles etc
        this.last_user_input = this.user_input;
        this.user_input = '';
    },


    async send(text) {
        if (!this.selectedChat) {
            try {
                await this.newChat();
            } catch (err) {
                console.error('auto-creating a chat before send failed:', err);
                Alpine.store('ui').toast('could not create a new chat - message not sent');
                return;
            }
        }

        this.pushInputHistory(text);

        await this.clearInput();

        const uploadStore = Alpine.store("upload");

        let files = null;

        if (uploadStore.files.length > 0) {
            try {
                files = await Promise.all(
                    uploadStore.files.map(async (file) => ({
                        name: file.name,
                        data: await uploadStore.readFileAsBase64(file)
                    }))
                );
            } catch (err) {
                console.error('attachment read failed:', err);
                this.user_input = text;
                Alpine.store('ui').toast('Failed to read an attached file - nothing was sent.');
                return;
            }
        }

        AudioManager.play("send_message");

        // backend confirms via user_message_added (websockets.js), which reloads the chat
        const success = await simpleSocketSend({
            type: "user_message",
            content: text,
            files: files
        });

        if (success === false) {
            this.user_input = text;
            return;
        }

        uploadStore.clear();
    },

    /* ----------------------
     * message actions
     * ----------------------- */
    async copyMessage(turnIndex) {
      const turn = this.turnAt(turnIndex);
      const msg = turn?.messages?.[turn.messages?.length - 1]; // last message in the turn
      if (!msg) return;

      // if the message had multimedia in it, extract only the text bit
      const filenames = msg._metadata?.filenames || [];
      const text = Array.isArray(msg.content)
        ? msg.content.filter((b, i) => b?.type === 'text' && b.text && !filenames[i]).map(b => b.text).join('\n\n')
        : msg.content;

      return navigator.clipboard.writeText(text)
        .then(() => {
            return true;
        })
        .catch(err => {
            return false;
        });
    },

    async _fadeOutTurnsFrom(turnIndex) {
        const rows = Array.from(document.querySelectorAll('#messages .turn[data-turn-index]'))
            .filter(el => Number(el.dataset.turnIndex) >= turnIndex);
        if (rows.length === 0) return true;
        if (rows[0].classList.contains('turn-leaving')) return false;
        if (window.animationPreferences?.isEnabled() === false || !window.matchMedia('(prefers-reduced-motion: no-preference)').matches) return true;

        const speed = window.animationPreferences?.factor() || 1;
        let lastDelay = 0;
        rows.forEach((el, i) => {
            lastDelay = Math.min(i * 30, 180);
            el.style.setProperty('--bubble-delay', `${lastDelay}ms`);
            el.classList.add('turn-leaving');
        });
        await new Promise(resolve => setTimeout(resolve, (lastDelay + 230) / speed));
        return true;
    },

    async deleteMessage(turnIndex) {
        const turn = this.turnAt(turnIndex);
        if (!turn) return;

        if (!await this._fadeOutTurnsFrom(turnIndex)) return;
        await simpleSocketSend({
            "type": "message_delete",
            "index": turn.first_message_index
        });
    },

    async regenerateMessage(turnIndex) {
        const stream = Alpine.store('stream');
        const turn = this.turnAt(turnIndex);
        if (!turn) return;

        if (stream.isStreamingChat(this.selectedChat)) {
            await Alpine.store('ui').toast('This chat is already streaming.');
            return;
        }

        let fadeStart = turnIndex;
        for (let i = turnIndex; i >= 0; i--) {
            if (this.turnHistory[i]?.role === 'user') {
                fadeStart = i;
                break;
            }
        }

        stream.userMsg = null;
        if (!await this._fadeOutTurnsFrom(fadeStart)) return;
        await Alpine.nextTick();
        await simpleSocketSend({
            "type": "message_regenerate",
            "index": turn.first_message_index
        });
    },

    async startEdit(turnIndex) {
        const turn = this.turnAt(turnIndex);
        const msg = turn?.messages?.[turn.messages?.length - 1]; // last message in the turn
        if (!msg) { return; }
        
        this.editingMessageIndex = msg.index;
        this.editContent = msg.content;
        Alpine.store('ui').scrollToTurnIndex = turnIndex;
    },

    async cancelEdit() {
        this.editingMessageIndex = null;
        this.editContent = '';
    },

    async saveEdit(index) {
        await simpleSocketSend({
            "type": "message_edit",
            "index": index,
            "content": this.editContent
        });

        this.editingMessageIndex = null;
        this.editContent = '';
    },

    /* ----------------------
     * chat export
     * ----------------------- */
    async export() {
        try {
            // backend returns {content, filename}; filename sanitization is server-side
            const result = await simpleApiFetch('/api/chat/export');

            if (!result || !result.content) {
                throw new Error('Export returned empty data');
            }

            const blob = new Blob([result.content], { type: 'text/plain' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = result.filename || 'chat-export.txt';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } catch (err) {
            console.error('Export failed:', err);
        }
    },

    /* ----------------------
     * global search
     * ----------------------- */
    async searchGlobal(query, searchInContent = true, category = null, tags = [], sort = 'updated') {
        try {
            return await simpleApiPost('/api/chats/search', {
                query: query,
                search_in_content: searchInContent,
                category: category,
                tags: tags,
                sort: sort,
                tz_offset: this.tzOffset()
            });
        } catch (err) {
            console.error('Global search failed:', err);
            return [];
        }
    },

    async loadChatFromSearch(chatId) {
        await this.loadChat(chatId);
        Alpine.store('ui').closeModal();
        if (Alpine.store('ui').isMobile) {
            Alpine.store('ui').showSidebar = false;
        }
    },

    /* ----------------------
     * chat-specific getters
     * ----------------------- */
    headerTitle() {
        const title = this.chat?.title || '';
        return title.length > 150 ? `${title.slice(0, 150).trimEnd()}…` : title;
    },

    get promptprogress() {
        // router model-load progress takes over the indicator before prompt eval
        const load = Alpine.store("stream").modelLoad;
        if (load) {
            const percent = load.percent ?? 0;

            // trim the org prefix from the router's repo:tag id
            const modelName = (load.model || "").split("/").pop();

            let label = modelName ? `Loading ${modelName}` : "Loading model";
            if (load.status === "queued") { label = `Queued: ${modelName || "model"}`; }
            if (load.status === "downloading") { label = `Downloading ${modelName || "model"}`; }

            const stage = load.stage ? ` · ${load.stage.replace(/_/g, " ")}` : "";

            return {
                mode: "model_load",
                percent,
                percent_str: `${percent}%`,
                remaining_str: `(${label}${stage})`,
                show_eta: false
            };
        }

        const progressData = Alpine.store("stream").processing;

        const cache = progressData.cache || 0;
        const processed = (progressData.processed || 0) - cache;
        const total = (progressData.total || 0) - cache;
        const percent = progressData.percent ?? 0;
        const remaining = progressData.eta_seconds || 0;

        return {
            cache,
            processed,
            total,
            percent,
            percent_str: `${percent}%`,
            elapsed: ((progressData.time_ms || 0) / 1000).toFixed(1),
            remaining,
            show_eta: processed > 0 && remaining > 0,
            // placeholder instead of hiding ETA so pill width stays stable
            remaining_str: (processed > 0 && remaining > 0) ? `(ETA: ${Math.ceil(remaining)}s)` : `(ETA: ...)`
        };
    }
};

window.addEventListener('resize', () => {
    try { Alpine.store('chat').invalidateMarkerPositions(); } catch (err) {  }
});

window.addEventListener('storage', (e) => {
    if (e.key !== 'pinnedPromptsEnabled') return;
    try {
        const chat = Alpine.store('chat');
        chat._pinnedPromptsEnabled = e.newValue !== 'false';
        if (chat._pinnedPromptsEnabled) chat.recomputePromptPin();
        else chat.clearPromptPin();
    } catch (err) {  }
});
