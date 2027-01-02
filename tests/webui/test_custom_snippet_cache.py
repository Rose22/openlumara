"""/api/chats/custom reuses a chat's snippet while its 'updated' stamp is unchanged.

Stdlib only: the route handler is pulled off the FastAPI app and called directly.
"""

import types
import unittest

import fastapi

import channels.webui.routes.chats as chats_routes


class _Query(dict):
    def getlist(self, key):
        return []


class _FakeMessages:
    def __init__(self, text):
        self.data = [{"messages": [{"role": "assistant", "content": text}]}]


class _FakeChat:
    def __init__(self, text):
        self.messages = _FakeMessages(text)


class _FakeChats:
    """stands in for channel.chats: counts every get() so tests can assert disk reads"""

    def __init__(self, records):
        self.records = records  # chat_id -> dict with 'id', 'updated', 'text'
        self.get_calls = 0

    def get_all(self):
        return [dict(r) for r in self.records.values()]

    async def get(self, chat_id):
        self.get_calls += 1
        record = self.records.get(chat_id)
        return _FakeChat(record["text"]) if record else None


class _FakeChannel:
    def __init__(self, records):
        self.chats = _FakeChats(records)


def _make_record(index, text=None, updated=None):
    chat_id = f"custom-chat-{index:03d}"
    return {
        "id": chat_id,
        "title": chat_id,
        "updated": updated or f"2027-01-01T00:{index // 60:02d}:{index % 60:02d}.000000",
        "text": text or f"message {index}",
    }


class CustomSnippetCacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        chats_routes._custom_snippet_cache.clear()
        self.addCleanup(chats_routes._custom_snippet_cache.clear)

    def _handler(self, records):
        self.channel = _FakeChannel(records)
        app = fastapi.FastAPI()
        chats_routes.register(app, self.channel)
        route = next(r for r in app.routes if getattr(r, "path", None) == "/api/chats/custom")
        return route.endpoint

    async def _call(self, handler):
        request = types.SimpleNamespace(query_params=_Query())
        result = await handler(request)
        return {entry["id"]: entry for entry in result["data"]}

    async def test_unchanged_chats_skip_channel_get_on_repeat_calls(self):
        records = {r["id"]: r for r in (_make_record(i) for i in range(20))}
        handler = self._handler(records)

        first = await self._call(handler)
        self.assertEqual(self.channel.chats.get_calls, 20)

        self.channel.chats.get_calls = 0
        second = await self._call(handler)

        self.assertEqual(self.channel.chats.get_calls, 0)
        self.assertEqual(
            {k: v["snippet"] for k, v in second.items()},
            {k: v["snippet"] for k, v in first.items()},
        )
        self.assertEqual(second["custom-chat-000"]["snippet"], "message 0")

    async def test_changed_updated_invalidates_only_that_chat(self):
        records = {r["id"]: r for r in (_make_record(i) for i in range(5))}
        handler = self._handler(records)
        await self._call(handler)

        records["custom-chat-002"]["text"] = "edited reply"
        records["custom-chat-002"]["updated"] = "2027-06-01T00:00:00.000001"

        self.channel.chats.get_calls = 0
        result = await self._call(handler)

        self.assertEqual(self.channel.chats.get_calls, 1)
        self.assertEqual(result["custom-chat-002"]["snippet"], "edited reply")
        self.assertEqual(result["custom-chat-001"]["snippet"], "message 1")

    async def test_missing_updated_is_never_cached(self):
        record = _make_record(7)
        record["updated"] = ""
        handler = self._handler({record["id"]: record})

        await self._call(handler)
        self.channel.chats.get_calls = 0
        await self._call(handler)

        self.assertEqual(self.channel.chats.get_calls, 1)
        self.assertNotIn(record["id"], chats_routes._custom_snippet_cache)

    async def test_cache_is_capped_at_256_entries(self):
        self.assertEqual(chats_routes.CUSTOM_SNIPPET_CACHE_MAX, 256)
        records = {r["id"]: r for r in (_make_record(i) for i in range(300))}
        handler = self._handler(records)

        await self._call(handler)

        self.assertEqual(len(chats_routes._custom_snippet_cache), 256)

    async def test_cap_is_enforced_across_repeated_calls(self):
        records = {r["id"]: r for r in (_make_record(i) for i in range(300))}
        handler = self._handler(records)

        await self._call(handler)
        await self._call(handler)
        await self._call(handler)

        self.assertLessEqual(len(chats_routes._custom_snippet_cache), 256)


if __name__ == "__main__":
    unittest.main()
