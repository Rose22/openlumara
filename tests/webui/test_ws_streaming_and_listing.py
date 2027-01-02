"""webui streaming buffers, client send paths, and chat-listing helpers.

run from the repo root:
    /home/garrett/openlumara/.venv/bin/python -m unittest discover -s tests/webui -p "test_*.py" -v

every awaited call in an async test is bounded by TIMEOUT (asyncio.wait_for),
so a regression that would hang fails in seconds instead of stalling the run.
"""

import asyncio
import datetime
import html as html_lib
import json
import unittest
from unittest import mock

import starlette.websockets

import channels.webui.chat_listing as listing
import channels.webui.utils as utils
from channels.webui.ws_manager import WebSocketManager

TIMEOUT = 2  # seconds: bound on every awaited call in the async tests


class FakeChats:
    async def get(self, chat_id):
        return None


class FakeChannel:
    name = "webui"

    def __init__(self):
        self.chats = FakeChats()
        self.logs = []

    def log(self, *args):
        self.logs.append(args)


class FakeSocket:
    """stands in for a starlette websocket.

    a message is serialized when it is sent, the way a real socket does, so
    later mutation of the caller's dict cannot change what the client got.
    block=True never finishes a send; fail=True raises on every send."""

    def __init__(self, block=False, fail=False):
        self.client_state = starlette.websockets.WebSocketState.CONNECTED
        self.sent = []
        self.block = block
        self.fail = fail
        self.closed = False

    async def accept(self):
        pass

    async def _gate(self):
        if self.fail:
            raise RuntimeError("socket gone")
        if self.block:
            await asyncio.Event().wait()

    async def send_json(self, message):
        text = json.dumps(message)
        await self._gate()
        self.sent.append(json.loads(text))

    async def send_text(self, text):
        await self._gate()
        self.sent.append(json.loads(text))

    async def close(self, code=1000, reason=None):
        self.closed = True


def make_manager():
    return WebSocketManager(FakeChannel())


async def replay(manager, socket, chat_id="c1"):
    """run the late-joiner replay for a streaming chat and return the turn messages"""
    if chat_id not in manager.streaming_chat_ids:
        manager.streaming_chat_ids.append(chat_id)
    await asyncio.wait_for(manager.send_chat_snapshot(socket, chat_id), TIMEOUT)
    return [m for m in socket.sent if m["type"] in ("turn_step", "turn_final")]


def step_of(messages, step_num):
    return next(m["step"] for m in messages if m["type"] == "turn_step" and m["step"]["step"] == step_num)


def final_of(messages):
    return next(m for m in messages if m["type"] == "turn_final")


class ReplayBufferTests(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        self.manager = make_manager()
        self.stream_id, _, _ = self.manager.begin_stream("c1")

    async def test_replay_joins_deltas_into_the_snapshots(self):
        m = self.manager
        m.record_step_snapshot(self.stream_id, {
            "step": 1, "reasoning_content": "think ", "content": "",
            "tool_calls": [{"id": "t1", "name": "run"}],
        })
        m.apply_step_delta(self.stream_id, {"step": 1, "append": [
            {"field": "reasoning_content", "text": "more"},
            {"field": "tool_response", "id": "t1", "text": "out"},
            {"field": "tool_response", "id": "t1", "text": "put"},
        ]})
        m.record_final_snapshot(self.stream_id, [{"role": "assistant", "content": "Hel"}])
        m.apply_final_delta(self.stream_id, {"text": "lo"})

        messages = await replay(m, FakeSocket())

        step = step_of(messages, 1)
        self.assertEqual(step["reasoning_content"], "think more")
        self.assertEqual(step["tool_calls"][0]["_metadata"]["response"], "output")
        self.assertEqual(final_of(messages)["messages"][0]["content"], "Hello")

    async def test_replay_is_repeatable_and_later_deltas_append_once(self):
        m = self.manager
        m.record_step_snapshot(self.stream_id, {"step": 1, "reasoning_content": "a"})
        m.apply_step_delta(self.stream_id, {"step": 1, "append": [{"field": "reasoning_content", "text": "b"}]})

        first = await replay(m, FakeSocket())
        second = await replay(m, FakeSocket())
        self.assertEqual(first, second)

        m.apply_step_delta(self.stream_id, {"step": 1, "append": [{"field": "reasoning_content", "text": "c"}]})
        third = await replay(m, FakeSocket())
        self.assertEqual(step_of(third, 1)["reasoning_content"], "abc")

    async def test_snapshot_replace_supersedes_pending_deltas(self):
        m = self.manager
        m.record_step_snapshot(self.stream_id, {"step": 1, "reasoning_content": "old"})
        m.apply_step_delta(self.stream_id, {"step": 1, "append": [{"field": "reasoning_content", "text": "-X"}]})

        # the producer's new checkpoint is authoritative: the queued delta must
        # land on the old snapshot (then be dropped), never on the new one
        m.record_step_snapshot(self.stream_id, {"step": 1, "reasoning_content": "fresh"})

        messages = await replay(m, FakeSocket())
        self.assertEqual(step_of(messages, 1)["reasoning_content"], "fresh")

    async def test_final_delta_on_retracted_final_is_ignored(self):
        m = self.manager
        m.record_final_snapshot(self.stream_id, [{"content": "x"}])
        m.record_final_snapshot(self.stream_id, [])  # retract
        m.apply_final_delta(self.stream_id, {"text": "ghost"})
        self.assertEqual(final_of(await replay(m, FakeSocket()))["messages"], [])

        m.record_final_snapshot(self.stream_id, [{"content": "x"}])
        m.apply_final_delta(self.stream_id, {"text": "y"})
        self.assertEqual(final_of(await replay(m, FakeSocket()))["messages"][0]["content"], "xy")

    async def test_deltas_for_unknown_stream_or_step_are_ignored_without_new_buffers(self):
        m = self.manager
        before = set(m.streams)
        m.apply_step_delta(999, {"step": 1, "append": [{"field": "reasoning_content", "text": "x"}]})
        m.apply_final_delta(999, {"text": "x"})
        self.assertEqual(set(m.streams), before)

        m.apply_step_delta(self.stream_id, {"step": 42, "append": [{"field": "reasoning_content", "text": "x"}]})
        m.record_step_snapshot(self.stream_id, {"step": 1, "tool_calls": [{"id": "t1"}]})
        m.apply_step_delta(self.stream_id, {"step": 1, "append": [{"field": "tool_response", "id": "nope", "text": "x"}]})
        self.assertEqual(self.manager.streams[self.stream_id]["pending"], {})
        self.assertNotIn("response", step_of(await replay(m, FakeSocket()), 1)["tool_calls"][0].get("_metadata", {}))

    async def test_non_string_text_fails_on_its_own_delta_and_leaves_buffer_usable(self):
        m = self.manager
        m.record_step_snapshot(self.stream_id, {"step": 1, "reasoning_content": "a"})
        with self.assertRaises(TypeError):
            m.apply_step_delta(self.stream_id, {"step": 1, "append": [{"field": "reasoning_content", "text": None}]})

        m.apply_step_delta(self.stream_id, {"step": 1, "append": [{"field": "reasoning_content", "text": "b"}]})
        self.assertEqual(step_of(await replay(m, FakeSocket()), 1)["reasoning_content"], "ab")

    async def test_empty_and_unicode_chunks_join_exactly(self):
        m = self.manager
        m.record_step_snapshot(self.stream_id, {"step": 1, "reasoning_content": ""})
        for text in ["", "é", "", "🙂", "\u0301"]:
            m.apply_step_delta(self.stream_id, {"step": 1, "append": [{"field": "reasoning_content", "text": text}]})
        self.assertEqual(step_of(await replay(m, FakeSocket()), 1)["reasoning_content"], "é🙂\u0301")

    async def test_nested_lane_deltas_stay_in_their_own_buffer(self):
        m = self.manager
        root = self.stream_id
        m.record_step_snapshot(root, {"step": 1, "reasoning_content": "root"})
        child, parent, attach = m.begin_stream("c1")
        self.assertEqual((parent, attach), (root, 1))

        m.record_step_snapshot(child, {"step": 1, "reasoning_content": "child"})
        m.apply_step_delta(child, {"step": 1, "append": [{"field": "reasoning_content", "text": "!"}]})
        m.apply_step_delta(root, {"step": 1, "append": []})

        messages = await replay(m, FakeSocket())
        by_stream = {(m_["stream_id"]): m_ for m_ in messages if m_["type"] == "turn_step"}
        self.assertEqual(by_stream[root]["step"]["reasoning_content"], "root")
        self.assertEqual(by_stream[child]["step"]["reasoning_content"], "child!")
        self.assertEqual(by_stream[child]["parent_id"], root)

    async def test_flush_skips_targets_that_moved_on(self):
        m = self.manager
        m.record_step_snapshot(self.stream_id, {"step": 1, "reasoning_content": "a"})
        m.apply_step_delta(self.stream_id, {"step": 1, "append": [{"field": "reasoning_content", "text": "b"}]})
        m.streams[self.stream_id]["steps"].clear()  # the target vanished before the flush
        m.streams[self.stream_id]["final"] = []
        m.apply_final_delta(self.stream_id, {"text": "never"})  # ignored: no final yet

        messages = await replay(m, FakeSocket())
        self.assertEqual([x["type"] for x in messages], ["turn_final"])


class SlowAndDeadClientTests(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        self.manager = make_manager()
        self.manager.SEND_TIMEOUT = 0.05

    async def test_connect_gives_up_on_a_client_that_never_reads(self):
        stalled = FakeSocket(block=True)
        started = asyncio.get_running_loop().time()
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(self.manager.connect(stalled), TIMEOUT)
        # the manager's own SEND_TIMEOUT must end it, not the TIMEOUT guard above
        self.assertLess(asyncio.get_running_loop().time() - started, TIMEOUT / 2)
        self.assertNotIn(stalled, self.manager.active_connections)
        self.assertTrue(self.manager._no_clients.is_set())
        self.assertTrue(stalled.closed)

    async def test_replay_to_a_stalled_client_gives_up(self):
        sid, _, _ = self.manager.begin_stream("c1")
        self.manager.record_step_snapshot(sid, {"step": 1, "content": "x"})
        self.manager.streaming_chat_ids.append("c1")
        started = asyncio.get_running_loop().time()
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(self.manager.send_chat_snapshot(FakeSocket(block=True), "c1"), TIMEOUT)
        self.assertLess(asyncio.get_running_loop().time() - started, TIMEOUT / 2)

    async def test_send_to_a_stalled_client_returns_without_raising(self):
        await asyncio.wait_for(self.manager.send_to(FakeSocket(block=True), {"type": "error"}), TIMEOUT)

    async def test_broadcast_stalled_client_does_not_hold_up_the_others(self):
        stalled = FakeSocket(block=True)
        fast = FakeSocket()
        self.manager.active_connections = [stalled, fast]

        await asyncio.wait_for(self.manager.broadcast({"type": "ping"}), TIMEOUT)

        self.assertEqual(fast.sent, [{"type": "ping"}])
        self.assertNotIn(stalled, self.manager.active_connections)
        self.assertTrue(stalled.closed)

    async def test_broadcast_drops_a_dead_client_and_keeps_the_rest(self):
        dead = FakeSocket(fail=True)
        alive = FakeSocket()
        self.manager.active_connections = [dead, alive]

        await asyncio.wait_for(self.manager.broadcast({"type": "ping"}), TIMEOUT)

        self.assertEqual(alive.sent, [{"type": "ping"}])
        self.assertEqual(self.manager.active_connections, [alive])

    async def test_broadcast_payload_is_fixed_when_the_await_starts(self):
        # the invariant the delta path relies on: broadcast encodes the message
        # before its first suspension, so a caller that mutates the event dict
        # after `await broadcast(...)` starts cannot change what clients get
        fast = FakeSocket()
        self.manager.active_connections = [fast]
        message = {"type": "turn_step_delta", "delta": {"append": ["a"]}}

        task = asyncio.ensure_future(self.manager.broadcast(message))
        await asyncio.sleep(0)
        message["delta"]["append"].append("b")
        await asyncio.wait_for(task, TIMEOUT)

        self.assertEqual(fast.sent, [{"type": "turn_step_delta", "delta": {"append": ["a"]}}])

    async def test_serialize_for_json_copies_nested_containers(self):
        # channel.on_stream copies step events with this; the replay buffer
        # writes into that copy, so it must not share nested containers
        step = {"step": 1, "tool_calls": [{"id": "t1"}]}
        copied = utils.serialize_for_json(step)
        copied["tool_calls"][0]["_metadata"] = {"response": "x"}
        self.assertNotIn("_metadata", step["tool_calls"][0])


class ChatListingTests(unittest.TestCase):

    def test_highlight_matches_raw_text_not_html_entities(self):
        self.assertEqual(listing.highlight_query("R&D report", "amp"), "R&amp;D report")
        out = listing.highlight_query("R&D report", "R&D")
        self.assertIn('<strong class="search-highlight">R&amp;D</strong>', out)
        self.assertNotIn("&<strong", out)
        # an entity name in the query does not match the entity the text escapes to
        self.assertEqual(listing.highlight_query('say "hi"', "quot"), 'say &quot;hi&quot;')
        self.assertEqual(listing.highlight_query("a < b", "lt"), "a &lt; b")

    def test_highlight_wraps_query_and_escapes_markup(self):
        self.assertEqual(
            listing.highlight_query("<b>x</b> & y", "x"),
            '&lt;b&gt;<strong class="search-highlight">x</strong>&lt;/b&gt; &amp; y',
        )

    def test_regex_metacharacters_match_literally(self):
        for query in ["[", "(", "\\", "$", "*", "+", "?", "a.b", "x|y", "^", "{1}"]:
            with self.subTest(query=query):
                out = listing.highlight_query(query + " z", query)
                wrapped = f'<strong class="search-highlight">{html_lib.escape(query, quote=True)}</strong>'
                self.assertIn(wrapped, out)

    def test_empty_and_whitespace_queries_match_nothing(self):
        for query in [None, "", "   ", "\t"]:
            with self.subTest(query=query):
                self.assertIsNone(listing.compile_highlight_regex(query))
        self.assertEqual(listing.highlight_query("a<b", "  "), "a&lt;b")
        self.assertIsNone(listing.highlight_query(None, "x"))

    def test_compiled_regex_gives_the_same_output_as_compiling_per_call(self):
        regex = listing.compile_highlight_regex("Vita mins")
        for text in ["vitamins & Vita", "nothing", "MINS!"]:
            with self.subTest(text=text):
                self.assertEqual(
                    listing.highlight_query(text, "Vita mins", regex),
                    listing.highlight_query(text, "Vita mins"),
                )

    def test_week_starts_on_a_sunday_and_a_monday(self):
        with mock.patch.object(listing, "local_today", return_value=datetime.date(2027, 1, 3)):
            self.assertEqual(listing.week_starts(0), ("2026-12-28", "2026-12-21"))
        with mock.patch.object(listing, "local_today", return_value=datetime.date(2027, 1, 4)):
            self.assertEqual(listing.week_starts(0), ("2027-01-04", "2026-12-28"))

    def test_group_key_tiers(self):
        this_monday, last_monday = "2026-12-28", "2026-12-21"
        cases = {
            "2026-12-28": "2026-12-28",          # monday of this week
            "2026-12-30": "2026-12-30",
            "2026-12-27": "last-week-2026-12-21",  # sunday of last week
            "2026-12-21": "last-week-2026-12-21",
            "2026-12-20": "2026-12",             # older: month bucket
            "": "",                              # undated
        }
        for day, expected in cases.items():
            with self.subTest(day=day):
                self.assertEqual(listing.group_key_for_day(day, this_monday, last_monday), expected)

    def test_local_day_applies_the_timezone_at_the_day_boundary(self):
        # 00:30 UTC is still the previous local day at UTC-1 (offset 60 = west of UTC)
        self.assertEqual(listing.local_day("2026-12-28T00:30:00", 60), "2026-12-27")
        self.assertEqual(listing.local_day("2026-12-28T00:30:00", 0), "2026-12-28")
        # an aware timestamp is normalized to UTC before the offset applies
        self.assertEqual(listing.local_day("2026-12-28T02:30:00+02:00", 0), "2026-12-28")
        self.assertEqual(listing.local_day("not a date", 0), "")
        self.assertEqual(listing.local_day(None, 0), "")

    def test_local_day_boundary_drives_the_sidebar_group(self):
        this_monday, last_monday = "2026-12-28", "2026-12-21"
        day = listing.local_day("2026-12-28T00:30:00", 60)
        self.assertEqual(listing.group_key_for_day(day, this_monday, last_monday), "last-week-2026-12-21")


if __name__ == "__main__":
    unittest.main()
