"""Websocket Manager"""

import asyncio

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
        self.active_stream_task = None
        self.active_chat_id = None
        self.streaming_chat_ids = []
        self.webui_ready = False
        self.stream_state = "idle"
        self.stream_states = {}
        self.streams = {}
        self.stream_order = []
        self._next_stream_id = 0
        self.stacks = {}
        self.pending_asks = {}

    def resolve_chat_id(self):
        return self.active_chat_id or self.channel.focused_chat_id.get()

    async def get_streamable_chat(self):
        chat_id = self.resolve_chat_id()
        if chat_id:
            chat = await self.channel.chats.get(chat_id)
            if chat is not None:
                return chat
        return await self.channel.chats.get_focused()

    def is_streaming_chat(self, chat_id):
        return chat_id is not None and chat_id in self.streaming_chat_ids

    def get_stream_state(self, chat_id):
        if chat_id is None:
            return self.stream_state
        return self.stream_states.get(chat_id, "idle")

    def set_active_chat(self, chat_id):
        self.active_chat_id = chat_id
        self.stream_state = self.get_stream_state(chat_id)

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

    def stream_is_running(self):
        if self.active_stream_task is not None and not self.active_stream_task.done():
            return True
        if self.streaming_chat_ids:
            return True
        return any(state != "idle" for state in self.stream_states.values())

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
        }
        self.stream_order.append(stream_id)
        stack.append(stream_id)
        return stream_id, parent, attach_step

    def end_stream(self, stream_id):
        chat_id = self.streams.get(stream_id, {}).get("chat_id")
        stack = self.stacks.get(chat_id)
        if stack and stream_id in stack:
            stack.remove(stream_id)

    def reset_streams(self, chat_id=None):
        if chat_id is None:
            self.streams = {}
            self.stream_order = []
            self._next_stream_id = 0
            self.stacks = {}
            return

        for stream_id in list(self.stream_order):
            if self.streams.get(stream_id, {}).get("chat_id") != chat_id:
                continue
            self.streams.pop(stream_id, None)
            self.stream_order.remove(stream_id)

        self.stacks.pop(chat_id, None)

    def _buffer(self, stream_id):
        return self.streams.setdefault(
            stream_id, {"steps": {}, "final": [], "parent": None, "attach_step": 0}
        )

    def record_step_snapshot(self, stream_id, step: dict):
        """track the newest snapshot of one streaming step (upsert by number)"""
        self._buffer(stream_id)["steps"][step.get("step")] = step

    def record_final_snapshot(self, stream_id, messages: list):
        """track the newest final-bubble snapshot"""
        self._buffer(stream_id)["final"] = messages

    def apply_step_delta(self, stream_id, delta: dict):
        """fold a streaming append into the stored step snapshot, so a
        mid-stream reconnect replay stays current between checkpoints"""
        step = self._buffer(stream_id)["steps"].get(delta.get("step"))
        if step is None:
            return

        for append in delta.get("append", []):
            if append.get("field") == "reasoning_content":
                step["reasoning_content"] = (step.get("reasoning_content") or "") + append["text"]
            elif append.get("field") == "tool_response":
                for tool in step.get("tool_calls", []):
                    if tool.get("id") == append.get("id"):
                        meta = tool.setdefault("_metadata", {})
                        meta["response"] = (meta.get("response") or "") + append["text"]
                        break

    def apply_final_delta(self, stream_id, delta: dict):
        final = self._buffer(stream_id)["final"]
        if not final:
            return
        last = final[-1]
        last["content"] = (last.get("content") or "") + delta["text"]

    async def push_context_update(self, connection=None):
        try:
            chat = await self.get_streamable_chat()
            chat_id = chat.get("id")
            size = utils.serialize_for_json(await chat.context.get_size())
            messages = [
                {"type": "token_usage", "content": size["total_tokens"], "source": "estimation", "chat_id": chat_id},
                {"type": "context_size", "content": size, "chat_id": chat_id},
            ]
            
            for message in messages:
                if connection is not None:
                    await connection.send_json(message)
                else:
                    await self.broadcast(message)
        except Exception as e:
            self.channel.log(self.channel.name, f"error pushing context update: {core.detail_error(e)}")

    async def set_stream_state(self, state: str, chat_id=None):
        key = chat_id or self.resolve_chat_id() or "__global__"
        previous = self.stream_states.get(key)

        if previous == state:
            return

        self.stream_states[key] = state
        if key == "__global__" or key == self.active_chat_id:
            self.stream_state = state

        if state == "idle":
            self.stream_states.pop(key, None)

        if state in ("message_sending", "idle"):
            self.reset_streams(key if key != "__global__" else None)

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

    async def send_chat_snapshot(self, websocket, chat_id):
        if chat_id is None:
            return

        state = self.get_stream_state(chat_id) if self.is_streaming_chat(chat_id) else "idle"
        await websocket.send_json({
            "type": "stream_state",
            "state": state,
            "chat_id": chat_id,
        })

        for ask in list(self.pending_asks.values()):
            if ask.get("chat_id") == chat_id:
                await websocket.send_json(ask["event"])

        if not self.is_streaming_chat(chat_id):
            return

        for stream_id in sorted(self.stream_order):
            buf = self.streams.get(stream_id)
            if not buf or buf.get("chat_id") != chat_id:
                continue

            lane = self._lane_for_buffer(stream_id, buf)
            for step_num in sorted(buf["steps"]):
                await websocket.send_json({
                    "type": "turn_step",
                    "step": buf["steps"][step_num],
                    **lane,
                })
            await websocket.send_json({
                "type": "turn_final",
                "messages": buf["final"],
                **lane,
            })

    async def send_stream_snapshot(self, websocket, chat_id=None):
        await websocket.send_json({
            "type": "stream_status",
            "streaming_chat_ids": list(self.streaming_chat_ids),
            "chat_titles": await self.resolve_chat_titles(),
        })
        await self.send_chat_snapshot(websocket, chat_id or self.resolve_chat_id())

    async def connect(self, websocket: fastapi.WebSocket):
        await websocket.accept()
        self.active_connections.append(websocket)

        active_chat_id = self.resolve_chat_id()
        self.set_active_chat(active_chat_id)

        if active_chat_id:
            await websocket.send_json({
                "type": "ready"
            })

        await self.send_stream_snapshot(websocket, active_chat_id)

        await self.push_context_update(connection=websocket)

        asyncio.create_task(self.queue_ready_signal())

        asyncio.create_task(self.queue_ready_signal())

    def disconnect(self, websocket: fastapi.WebSocket):
        if websocket in self.active_connections:
            self.active_connections.remove(websocket)

    async def queue_ready_signal(self):
        while not self.webui_ready:
            await asyncio.sleep(0.1)
        await self.broadcast({"type": "ready"})

    def send_ready_signal(self):
        self.webui_ready = True

    async def broadcast(self, message: dict):
        """broadcast a websocket event to all connected clients.

        -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
        sends run concurrently: one stalled client (backgrounded tab, full
        socket buffer) used to hold up delivery to every other client for up
        to SEND_TIMEOUT seconds per broadcast event."""
        async def _send(connection):
            try:
                if connection.client_state == starlette.websockets.WebSocketState.CONNECTED:
                    await asyncio.wait_for(
                        connection.send_json(message), timeout=self.SEND_TIMEOUT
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
            self.disconnect(conn)
            try:
                await asyncio.wait_for(conn.close(), timeout=2)
            except Exception:
                pass

    async def _stream_task(self, chat, message: str, index, files: list = None):
        chat_id = chat.get("id")
        self.channel._ws_stream_index = index

        try:
            await chat.push_stream(
                chat.send_stream(
                    message=message,
                    files=files,
                    commands_authorized=self.channel.config.get("enable_admin_settings", False)
                )
            )
        finally:
            await self.broadcast({
                "type": "stream_complete",
                "chat_id": chat_id,
                "revision": getattr(chat.messages, "revision", None),
            })
            await self.set_stream_state("idle", chat_id)
            await self.unregister_stream(chat_id)

    async def start_stream(self, channel, chat_id: str, message: str, files: list = None):
        if chat_id:
            chat = await channel.chats.get(chat_id)
        else:
            chat = None
        if chat is None:
            chat = await self.get_streamable_chat()
            chat_id = chat.get("id")

        if self.stream_is_running():
            if self.is_streaming_chat(chat_id):
                return

            await self.broadcast({
                "type": "message_blocked",
                "streaming_chat_ids": list(self.streaming_chat_ids),
                "content": message,
                "error": "a stream is running - switch to the streaming chat to send"
            })
            return

        await channel.chats.set_focus(chat_id)
        self.set_active_chat(chat_id)
        await self.register_stream(chat_id)

        await self.set_stream_state("message_sending", chat_id)

        next_index = len(await chat.messages.get())

        try:
            self.active_stream_task = asyncio.create_task(self._stream_task(chat, message, next_index, files=files))
        except asyncio.CancelledError:
            await self.set_stream_state("idle", chat_id)
            await self.unregister_stream(chat_id)
        except Exception as e:
            await self.set_stream_state("idle", chat_id)
            await self.unregister_stream(chat_id)
            channel.log(channel.name, f"Background stream error: {core.detail_error(e)}")
