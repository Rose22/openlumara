"""Websocket Manager"""

import asyncio
import json

import fastapi
import starlette.websockets

import core

import channels.webui.utils as utils

class WebSocketManager:
    # prevent the stream from stalling forever
    SEND_TIMEOUT = 10

    def __init__(self, channel):
        self.channel = channel
        self.active_connections = []
        self.stream_tasks = {}
        self.stream_indexes = {}
        self.streaming_chat_ids = []
        self.stream_states = {}
        self.streams = {}
        self._next_stream_id = 0
        self.stacks = {}
        self.pending_asks = {}
        # mirror of the core's waiting line, keyed by chat: {chat_id: "Queued: 2 requests pending"}
        self.request_queue = {}
        self._bg_tasks = set()
        self._no_clients = asyncio.Event()
        self._no_clients.set()

    def is_streaming_chat(self, chat_id):
        return chat_id is not None and chat_id in self.streaming_chat_ids

    def get_stream_state(self, chat_id):
        if chat_id is None:
            return "idle"
        return self.stream_states.get(chat_id, "idle")

    async def resolve_chat_titles(self):
        titles = {}
        for chat_id in list(self.streaming_chat_ids):
            chat = await self.channel.chats.get(chat_id)
            if chat is not None:
                titles[chat_id] = chat.get("title")
        return titles

    async def broadcast_stream_status(self):
        await self.broadcast({
            "type": "stream_status",
            "streaming_chat_ids": list(self.streaming_chat_ids),
            "chat_titles": await self.resolve_chat_titles(),
            "chat_states": dict(self.stream_states),
        })

    async def register_stream(self, chat_id):
        if chat_id is None:
            return False
        if chat_id in self.streaming_chat_ids:
            return False

        self.streaming_chat_ids.append(chat_id)
        await self.broadcast_stream_status()
        return True

    async def unregister_stream(self, chat_id):
        if chat_id in self.streaming_chat_ids:
            self.streaming_chat_ids.remove(chat_id)
            await self.broadcast_stream_status()

    def begin_stream(self, chat_id=None):
        self._next_stream_id += 1
        stream_id = self._next_stream_id
        stack = self.stacks.setdefault(chat_id, [])
        parent = stack[-1] if stack else None

        attach_step = 0
        if parent is not None:
            parent_steps = self.streams.get(parent, {}).get("steps", {})
            if parent_steps:
                attach_step = max(parent_steps.keys())

        self.streams[stream_id] = {
            "steps": {},
            "final": [],
            "parent": parent,
            "attach_step": attach_step,
            "chat_id": chat_id,
            "pending": {},
        }
        stack.append(stream_id)
        return stream_id, parent, attach_step

    # -- AI GENERATED CODE (Qwen4-35B-A3B) :: 2027-01-01 harness:openlumara
    def end_stream(self, stream_id):
        chat_id = self.streams.get(stream_id, {}).get("chat_id")
        stack = self.stacks.get(chat_id)
        if stack and stream_id in stack:
            stack.remove(stream_id)
            # -- AI GENERATED CODE (Qwen4-35B-A3B) :: 2027-01-01 harness:openlumara
            # don't leave empty per-chat stacks hanging around forever
            if not stack:
                self.stacks.pop(chat_id, None)
        # release the replay buffer right away instead of holding it in
        # memory until the next reset_streams
        self.streams.pop(stream_id, None)

    def reset_streams(self, chat_id):
        for stream_id, buf in list(self.streams.items()):
            if buf.get("chat_id") == chat_id:
                self.streams.pop(stream_id, None)

        self.stacks.pop(chat_id, None)

    def _buffer(self, stream_id):
        return self.streams.setdefault(
            stream_id, {"steps": {}, "final": [], "parent": None, "attach_step": 0, "pending": {}}
        )

    def record_step_snapshot(self, stream_id, step: dict):
        """track the newest snapshot of one streaming step (upsert by number)"""
        buf = self._buffer(stream_id)
        self._flush(buf)
        buf["steps"][step.get("step")] = step

    def record_final_snapshot(self, stream_id, messages: list):
        """track the newest final-bubble snapshot"""
        buf = self._buffer(stream_id)
        self._flush(buf)
        buf["final"] = messages

    def _queue_text(self, buf, key, text):
        """queue one streamed text append for the stored snapshot it targets.

        appends are joined by _flush rather than written into the stored
        string on every token: rewriting the string copies all of it each
        time, which made a long reply quadratic to stream"""
        if not isinstance(text, str):
            # fail on the delta that carried it, as a direct str + would
            raise TypeError(f"streamed text must be a str, got {type(text).__name__}")
        buf["pending"].setdefault(key, []).append(text)

    def _flush(self, buf):
        """join the queued appends into the stored snapshots. runs before a
        snapshot is replaced and before a replay reads the snapshots. every
        queued key was checked against its snapshot when it was queued, and
        snapshots are only replaced after a flush, so a missing target means
        the snapshot moved on without it: skip it rather than fail the stream"""
        pending = buf["pending"]
        for key, chunks in pending.items():
            text = "".join(chunks)
            if key[0] == "final":
                if not buf["final"]:
                    continue
                last = buf["final"][-1]
                last["content"] = (last.get("content") or "") + text
                continue

            step = buf["steps"].get(key[1])
            if step is None:
                continue
            if key[0] == "reasoning":
                step["reasoning_content"] = (step.get("reasoning_content") or "") + text
            else:  # ("tool", step number, tool id)
                tool = next((t for t in step.get("tool_calls", []) if t.get("id") == key[2]), None)
                if tool is None:
                    continue
                meta = tool.setdefault("_metadata", {})
                meta["response"] = (meta.get("response") or "") + text
        pending.clear()

    def apply_step_delta(self, stream_id, delta: dict):
        """fold a streaming append into the stored step snapshot, so a
        mid-stream reconnect replay stays current between checkpoints.
        only reads the delta's strings: it never keeps the delta's dicts or
        lists, so the caller may reuse them once this returns. unknown
        streams/steps are ignored without creating a buffer"""
        buf = self.streams.get(stream_id)
        if buf is None:
            return
        step_num = delta.get("step")
        step = buf["steps"].get(step_num)
        if step is None:
            return

        for append in delta.get("append", []):
            if append.get("field") == "reasoning_content":
                self._queue_text(buf, ("reasoning", step_num), append["text"])
            elif append.get("field") == "tool_response":
                tool_id = append.get("id")
                if any(tool.get("id") == tool_id for tool in step.get("tool_calls", [])):
                    self._queue_text(buf, ("tool", step_num, tool_id), append["text"])

    def apply_final_delta(self, stream_id, delta: dict):
        buf = self.streams.get(stream_id)
        if buf is None or not buf["final"]:
            return
        self._queue_text(buf, ("final",), delta["text"])

    async def push_context_update(self, chat_id, connection=None, size=None):
        if chat_id is None:
            return

        try:
            if size is None:
                chat = await self.channel.chats.get(chat_id)
                if chat is None:
                    return

                size = await chat.context.get_size()

            size = utils.serialize_for_json(size)
            messages = [
                {"type": "token_usage", "content": size["total_tokens"], "source": "estimation", "chat_id": chat_id},
                {"type": "context_size", "content": size, "chat_id": chat_id},
            ]

            for message in messages:
                if connection is not None:
                    await self._send_json(connection, message)
                else:
                    await self.broadcast(message)
        except Exception as e:
            self.channel.log(self.channel.name, f"error pushing context update: {core.detail_error(e)}")

    def set_request_queue(self, chat_ids):
        """store the core's waiting line and push it to all clients as labeled text.
        called by the channel's on_request_queue hook, which the core api calls
        whenever a request enters or leaves the concurrency gate queue.
        chat_ids is the ordered list of waiting chats (None = a request with no
        chat, kept so positions stay honest); labels come from the shared
        core.api.request_queue_label so all channels word it identically"""
        queued = {}
        chat_ids = list(chat_ids or [])
        for index, chat_id in enumerate(chat_ids):
            if not chat_id or chat_id in queued:
                # first occurrence wins: the label tracks the chat's earliest
                # queued request. same-chat entries behind it would only
                # inflate the number, and requests that already got a slot
                # re-enter the waiting list at the end, never shifting this
                continue
            queued[chat_id] = core.api.request_queue_label(index)
        self.request_queue = queued
        self.schedule_broadcast({"type": "request_queue", "queued": self.request_queue})

    async def set_stream_state(self, state: str, chat_id):
        if chat_id is None:
            return

        previous = self.stream_states.get(chat_id)

        if previous == state:
            return

        self.stream_states[chat_id] = state

        if state == "idle":
            self.stream_states.pop(chat_id, None)

        if state in ("message_sending", "idle"):
            self.reset_streams(chat_id)

        await self.broadcast({
            "type": "stream_state",
            "state": state,
            "chat_id": chat_id,
        })

    def _lane_for_buffer(self, stream_id, buf):
        lane = {"stream_id": stream_id}
        if buf.get("chat_id") is not None:
            lane["chat_id"] = buf.get("chat_id")
        if buf.get("parent") is not None:
            lane["parent_id"] = buf["parent"]
            lane["attach_step"] = buf.get("attach_step", 0)
        return lane

    async def _send_json(self, websocket, message: dict):
        """send one message to one client, giving up after SEND_TIMEOUT. replay
        and connect() await their sends, so without a bound a client that stops
        reading would hold them open forever. a client that times out is dropped,
        so it reconnects instead of staying half-synced"""
        try:
            await asyncio.wait_for(websocket.send_json(message), timeout=self.SEND_TIMEOUT)
        except TimeoutError:
            await self._drop(websocket)
            raise

    # -- AI GENERATED CODE (Claude Opus 5.6) :: 2027-01-02 harness:Claude Code
    async def _drop(self, websocket):
        """disconnect a client and close its socket, even if the socket is stalled"""
        self.disconnect(websocket)
        try:
            await asyncio.wait_for(websocket.close(), timeout=2)
        except Exception:
            pass

    async def send_chat_snapshot(self, websocket, chat_id):
        if chat_id is None:
            return

        state = self.get_stream_state(chat_id) if self.is_streaming_chat(chat_id) else "idle"
        await self._send_json(websocket, {
            "type": "stream_state",
            "state": state,
            "chat_id": chat_id,
        })

        for ask in list(self.pending_asks.values()):
            # chat-less prompts are answerable by any tab
            if ask.get("chat_id") is None or ask.get("chat_id") == chat_id:
                await self._send_json(websocket, ask["event"])

        if not self.is_streaming_chat(chat_id):
            return

        for stream_id, buf in list(self.streams.items()):
            if not buf or buf.get("chat_id") != chat_id:
                continue

            lane = self._lane_for_buffer(stream_id, buf)
            for step_num in sorted(buf["steps"]):
                # flush right before each send: the send serializes the
                # snapshot synchronously, so it carries every delta so far
                self._flush(buf)
                await self._send_json(websocket, {
                    "type": "turn_step",
                    "step": buf["steps"][step_num],
                    **lane,
                })
            self._flush(buf)
            await self._send_json(websocket, {
                "type": "turn_final",
                "messages": buf["final"],
                **lane,
            })

    async def send_stream_snapshot(self, websocket, chat_id=None):
        await self._send_json(websocket, {
            "type": "stream_status",
            "streaming_chat_ids": list(self.streaming_chat_ids),
            "chat_titles": await self.resolve_chat_titles(),
            "chat_states": dict(self.stream_states),
        })
        await self._send_json(websocket, {"type": "request_queue", "queued": self.request_queue})
        await self.send_chat_snapshot(websocket, chat_id)

    async def connect(self, websocket: fastapi.WebSocket):
        await websocket.accept()
        self.active_connections.append(websocket)
        self._no_clients.clear()
        try:
            await self._send_json(websocket, {"type": "ready"})
            await self.send_stream_snapshot(websocket)
        except BaseException:
            await self._drop(websocket)
            raise

    def disconnect(self, websocket: fastapi.WebSocket):
        if websocket in self.active_connections:
            self.active_connections.remove(websocket)
        if not self.active_connections:
            self._no_clients.set()

    async def send_to(self, websocket, message: dict):
        try:
            if websocket.client_state == starlette.websockets.WebSocketState.CONNECTED:
                await self._send_json(websocket, message)
        except Exception:
            pass

    # -- AI GENERATED CODE (Qwen4-35B-A3B) :: 2027-01-01 harness:openlumara
    def schedule_broadcast(self, message):
        """fire-and-forget broadcast for sync callers. the task is kept in
        _bg_tasks so the event loop holds a strong reference until it
        finishes, then it is discarded - no untracked task leaks"""
        if not self.active_connections:
            return

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task = loop.create_task(self.broadcast(message))
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    # -- AI GENERATED CODE (Claude Opus 5.6) :: 2027-01-02 harness:Claude Code
    async def drain_broadcasts(self):
        """wait until every scheduled broadcast has been sent"""
        await asyncio.gather(*self._bg_tasks, return_exceptions=True)

    async def broadcast(self, message: dict):
        """broadcast a websocket event to all connected clients.

        -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
        sends run concurrently: one stalled client (backgrounded tab, full
        socket buffer) used to hold up delivery to every other client for up
        to SEND_TIMEOUT seconds per broadcast event.

        -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: 2027-01-08 harness:openlumara
        the payload is json-encoded once per event instead of once per
        client: on the token stream that was a full dumps pass per client
        per token. the dumps stays inside the broadcast so a non-serializable
        field degrades to a sanitized copy instead of killing the stream."""
        if not self.active_connections:
            return

        try:
            payload = json.dumps(message)
        except TypeError:
            payload = json.dumps(utils.serialize_for_json(message))

        async def _send(connection):
            try:
                if connection.client_state == starlette.websockets.WebSocketState.CONNECTED:
                    await asyncio.wait_for(
                        connection.send_text(payload), timeout=self.SEND_TIMEOUT
                    )
            except Exception:
                return connection
            return None

        results = await asyncio.gather(
            *(_send(connection) for connection in list(self.active_connections))
        )

        for conn in results:
            if conn is None:
                continue
            await self._drop(conn)

    async def stop_stream(self, chat_id):
        task = self.stream_tasks.get(chat_id)
        if task is None:
            return
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        if self.stream_tasks.get(chat_id) is task:
            self.stream_tasks.pop(chat_id, None)
            self.stream_indexes.pop(chat_id, None)
            await self.set_stream_state("idle", chat_id)
            await self.unregister_stream(chat_id)

    async def _stream_task(self, chat, message: str, index, files: list = None, interrupt: bool = False):
        chat_id = chat.get("id")
        me = asyncio.current_task()

        try:
            await chat.push_stream(
                chat.send_stream(
                    message=message,
                    files=files,
                    commands_authorized=self.channel.config.get("enable_admin_settings", False),
                    interrupt=interrupt
                )
            )
        finally:
            # a stream that got superseded (interrupted, or its chat deleted)
            # is cleaned up by whoever replaced it - do not double-fire here.
            # never 'return' inside finally: it swallows in-flight exceptions
            if self.stream_tasks.get(chat_id) is me:
                self.stream_tasks.pop(chat_id, None)
                self.stream_indexes.pop(chat_id, None)

                try:
                    await self.broadcast({
                        "type": "stream_complete",
                        "chat_id": chat_id,
                        "revision": getattr(chat.messages, "revision", None),
                    })
                finally:
                    try:
                        await self.set_stream_state("idle", chat_id)
                    finally:
                        await self.unregister_stream(chat_id)

    async def start_stream(self, channel, websocket, chat_id: str, message: str, files: list = None, interrupt: bool = False):
        chat = await channel.chats.get(chat_id) if chat_id else None
        if chat is None:
            await self.send_to(websocket, {
                "type": "error",
                "error": "the send targeted no valid chat - nothing was sent"
            })
            return

        if interrupt and (chat.sending_message or self.is_streaming_chat(chat_id) or self.stream_tasks.get(chat_id) is not None):
            drained = await chat.abort()
            old = self.stream_tasks.get(chat_id)
            if old is not None and not old.done():
                if not drained:
                    old.cancel()
                await asyncio.gather(old, return_exceptions=True)

        await channel.chats.set_focus(chat_id)
        await self.register_stream(chat_id)

        await self.set_stream_state("message_sending", chat_id)

        next_index = len(await chat.messages.get())
        self.stream_indexes[chat_id] = next_index

        try:
            self.stream_tasks[chat_id] = asyncio.create_task(self._stream_task(chat, message, next_index, files=files, interrupt=interrupt))
        except asyncio.CancelledError:
            self.stream_tasks.pop(chat_id, None)
            self.stream_indexes.pop(chat_id, None)
            await self.set_stream_state("idle", chat_id)
            await self.unregister_stream(chat_id)
        except Exception as e:
            self.stream_tasks.pop(chat_id, None)
            self.stream_indexes.pop(chat_id, None)
            await self.set_stream_state("idle", chat_id)
            await self.unregister_stream(chat_id)
            channel.log(channel.name, f"Background stream error: {core.detail_error(e)}")
