"""on_log websocket batching: no-client short circuit, burst -> one log_batch
frame, single line stays a backwards-compatible "log" frame, history cap kept.

run from the repo root:
    python -m unittest tests/webui/test_log_batching.py -v
"""
import asyncio
import json
import time
import unittest

import starlette.websockets

from channels.webui import channel as channel_mod
from channels.webui import ws_manager


class FakeClient:
    """stands in for a starlette WebSocket that is connected and records frames"""

    def __init__(self):
        self.client_state = starlette.websockets.WebSocketState.CONNECTED
        self.frames = []

    async def send_text(self, payload):
        self.frames.append(json.loads(payload))

    async def close(self):
        pass


def legacy_on_log(self, category, message):
    """the pre-batching on_log, kept only so the before/after numbers come from
    the same harness: one schedule_broadcast (task + frame) per line"""
    self.logs.append({"category": category, "message": message})
    if len(self.logs) > 1000:
        del self.logs[:len(self.logs) - 500]
    self.websocket_manager.schedule_broadcast({
        "type": "log",
        "category": category,
        "message": message,
    })


def make_channel(client_count):
    ch = channel_mod.Webui.__new__(channel_mod.Webui)
    ch.logs = []
    ch.server = None
    ch._pending_log_broadcasts = []
    ch._log_flush_handle = None
    ch._loop = None
    ch.websocket_manager = ws_manager.WebSocketManager(ch)
    ch.websocket_manager.active_connections = [FakeClient() for _ in range(client_count)]
    return ch


async def settle(seconds=0.3):
    """let the flush window pass, then wait for every spawned broadcast task"""
    await asyncio.sleep(seconds)
    current = asyncio.current_task()
    while True:
        pending = [t for t in asyncio.all_tasks() if t is not current]
        if not pending:
            return
        await asyncio.gather(*pending, return_exceptions=True)


def frames_of(ch):
    return [f for c in ch.websocket_manager.active_connections for f in c.frames]


class LogBatchingTests(unittest.IsolatedAsyncioTestCase):

    async def test_no_clients_spawns_no_broadcast_tasks(self):
        ch = make_channel(0)
        before = len(asyncio.all_tasks())
        for i in range(500):
            ch.on_log("cat", f"line {i}")
        spawned = len(asyncio.all_tasks()) - before

        self.assertEqual(spawned, 0)
        self.assertIsNone(ch._log_flush_handle)
        self.assertEqual(ch._pending_log_broadcasts, [])
        # history is still complete and synchronous
        self.assertEqual(len(ch.logs), 500)
        self.assertEqual(ch.logs[-1], {"category": "cat", "message": "line 499"})

    async def test_burst_collapses_into_one_log_batch_frame(self):
        ch = make_channel(1)
        started = time.perf_counter()
        before = len(asyncio.all_tasks())
        for i in range(500):
            ch.on_log("cat", f"line {i}")
        elapsed_ms = (time.perf_counter() - started) * 1000
        spawned = len(asyncio.all_tasks()) - before
        await settle()

        frames = frames_of(ch)
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0]["type"], "log_batch")
        self.assertEqual(len(frames[0]["entries"]), 500)
        self.assertEqual(frames[0]["entries"][0], {"category": "cat", "message": "line 0"})
        self.assertEqual(frames[0]["entries"][-1], {"category": "cat", "message": "line 499"})
        # the 500th line hits the pending cap and flushes at once: one task
        self.assertEqual(spawned, 1)
        print(f"\n[measure] 500 on_log, 1 client: batched tasks spawned={spawned}, "
              f"frames={len(frames)}, burst={elapsed_ms:.2f} ms (sync on_log loop)")

    async def test_small_burst_flushes_once_after_window(self):
        ch = make_channel(1)
        for i in range(30):
            ch.on_log("cat", f"line {i}")
        self.assertEqual(frames_of(ch), [])  # still inside the window
        await settle()

        frames = frames_of(ch)
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0]["type"], "log_batch")
        self.assertEqual([e["message"] for e in frames[0]["entries"]],
                         [f"line {i}" for i in range(30)])

    async def test_single_line_stays_backwards_compatible_log_frame(self):
        ch = make_channel(1)
        ch.on_log("system", "hello")
        await settle()

        self.assertEqual(frames_of(ch), [
            {"type": "log", "category": "system", "message": "hello"},
        ])

    async def test_history_cap_and_order_match_legacy(self):
        legacy = make_channel(0)
        current = make_channel(1)
        for i in range(1200):
            legacy_on_log(legacy, "cat", f"line {i}")
            current.on_log("cat", f"line {i}")
            # history must be updated synchronously, with or without a client
            self.assertEqual(len(current.logs), len(legacy.logs))
        await settle()

        self.assertEqual(current.logs, legacy.logs)
        self.assertLessEqual(len(current.logs), 1000)

    async def test_before_after_measurement(self):
        lines = 500

        before_ch = make_channel(1)
        started = time.perf_counter()
        before_tasks = len(asyncio.all_tasks())
        for i in range(lines):
            legacy_on_log(before_ch, "cat", f"line {i}")
        before_ms = (time.perf_counter() - started) * 1000
        before_spawned = len(asyncio.all_tasks()) - before_tasks
        await settle()
        before_frames = len(frames_of(before_ch))

        after_ch = make_channel(1)
        started = time.perf_counter()
        after_tasks = len(asyncio.all_tasks())
        for i in range(lines):
            after_ch.on_log("cat", f"line {i}")
        after_ms = (time.perf_counter() - started) * 1000
        after_spawned = len(asyncio.all_tasks()) - after_tasks
        await settle()
        after_frames = len(frames_of(after_ch))

        print(f"\n[measure] {lines} log lines, 1 connected client\n"
              f"  before: tasks={before_spawned} frames={before_frames} burst={before_ms:.2f} ms\n"
              f"  after:  tasks={after_spawned} frames={after_frames} burst={after_ms:.2f} ms")
        self.assertEqual(before_spawned, lines)
        self.assertEqual(before_frames, lines)
        self.assertLessEqual(after_spawned, 1)
        self.assertEqual(after_frames, 1)

    async def test_shutdown_sends_pending_batch_first(self):
        ch = make_channel(1)
        for i in range(10):
            ch.on_log("cat", f"line {i}")
        await ch.on_shutdown()
        await settle()

        self.assertIsNone(ch._log_flush_handle)
        self.assertEqual(ch._pending_log_broadcasts, [])
        frames = frames_of(ch)
        self.assertEqual([f["type"] for f in frames], ["log_batch", "shutdown"])
        self.assertEqual([e["message"] for e in frames[0]["entries"]], [f"line {i}" for i in range(10)])


if __name__ == "__main__":
    unittest.main()
