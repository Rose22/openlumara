let isWsConnected = false;
let wsReconnecting = false;
let responseSoundPlayed = false;

let serverShutdownSeen = false;
let wsClosedAt = null;
let wsEverConnected = false;
// the first "ready" of a page load follows the boot load in init.js
let systemReadySeen = false;

let wsHeartbeatTimer = null;
let wsReconnectTimer = null;
window.wsLastRx = Date.now();

// gentle capped backoff for retries; reset to the first step on every successful open
const WS_RECONNECT_DELAYS_MS = [1000, 1500, 2000, 3000, 5000];
let wsReconnectAttempt = 0;
// how long the latest retry was told to wait; that wait is not server downtime
let wsRetryDelay = 0;
// true once the current outage was torn down, so failed retries skip the teardown
let _disconnectCleanedUp = false;

let streamFinalizing = false;

const _wsReducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

// background-chat pushes refresh the sidebar list. a burst of them runs one
// reload now and one trailing reload after a short gap, instead of one
// /api/chats request per push
const BG_CHATS_RELOAD_GAP_MS = 250;
let bgChatsReloadTimer = null;   // gap timer after a run
let bgChatsReloadBusy = null;    // promise of the run in flight
let bgChatsReloadQueued = null;  // { chat, promise, resolve, reject } for the next run

function drainBackgroundChatsReload() {
    if (bgChatsReloadBusy || bgChatsReloadTimer !== null || !bgChatsReloadQueued) return;

    const run = bgChatsReloadQueued;
    bgChatsReloadQueued = null;
    bgChatsReloadBusy = run.chat.reloadChats().then(run.resolve, run.reject).finally(() => {
        bgChatsReloadBusy = null;
        bgChatsReloadTimer = setTimeout(() => {
            bgChatsReloadTimer = null;
            drainBackgroundChatsReload();
        }, BG_CHATS_RELOAD_GAP_MS);
    });
}

function scheduleBackgroundChatsReload(chat) {
    if (!bgChatsReloadQueued) {
        const queued = { chat };
        queued.promise = new Promise((resolve, reject) => {
            queued.resolve = resolve;
            queued.reject = reject;
        });
        bgChatsReloadQueued = queued;
    }
    bgChatsReloadQueued.chat = chat;
    const promise = bgChatsReloadQueued.promise;
    drainBackgroundChatsReload();
    return promise;
}

function cancelBackgroundChatsReload() {
    clearTimeout(bgChatsReloadTimer);
    bgChatsReloadTimer = null;
    if (bgChatsReloadQueued) {
        bgChatsReloadQueued.resolve();
        bgChatsReloadQueued = null;
    }
}

async function connectWebSocket() {
    wsReconnecting = false;

    if (window.socket) {
        clearInterval(wsHeartbeatTimer);
        wsHeartbeatTimer = null;
        cancelBackgroundChatsReload();
        const stale = wsSocket;
        wsSocket = null;
        window.socket = null;
        if (stale) {
            stale.onopen = null;
            stale.onmessage = null;
            stale.onclose = null;
            stale.onerror = null;
            try { stale.close(); } catch (e) {}
        }
    }

    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = window.apiToken || '';
    const tokenParam = token ? `?token=${encodeURIComponent(token)}` : '';

    const pathname = `${window.location.pathname || '/'}`;
    const pathBase = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
    const wsPath = `${pathBase === '' ? '' : pathBase}/ws`;
    const wsUrl = `${wsProtocol}//${window.location.host}${wsPath}${tokenParam}`;

    try {
        wsSocket = new WebSocket(wsUrl);

        // store a global reference of it
        window.socket = wsSocket;
        // a closed socket ends any queued background sidebar refresh, unless a newer socket took over
        const sock = wsSocket;
        sock.addEventListener?.('close', () => {
            if (window.socket === sock) cancelBackgroundChatsReload();
        });
    } catch (e) {
        await scheduleWsReconnect();
        return;
    }

    wsSocket.onopen = async () => {
        console.log('WebSocket connected');
        Alpine.store('ui').notice = null;
        isWsConnected = true;
        wsReconnecting = false;
        wsReconnectAttempt = 0;
        _disconnectCleanedUp = false;

        // the server came back after having gone away, or this device slept through its retry: reload the page.
        // wsClosedAt restarts on every failed retry, so only time past the scheduled retry counts
        const downFor = wsClosedAt ? Date.now() - wsClosedAt - wsRetryDelay : 0;
        wsClosedAt = null;
        wsRetryDelay = 0;
        const wasReconnect = wsEverConnected;
        if (wasReconnect && (serverShutdownSeen || Alpine.store('system').restarting || downFor > 1500)) {
            window.location.reload();
            return;
        }
        wsEverConnected = true;

        // start the app-level heartbeat (server answers {type:"pong"}
        clearInterval(wsHeartbeatTimer);
        wsHeartbeatTimer = setInterval(() => {
            if (wsSocket && wsSocket.readyState === WebSocket.OPEN) {
                try { wsSocket.send(JSON.stringify({ type: "ping" })); } catch (e) {}
            }
        }, 25000);

        // background pushes sent around the drop are gone, so refresh the sidebar list
        if (wasReconnect) scheduleBackgroundChatsReload(Alpine.store('chat')).catch(() => {});

        await Alpine.store("chat").reloadChat();
    };

    wsSocket.onmessage = async (event) => {
        let data = null;
        window.wsLastRx = Date.now();
        try {
            data = JSON.parse(event.data);
            await handleWebSocketMessage(data);
        } catch (e) {
            console.error('Error parsing WebSocket message:', e);
        } finally {
            if (data && data.type === 'stream_complete') {
                streamFinalizing = false;
            }
        }
    };

    wsSocket.onclose = async (event) => {
        clearInterval(wsHeartbeatTimer);
        wsSocket = null;
        window.socket = null;
        isWsConnected = false;
        wsClosedAt = Date.now();

        // every failed retry closes here too: tear down once per outage, not once per attempt
        if (!_disconnectCleanedUp) {
            _disconnectCleanedUp = true;
            const silence = Math.round((Date.now() - window.wsLastRx) / 1000);
            console.log('WebSocket disconnected:', event.code, event.reason, `(silent for ${silence}s before the drop)`);

            let notice = "Not connected to the backend server! Is OpenLumara running?";
            if (event.code === 4001) {
                notice = "Login session no longer accepted (expired, or the session secret changed). Log out and back in.";
            } else if (event.code === 4003) {
                notice = "WebSocket blocked: origin mismatch. The address in the URL bar does not match the webui's host/port settings.";
            } else if (event.code === 1012 || event.code === 1011 || event.code === 1006) {
                notice = "Connection to the backend dropped. Reconnecting..";
            }
            notice += " [" + event.code + (event.reason ? ' - ' + event.reason : '') + "]";
            Alpine.store('ui').notice = notice;
            const stream = Alpine.store('stream');
            releaseLiveTurn();
            await stream.clear();
            stream.streamingChatIds = [];
            stream.chatTitles = {};
            stream.chatStates = {};
            stream.chatProgress = {};
            stream.chatToolNames = {};
            Alpine.store('chat').clearPendingUserMessage();
        }

        await scheduleWsReconnect();
    };

    wsSocket.onerror = async (error) => {
        if (!wsReconnecting) {
            console.error('WebSocket error:', error);
        }
    };
}

async function scheduleWsReconnect() {
    if (wsReconnectTimer !== null) return;

    wsReconnecting = true;
    const delay = WS_RECONNECT_DELAYS_MS[Math.min(wsReconnectAttempt, WS_RECONNECT_DELAYS_MS.length - 1)];
    wsReconnectAttempt += 1;
    wsRetryDelay = delay;
    console.log(`attempting to reconnect to websocket..`);
    wsReconnectTimer = setTimeout(function () {
        wsReconnectTimer = null;
        connectWebSocket();
    }, delay);
}

// the network came back: retry now instead of waiting out the backoff
window.addEventListener('online', () => {
    if (isWsConnected) return;
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
    wsReconnectAttempt = 0;
    connectWebSocket();
});

async function answerAsk(answer) {
    const ask = Alpine.store('stream').pendingAsk;
    if (!ask) return;

    await simpleSocketSend({ type: 'ask_answer', id: ask.id, answer });
    Alpine.store('stream').pendingAsk = null;
}

async function answerConfirm(confirmed) {
    const queue = Alpine.store('stream').confirmQueue;
    const prompt = queue[0];
    if (!prompt) return;

    await simpleSocketSend({ type: 'ask_answer', id: prompt.id, answer: confirmed ? "yes" : "no" });
    if (queue[0] && queue[0].id === prompt.id) queue.shift();
}

async function stopActiveStream() {
    const sent = await simpleSocketSend({ type: 'stop' });
    AudioManager.stopProcessingSound();
    Alpine.store('stream').state = 'idle';
    return sent;
}

async function stopStreamForChat(chatId) {
    const sent = await simpleSocketSend({ type: 'stop', chat_id: chatId });
    if (chatId === Alpine.store('chat').selectedChat) {
        AudioManager.stopProcessingSound();
        Alpine.store('stream').state = 'idle';
    }
    return sent;
}

function clearStreamProcessing(stream) {
    const proc = stream.processing;
    if (!proc) return;

    for (const _ in proc) {
        stream.processing = {};
        return;
    }
}

// upsert a step snapshot into a turn's steps array (sorted by step number).
// returns true if content grew (used to gate sounds).
const _stepOrder = (a, b) => a.step - b.step;

function applyStep(turn, step) {
    const steps = turn.steps ?? (turn.steps = []);
    const stepIdx = steps.findIndex(s => s.step === step.step);
    let grew = false;
    if (stepIdx >= 0) {
        const prev = steps[stepIdx];
        const stepReasoning = step.reasoning_content;
        const prevReasoning = prev.reasoning_content;
        const stepContent = step.content;
        const prevContent = prev.content;
        grew = (stepReasoning ? stepReasoning.length : 0) !== (prevReasoning ? prevReasoning.length : 0)
            || (stepContent ? stepContent.length : 0) !== (prevContent ? prevContent.length : 0);
        Object.assign(prev, step);
    } else {
        const lastStep = steps[steps.length - 1];
        steps.push(step);
        if (!lastStep || step.step < lastStep.step) steps.sort(_stepOrder);
        grew = true;
    }
    return grew;
}

function applyFinal(turn, messages) {
    turn.final_messages = messages || [];
    return turn.final_messages.length > 0;
}

function settleSteps(turn) {
    const steps = turn.steps;
    if (!steps) return;
    for (const s of steps) {
        s.reasoning_live = false;
        s.is_tail = false;
        if (s.status === 'thinking' && (!s.tool_calls || s.tool_calls.length === 0)) {
            s.status = 'thoughts';
        }
        if (s.label === 'Thinking..') s.label = 'Thoughts';
    }
}

// does a live lane turn have anything to render? snapshot replays can hand us
// an empty final (a retract, or a stream that started but has no buffered
// content yet); attaching such a turn to the history renders an empty bubble
// right above the typing/queued/processing indicators
function turnHasVisibleContent(stream, turn) {
    if (!turn) return false;
    const steps = turn.steps;
    const finals = turn.final_messages;
    if ((steps && steps.length > 0) || (finals && finals.length > 0)) return true;
    return stream.hasNestedChildren(turn.stream_id);
}
window.turnHasVisibleContent = turnHasVisibleContent;

// resolve which turn a lane-tagged event targets. Root events target the live
// turn (created here); nested events (parent_id set) target their own inline
// chain in stream.nestedChains, created on first sight so they never merge
// into the parent's step numbering.
function ensureRootLiveTurn(stream, chat, rootStreamId) {
    const isLive = (t) => t && t.live === true;
    if (isLive(stream.turn) && rootStreamId != null && stream.turn.stream_id != null &&
            stream.turn.stream_id !== rootStreamId) {
        settleSteps(stream.turn);
        stream.turn.live = false;
    }
    if (!isLive(stream.turn)) {
        const last = chat.turnHistory[chat.turnHistory.length - 1];
        const lastSteps = last.steps;
        if (isLive(last) && ((lastSteps && lastSteps.length > 0) ||
            stream.hasNestedChildren(last.stream_id))) {
            stream.turn = last;
        } else {
            while (chat.turnHistory.length > 0 &&
                   chat.turnHistory[chat.turnHistory.length - 1].role === 'assistant' &&
                   !isLive(chat.turnHistory[chat.turnHistory.length - 1])) {
                chat.turnHistory.pop();
            }
            stream.turn = { role: "assistant", live: true, steps: [], final_messages: [] };
            chat.turnHistory.push(stream.turn);
        }
    } else if (!chat.turnHistory.includes(stream.turn)) {
        chat.turnHistory.push(stream.turn);
    }
    // stamp the root lane id so nestedChildren(turn.stream_id, ...) can find children
    if (rootStreamId != null) stream.turn.stream_id = rootStreamId;
    return stream.turn;
}

function ensureLaneTurn(stream, chat, data) {
    const streamId = data.stream_id;
    const isNested = data.parent_id != null && streamId != null;

    if (isNested) {
        // make sure a host root turn exists so the inline chain has somewhere
        // to render even if the answer turn hasn't emitted a step yet (e.g. a
        // compaction that fired while the user message was still being processed)
        ensureRootLiveTurn(stream, chat, data.parent_id);

        let chain = stream.nestedChains[streamId];
        if (!chain) {
            chain = {
                role: "assistant", live: true, steps: [], final_messages: [],
                stream_id: streamId, parent_id: data.parent_id,
                attach_step: data.attach_step ?? 0, nested: [],
            };
            stream.nestedChains[streamId] = chain;
            stream._invalidateNestedCache();
        }

        if (data.attach_step != null && chain.attach_step !== data.attach_step) {
            chain.attach_step = data.attach_step;
            stream._invalidateNestedCache();
        }

        return { turn: chain, nested: true };
    }

    return { turn: ensureRootLiveTurn(stream, chat, streamId), nested: false };
}

function releaseLiveTurn() {
    const stream = Alpine.store('stream');
    const chat = Alpine.store('chat');
    const turn = stream.turn;

    if (turn && turn.live === true) {
        const idx = chat.turnHistory.indexOf(turn);
        if (idx >= 0) chat.turnHistory.splice(idx, 1);
    }
}

// a new user message ends the stream that owned the live turn (it was aborted
// before the new send's events started flowing). while the turn stays live,
// mergeTurnPage keeps re-attaching it behind the newest user turn and the reload
// brings a stored copy of the same chain along: the chain shows up twice
function closeInterruptedLiveTurn() {
    const stream = Alpine.store('stream');
    const turn = stream.turn;

    if (!turn || turn.live !== true) return;

    settleSteps(turn);
    turn.live = false;
    stream.turn = [];
    stream.nestedChains = {};
    stream._invalidateNestedCache();
}

function belongsToActiveChat(data) {
    return data.chat_id == null || data.chat_id === Alpine.store('chat').selectedChat;
}

function updateChatPeek(data) {
    if (data.chat_id == null || data.parent_id != null) return;
    const chat = Alpine.store('chat');

    if (data.type === 'turn_step' && data.step) {
        const existingReasoning = chat.chatReasoningPeeks[data.chat_id];
        if (existingReasoning && existingReasoning.step !== data.step.step) {
            chat.clearChatReasoningPeek(data.chat_id);
        }
        if (typeof data.step.content === 'string' && data.step.content) {
            chat.setChatPeek(data.chat_id, data.step.content);
        }
        if (typeof data.step.reasoning_content === 'string' && data.step.reasoning_content) {
            chat.setChatReasoningPeek(data.chat_id, data.step.reasoning_content, data.step.step);
        }
    } else if (data.type === 'turn_final' && Array.isArray(data.messages)) {
        for (let i = data.messages.length - 1; i >= 0; i--) {
            const msg = data.messages[i];
            if (msg && typeof msg.content === 'string' && msg.content.trim()) {
                chat.setChatPeek(data.chat_id, msg.content);
                break;
            }
        }
    } else if (data.type === 'turn_final_delta' && data.delta && data.delta.text) {
        chat.appendChatPeek(data.chat_id, data.delta.text);
    }
}

// the "calling <tool>" label on the sidebar stream cards. raw tool_call
// tokens used to drive this; step snapshots carry the same tool calls and
// arrive for background chats too, so the pills derive from the chain now.
// a step without tool calls or a real final clears it, mirroring the old
// content/reasoning token clearing.
function updateChatToolName(data) {
    if (data.chat_id == null || data.parent_id != null) return;
    const stream = Alpine.store('stream');
    const current = stream.chatToolNames[data.chat_id];

    if (data.type === 'turn_step' && data.step) {
        const tools = data.step.tool_calls;
        const first = tools && tools.length ? tools[0] : undefined;
        if (first && !first.function?.name) return; // name not resolved yet: leave the pill alone
        const name = first?.function?.name;
        if (name) {
            if (name !== current) stream.chatToolNames[data.chat_id] = name;
            return;
        }
    } else if (data.type === 'turn_final') {
        // an empty final is a retract: the chain keeps going, keep the pill
        if (!data.messages || data.messages.length === 0) return;
    } else {
        return;
    }

    if (current != null) delete stream.chatToolNames[data.chat_id];
}

async function handleWebSocketMessage(data) {
    // we store all the stream-related data in an Alpine store
    const stream = Alpine.store("stream");
    const chat = Alpine.store("chat");
    const ui = Alpine.store('ui');

    let sys = null;
    const data_type = data.type;
    const data_content = data.content;

    // if (data_type != 'token' && data_type != "turn_stream") {
    //     console.log(data);
    // }

    // process based on broadcast type
    switch (data_type) {
        case "stream_status": {
            const previousStreaming = stream.streamingChatIds ?? [];
            stream.streamingChatIds = data.streaming_chat_ids ?? [];
            Object.assign(stream.chatTitles, data.chat_titles ?? {});
            stream.chatStates = data.chat_states ?? {};
            for (const known in stream.chatTitles) {
                if (!stream.streamingChatIds.includes(known)) delete stream.chatTitles[known];
            }
            for (const id of stream.streamingChatIds) {
                if (!previousStreaming.includes(id)) chat.pulseChatActivity(id);
            }
            break;
        }

        case "stream_state":
            if (data.chat_id != null) {
                if (data.state !== 'idle') {
                    if (!belongsToActiveChat(data)) {
                        const wasStreaming = stream.isStreamingChat(data.chat_id);
                        const ids = stream.streamingChatIds ?? (stream.streamingChatIds = []);
                        if (!ids.includes(data.chat_id)) ids.push(data.chat_id);
                        if (!wasStreaming) chat.pulseChatActivity(data.chat_id);
                    }
                    stream.chatStates[data.chat_id] = data.state;
                    if (data.state !== 'processing' && stream.chatProgress[data.chat_id] != null) {
                        delete stream.chatProgress[data.chat_id];
                    }
                } else {
                    if (!belongsToActiveChat(data)) {
                        const streamingIds = stream.streamingChatIds;
                        if (streamingIds) {
                            let removeIndex = streamingIds.indexOf(data.chat_id);
                            while (removeIndex >= 0) {
                                streamingIds.splice(removeIndex, 1);
                                removeIndex = streamingIds.indexOf(data.chat_id);
                            }
                        }
                        delete stream.chatStates[data.chat_id];
                    }
                    delete stream.chatProgress[data.chat_id];
                    chat.clearChatPeek(data.chat_id);
                }
            }
            if (belongsToActiveChat(data)) {
                if (data.state !== 'idle') stream.generation++;
                stream.state = data.state;
            }
            break;

        case "request_queue":
            // full-state push of the api concurrency gate queue:
            // {chat_id: "Queued: 2 requests pending"}; backend owns the text.
            // an empty object clears everything
            stream.requestQueue = data.queued ?? {};
            if (stream.requestQueue[chat.selectedChat]) {
                await ui.scrollToBottom();
            }
            break;

        case "ask":
            if (!belongsToActiveChat(data)) break;
            stream.pendingAsk = data;
            await ui.forceScrollToBottom();
            break;

        case "confirm":
            if (!belongsToActiveChat(data)) break;
            if (!stream.confirmQueue.some(p => p.id === data.id)) stream.confirmQueue.push(data);
            await ui.forceScrollToBottom();
            break;

        case "wizard":
            if (!belongsToActiveChat(data)) break;
            stream.pendingWizard = data;
            break;

        // dismisses asks, confirms and wizards: ids are unique across all types
        case "ask_answered":
            if (stream.pendingAsk && stream.pendingAsk.id === data.id) {
                stream.pendingAsk = null;
            }
            stream.confirmQueue = stream.confirmQueue.filter(p => p.id !== data.id);
            if (stream.pendingWizard && stream.pendingWizard.id === data.id) {
                stream.pendingWizard = null;
                pfClearDraft(data.id);
            }
            break;

        case "sync_state":
            /*
             * use the token buffer from the backend
             * to load into the frontend
             *
             * fun lil comment about this... this used to take me ages to get right in the old webUI
             * i had to basically simulate a replay of the entire token stream
             * here it's just a simple assignment!
             * thanks alpine.js
             */
        
            // actually nope its not even needed anymore because we just stream an entire turn from the backend LOL
            // this is now just here for a memory, this data type doesn't actually get broadcast anymore
            break;

        // the message was accepted but is still being preprocessed (module
        // hooks, context build): echo it right away with a pending bubble
        // instead of waiting for the authoritative one
        case "user_message_pending":
            if (!belongsToActiveChat(data)) break;
            closeInterruptedLiveTurn();
            chat.setPendingUserMessage(data.message);
            await ui.forceScrollToBottom();
            break;

        case "user_message_added":
            if (!belongsToActiveChat(data)) {
                chat.clearPendingUserMessage();
                await scheduleBackgroundChatsReload(chat);
                break;
            }

            closeInterruptedLiveTurn();

            const titleBefore = chat.chat?.title;
            stream.userMsg = data.message;
            // holds the echo on screen until this reload lands the stored
            // message, which may differ from what was typed (module hooks)
            chat.supersedePendingUserMessage();
            await chat.queueReloadChat();
            chat.clearPendingUserMessage();
            if ((chat.chat?.title ?? '') !== (titleBefore ?? '')) {
                await chat.reloadChats();
            }
            await ui.forceScrollToBottom();
            break;

        case "user_message_confirmed":
            if (!belongsToActiveChat(data)) break;
            break;

        case "turn_step":
        case "turn_final": {
            updateChatPeek(data);
            updateChatToolName(data);
            if (!belongsToActiveChat(data)) break;

            const { turn, nested } = ensureLaneTurn(stream, chat, data);

            let grew = false;
            if (data_type === "turn_step") {
                grew = applyStep(turn, data.step);
                // root snapshot carrying a tool response: a tool is executing
                // (the raw 'tool' token used to drive this sound)
                const stepTools = data.step.tool_calls;
                if (data.parent_id == null && stepTools &&
                        stepTools.some(t => t._metadata && t._metadata.response != null)) {
                    AudioManager.playProcessingSound();
                }
                if (data.step.is_cmd) {
                    await chat.reloadChats();
                    await chat.reloadCategories();
                }
            } else {
                // authoritative final snapshot: replace wholesale, the
                // empty list is a retract (content slid back into the chain)
                grew = applyFinal(turn, data.messages);
                const finals = turn.final_messages;
                if (finals && finals.some(m => m.is_cmd)) {
                    await chat.reloadChats();
                    await chat.reloadCategories();
                }
            }

            if (grew) {
                clearStreamProcessing(stream);
                stream.modelLoad = null;
                AudioManager.stopProcessingSound();
                AudioManager.play("token");
                if (!responseSoundPlayed) {
                    AudioManager.play("response_start");
                    responseSoundPlayed = true;
                }
            }

            // scroll
            await ui.scrollToBottom();
            break;
        }

        // -- AI GENERATED CODE (qwen3-8-flash-next) :: 2027-01-05 harness:openlumara
        // a nested lane (compaction/subagent) finished: settle just that inline
        // chain so it collapses like any other finished agentchain. the chain
        // itself has to stay in the registry (turns render from it) until the
        // stream ends; the parent chain and root stay untouched.
        case "turn_lane_end": {
            if (!belongsToActiveChat(data)) break;

            const chain = stream.nestedChains[data.stream_id];
            if (chain) {
                settleSteps(chain);
                chain.live = false;
            }
            break;
        }

        case "turn_step_delta": {
            if (data.chat_id != null && data.parent_id == null && data.delta && Array.isArray(data.delta.append)) {
                for (const a of data.delta.append) {
                    if (a.field === "reasoning_content" && a.text) {
                        chat.appendChatReasoningPeek(data.chat_id, a.text);
                    }
                }
            }
            if (!belongsToActiveChat(data)) break;

            // deltas are used for reasoning and content,
            // but the stream frequently re-syncs by receiving the full step content so far
            // in the turn_step event
            // 
            // we use deltas here so that the network isn't constantly sending
            // huge objects that contain all step data..
            // instead the full step data only gets sent every 128 tokens
            // 
            // this is required for the stream not to bog down,
            // and it saves tremendously on network use
            const delta = data.delta;
            // route the delta to its lane; a delta always trails a turn_step
            // that already created the lane, so skip if the lane is unknown
            let laneTurn;
            if (data.parent_id != null && data.stream_id != null) {
                laneTurn = stream.nestedChains[data.stream_id];
            } else {
                laneTurn = stream.turn;
            }
            if (!delta || !laneTurn || !laneTurn.steps) break;

            const step = laneTurn.steps.find(s => s.step === delta.step);
            if (!step) break;

            const appends = delta.append;
            if (appends) {
                for (const a of appends) {
                    if (a.field === "reasoning_content") {
                        step.reasoning_content = (step.reasoning_content || "") + a.text;
                    } else if (a.field === "tool_response") {
                        const tools = step.tool_calls;
                        const tool = tools && tools.length ? tools.find(t => t.id === a.id) : null;
                        if (tool) {
                            const meta = tool._metadata || (tool._metadata = {});
                            meta.response = (meta.response || "") + a.text;
                        }
                    }
                }
            }

            clearStreamProcessing(stream);
            stream.modelLoad = null;
            AudioManager.stopProcessingSound();
            AudioManager.play("token");

            // tool response chunks re-arm the processing sound between the
            // sparse snapshots (the raw 'tool' token's old job)
            if (data.parent_id == null && delta.append && delta.append.some(a => a.field === "tool_response")) {
                AudioManager.playProcessingSound();
            }
            if (!responseSoundPlayed) {
                AudioManager.play("response_start");
                responseSoundPlayed = true;
            }

            await ui.scrollToBottom();
            break;
        }

        case "turn_final_delta": {
            updateChatPeek(data);
            if (!belongsToActiveChat(data)) break;

            const delta = data.delta;
            // resolve the delta's lane (nested chain vs root turn) before folding
            let laneTurn;
            if (data.parent_id != null && data.stream_id != null) {
                laneTurn = stream.nestedChains[data.stream_id];
            } else {
                laneTurn = stream.turn;
            }
            if (!delta || !laneTurn || !laneTurn.final_messages) break;

            const finals = laneTurn.final_messages;
            const last = finals && finals[finals.length - 1];
            if (!last) break;

            last.content = (last.content || "") + delta.text;

            clearStreamProcessing(stream);
            stream.modelLoad = null;
            AudioManager.stopProcessingSound();
            AudioManager.play("token");
            if (!responseSoundPlayed) {
                AudioManager.play("response_start");
                responseSoundPlayed = true;
            }

            await ui.scrollToBottom();
            break;
        }

        case "push":
            if (!belongsToActiveChat(data)) {
                await scheduleBackgroundChatsReload(chat);
                if (data.chat_id) chat.pulseChatActivity(data.chat_id);
                break;
            }

            // the user is already looking at this chat - tell the backend so
            // the 'new activity' marker doesn't linger for it once they leave
            if (data.chat_id) {
                try {
                    await simpleApiPost(`/api/chat/seen/${encodeURIComponent(data.chat_id)}`);
                    chat.syncSpecialSeen(data.chat_id);
                } catch (e) { /* chat gone - nothing to mark */ }
            }

            if (stream.state !== 'idle' || streamFinalizing) {
                await AudioManager.play('response_start');
                await Alpine.store('notifications').send(data.content.content);
                break;
            }

            await chat.reloadChat();

            await AudioManager.play('response_start');
            await Alpine.store('notifications').send(data.content.content);

            await ui.forceScrollToBottom();
            break;

        case "log":
            // cap the log buffer so a chatty backend can't grow it forever
            const logs = Alpine.store('system').logs;
            logs.push(data);
            if (logs.length > 1000) logs.splice(0, 500);
            break;

        // the backend batches bursts of log lines into one frame
        case "log_batch": {
            const logs = Alpine.store('system').logs;
            for (const entry of data.entries) {
                logs.push({ category: entry.category, message: entry.message });
            }
            if (logs.length > 1000) logs.splice(0, logs.length - 500);
            break;
        }

        case "ready":
            sys = Alpine.store("system")
            sys.running = true;
            sys.restarting = false;

            // a load still in flight may belong to the connection that dropped: let it settle first
            await sys._loadPromise?.catch(() => {});

            // every reconnect reloads the system data. the first ready skips the reload when the boot load
            // already succeeded, and retries it when that load failed
            if (!sys._loadedOnce || systemReadySeen) await sys.loadData();
            systemReadySeen = true;
            break;

        case "shutdown":
            sys = Alpine.store("system")
            serverShutdownSeen = true;
            if (!sys.restarting) {
                sys.message = "Server is down! Trying to reconnect..";
                sys.running = false;
            }
            break;

        // control/data tokens only: displayable content, reasoning and tool
        // traffic arrives as turn_step/final events, which now also drive the
        // chat state, the tool pills and the tool-execution sound
        case "token":
            if (!belongsToActiveChat(data)) {
                if (data.chat_id != null && data.parent_id == null &&
                        data_content && data_content.type === "prompt_progress") {
                    stream.chatProgress[data.chat_id] = data_content.content;
                }
                break;
            }

            const token = data_content;
            const token_type = token.type;
            const token_content = token.content;

            // process tokens based on their type
            switch (token_type) {
                case "error":
                    AudioManager.stopProcessingSound();
                    stream.modelLoad = null;
                    releaseLiveTurn();
                    await stream.clear();
                    if (!chat.user_input && chat.last_user_input) {
                        chat.user_input = chat.last_user_input;
                    }
                    chat.clearPendingUserMessage();
                    await chat.reloadChat();
                    break;
                case "prompt_progress":
                    // prompt eval started, so any model-load progress is done
                    stream.modelLoad = null;

                    stream.processing = token_content;

                    if (data.chat_id != null) {
                        stream.chatProgress[data.chat_id] = token_content;
                    }

                    AudioManager.playProcessingSound();
                    break;
                case "model_load_progress":
                    stream.modelLoad = token_content;

                    AudioManager.playProcessingSound();
                    break;
                case "token_usage":
                    chat.currentTokenUsage = token_content;
                    break;
            }

            // always scroll to the bottom upon a token coming in
            await ui.scrollToBottom();

            break;

        case "token_usage":
            if (!belongsToActiveChat(data)) break;
            chat.currentTokenUsage = data.content;
            break;
        case "context_size":
            if (!belongsToActiveChat(data)) break;
            chat.contextBreakdown = data.content;
            break;

        case "sync":
            if (!belongsToActiveChat(data)) break;

            await stream.clear();
            await chat.resyncWindow();
            await Alpine.nextTick();
            document.querySelectorAll('#messages .turn-leaving').forEach(el => el.classList.remove('turn-leaving'));

            if (ui.scrollToTurnIndex !== null) {
                await ui.scrollToTurn(ui.scrollToTurnIndex);
            } else {
                await ui.forceScrollToBottom();
            }

            break;

        case "refresh_page":
            // -- AI GENERATED CODE (Qwen3-Coder Next) :: (11-06-2026) harness:openlumara
            // webui settings changed on the server: reload so they apply
            window.location.reload();
            break;

        // a chat got created somewhere else: refresh the sidebar,
        // but the tab keeps viewing whatever it's viewing
        case "chat_created":
            await chat.reloadChats();
            break;

        // a chat got deleted somewhere else: only the tab that was
        // showing it switches, and it picks its own replacement
        case "chat_deleted": {
            window.dispatchEvent(new CustomEvent("chat-deleted", { detail: data }));

            // -- AI GENERATED CODE (Qwen4-35B-A3B) :: 2027-01-01 harness:openlumara
            // drop every per-chat entry keyed by the deleted id, or they
            // linger in the stores forever (nothing will ever clean them up:
            // the chat is gone and won't send another stream event)
            chat.clearChatActivity(data.id);
            if (data.id != null) {
                delete stream.entryVisible[data.id];
                delete stream.chatStates[data.id];
                delete stream.chatProgress[data.id];
                delete stream.chatToolNames[data.id];
                delete stream.chatTitles[data.id];
                // -- AI GENERATED CODE (qwen3-8-flash-next) :: 2027-01-05 harness:openlumara
                // same reason as above: without this, every chat ever listed
                // keeps an id in the stagger set forever
                chat.staggerSeenChats.delete(data.id);
            }

            if (data.streaming_chat_ids != null) {
                stream.streamingChatIds = data.streaming_chat_ids;
            }

            await chat.reloadChats();

            if (data.id !== chat.selectedChat) break;

            chat.selectedChat = null;
            chat._switchingTo = null;

            const next = chat.pickFallbackChat();
            if (next) {
                await chat.loadChat(next);
            } else {
                await chat.newChat();
            }
            break;
        }

        // targeted errors: the backend refuses a command from this socket
        case "error":
            await ui.toast(data.error || data.content || 'An error occurred');
            break;

        case "message_blocked":
            if (data.content) {
                chat.user_input = data.content;
                chat.unpushInputHistory(data.content);
            }
            await Alpine.store('ui').toast(data.error || 'A stream is running - sending is locked.');
            break;

        case "stream_complete":
            if (data.chat_id != null) chat.clearChatPeek(data.chat_id);
            if (!belongsToActiveChat(data)) {
                if (data.chat_id != null) {
                    const streamingIds = stream.streamingChatIds;
                    if (streamingIds) {
                        let removeIndex = streamingIds.indexOf(data.chat_id);
                        while (removeIndex >= 0) {
                            streamingIds.splice(removeIndex, 1);
                            removeIndex = streamingIds.indexOf(data.chat_id);
                        }
                    }
                    delete stream.chatStates[data.chat_id];
                    delete stream.chatProgress[data.chat_id];
                    delete stream.chatToolNames[data.chat_id];
                }
                await chat.reloadChats();
                break;
            }

            if (typeof data.revision === 'number') chat.serverRevision = data.revision;

            const gen = stream.generation;
            streamFinalizing = true;

            const foldEl = document.querySelector('.agent-chain.is-streaming .agent-chain-body');
            if (foldEl && !_wsReducedMotionQuery.matches) {
                const foldMsgs = document.getElementById('messages');
                foldEl.style.overflow = 'hidden';
                const foldBubble = foldEl.closest('.message.assistant');
                if (foldBubble) { foldBubble.style.minHeight = ''; }
                foldEl.style.minHeight = '';
                const fold = foldEl.animate(
                    [{ height: foldEl.offsetHeight + 'px' }, { height: '0px' }],
                    { duration: 250, easing: 'ease-in-out', fill: 'forwards' }
                );
                let foldCancelled = false;
                const cancelFoldPin = () => { foldCancelled = true; };
                foldMsgs.addEventListener('wheel', cancelFoldPin, { passive: true });
                foldMsgs.addEventListener('touchstart', cancelFoldPin, { passive: true });
                const pinBottom = () => {
                    if (foldCancelled || !ui.shouldScroll) return;
                    foldMsgs.scrollTo({ top: foldMsgs.scrollHeight - foldMsgs.clientHeight, behavior: 'instant' });
                    if (fold.playState === 'running') requestAnimationFrame(pinBottom);
                };
                requestAnimationFrame(pinBottom);
                try { await fold.finished; } catch (err) { /* cancelled or gone: fine */ }
                foldMsgs.removeEventListener('wheel', cancelFoldPin);
                foldMsgs.removeEventListener('touchstart', cancelFoldPin);
            }

            if (stream.generation !== gen) break;

            // the turn is over, so the echo has done its job one way or the
            // other (stored by now, or eaten by a module hook). this runs after
            // the fold animation so nothing shifts underneath it, and the tail
            // below is rebuilt from the authoritative stream.userMsg instead
            chat.clearPendingUserMessage();

            const hist = chat.turnHistory;
            const hasLiveTail = hist.length > 0 && hist[hist.length - 1] && hist[hist.length - 1].live === true;
            const lastTurn = hist[hist.length - 1 - (hasLiveTail ? 1 : 0)];
            // an echo still on screen counts as this message being shown: it has
            // no index to match on, so without this the tail would double it up
            const userAlreadyShown = lastTurn && lastTurn.role === 'user' &&
                (lastTurn.pending === true ||
                    (stream.userMsg && lastTurn.messages?.[0]?.index === stream.userMsg.index));

            if (!userAlreadyShown && stream.userMsg) {
                const userTurn = {"role": "user", "messages": [stream.userMsg]};
                if (hasLiveTail) hist.splice(hist.length - 1, 0, userTurn);
                else hist.push(userTurn);
            }

            settleSteps(stream.turn);

            if (hist.length > 0 && hist[hist.length - 1] && hist[hist.length - 1].live === true) {
                stream.turn.live = false;
            } else {
                chat.turnHistory.push(stream.turn);
            }

            // then clear the user message placeholder and the current turn
            await stream.clear();

            // finalize the stream
            responseSoundPlayed = false;
            AudioManager.play("completion");
            await ui.scrollToBottom('messages');

            // and finally, sync back up with the backend
            await chat.queueReloadChat();
            await chat.reloadChats();

            await ui.scrollToBottom('messages');

            break;
    }
}
