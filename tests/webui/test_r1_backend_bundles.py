"""asset bundle routes, log batching across event loops and shutdown, and stalled clients.

run from the repo root:
    python -m unittest discover -s tests/webui -p "test_*.py" -v
"""
# -- AI GENERATED CODE (Claude Opus 5.6) :: 2027-01-02 harness:Claude Code

import asyncio
import json
import os
import tempfile
import types
import unittest

import fastapi
import starlette.websockets

from channels.webui import asset_bundles, ws_manager
from channels.webui import channel as channel_mod
from channels.webui.routes import bundles as bundles_routes

TIMEOUT = 2  # seconds: bound on every awaited call that could hang

CORE_FILES = {
    "css/base.css": "body { color: red; }",
    "css/chat/window.css": "#messages { color: blue; }",
    "js/utils/format.js": "const format = 1;",
    "js/component.js": "const component = 1;",
    "js/stores/chat.js": "const store = 1;",
    "js/init.js": "const init = 1;",
    **{lib: "" for lib in asset_bundles.LIB_SCRIPTS},
}


async def http_get(app, url, headers=None):
    """one GET straight through the ASGI app. returns (status, headers, body)"""
    path, _, query = url.partition("?")
    messages = []
    request_events = [{"type": "http.request", "body": b"", "more_body": False}]

    async def receive():
        if not request_events:
            await asyncio.Event().wait()  # the client stays connected
        return request_events.pop()

    async def send(message):
        messages.append(message)

    await asyncio.wait_for(app({
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET",
        "scheme": "http", "path": path, "raw_path": path.encode(), "root_path": "",
        "query_string": query.encode(), "client": ("127.0.0.1", 1), "server": ("127.0.0.1", 80),
        "headers": [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()],
    }, receive, send), TIMEOUT)

    response_headers = {key.decode(): value.decode() for key, value in messages[0]["headers"]}
    body = b"".join(message.get("body", b"") for message in messages[1:])
    return messages[0]["status"], response_headers, body.decode()


class AssetFolderCase(unittest.IsolatedAsyncioTestCase):
    """serves the bundle routes, and one module file, from a temporary assets folder"""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.assets_path = folder.name
        self.addCleanup(asset_bundles._listing_cache.pop, self.assets_path, None)
        for rel, text in CORE_FILES.items():
            self.write(rel, text)

        self.channel = types.SimpleNamespace(assets_path=self.assets_path)
        self.app = fastapi.FastAPI()
        bundles_routes.register(self.app, self.channel)

        module_file = self.write("module/widget.js", "const widget = 1;")

        @self.app.get("/ext-assets/widget.js")
        async def module_asset(request: fastapi.Request):
            return bundles_routes.module_asset_response(request, module_file)

    def write(self, rel, text):
        path = os.path.join(self.assets_path, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as file:
            file.write(text)
        return path


class VanishedAssetTests(AssetFolderCase):

    async def test_deleted_file_is_dropped_from_its_bundle(self):
        for url, deleted, gone, kept in [
            ("/assets/css/_bundle.css", "css/chat/window.css", "#messages", "body"),
            ("/assets/js/_bundle_app.js", "js/utils/format.js", "format", "component"),
        ]:
            with self.subTest(url=url):
                _status, _headers, before = await http_get(self.app, url)
                self.assertIn(gone, before)

                os.remove(os.path.join(self.assets_path, deleted))

                status, _headers, after = await http_get(self.app, url)
                self.assertEqual(status, 200)
                self.assertNotIn(gone, after)
                self.assertIn(kept, after)

    async def test_renamed_file_is_served_under_its_new_name(self):
        old_url = self.channel.asset_bundles.url("init")
        os.rename(os.path.join(self.assets_path, "js/stores/chat.js"),
                  os.path.join(self.assets_path, "js/stores/chats.js"))

        new_url = self.channel.asset_bundles.url("init")
        self.assertNotEqual(new_url, old_url)
        _status, _headers, body = await http_get(self.app, new_url)
        self.assertIn("// /assets/js/stores/chats.js\nconst store = 1;", body)

    async def test_a_required_file_that_stays_missing_still_fails(self):
        os.remove(os.path.join(self.assets_path, "js/init.js"))
        with self.assertRaises(FileNotFoundError):
            self.channel.asset_bundles.get("init")


class CssUrlRewriteTests(unittest.TestCase):

    def rewrite(self, css):
        return asset_bundles.rewrite_css_urls(css, "/assets/css/chat/window.css")

    def test_url_nested_in_a_quoted_data_uri_is_untouched(self):
        for css in [
            """a { background: url("data:image/svg+xml,%3Csvg%3E%3Cpath fill='url(%23g)'/%3E%3C/svg%3E"); }""",
            """a { background: url('data:image/svg+xml,%3Csvg%3E%3Cpath fill="url(%23g)"/%3E%3C/svg%3E'); }""",
            r"""a { background: url("data:image/svg+xml,<path fill=\"url(%23g)\"/>"); }""",
        ]:
            with self.subTest(css=css):
                self.assertEqual(self.rewrite(css), css)

    def test_refs_with_a_scheme_absolute_path_or_fragment_are_untouched(self):
        for ref in ["data:image/png;base64,AA==", "http://host/a.png", "https://host/a.png", "#gradient", "/assets/a.png"]:
            for quote in ["", "'", '"']:
                css = f"a {{ background: url({quote}{ref}{quote}); }}"
                with self.subTest(css=css):
                    self.assertEqual(self.rewrite(css), css)

    def test_relative_refs_resolve_from_the_source_file(self):
        self.assertEqual(
            self.rewrite("""a { src: url(../a.woff), url('b.png'), url( "c d.png" ); }"""),
            """a { src: url(/assets/css/a.woff), url('/assets/css/chat/b.png'), url("/assets/css/chat/c d.png"); }""")

    def test_relative_ref_after_a_data_uri_is_rewritten(self):
        data_uri = """url("data:image/svg+xml,%3Cpath fill='url(%23g)'/%3E")"""
        self.assertEqual(self.rewrite(f"a {{ background: {data_uri}, url(b.png); }}"),
                         f"a {{ background: {data_uri}, url(/assets/css/chat/b.png); }}")


class CacheHeaderTests(AssetFolderCase):

    async def test_bundle_is_immutable_only_at_its_current_version(self):
        path = asset_bundles.BUNDLE_PATHS["css"]
        for url, expected in [
            (self.channel.asset_bundles.url("css"), "public, max-age=31536000, immutable"),
            (path, "no-cache"),
            (path + "?v=", "no-cache"),
            (path + "?v=000000000000", "no-cache"),
        ]:
            with self.subTest(url=url):
                status, headers, _body = await http_get(self.app, url)
                self.assertEqual(status, 200)
                self.assertEqual(headers["cache-control"], expected)

    async def test_module_asset_is_never_publicly_cacheable(self):
        path = "/ext-assets/widget.js"
        _status, headers, _body = await http_get(self.app, path)
        self.assertEqual(headers["cache-control"], "no-cache")

        version = headers["etag"].strip('"')
        _status, headers, body = await http_get(self.app, f"{path}?v={version}")
        self.assertEqual(headers["cache-control"], "private, max-age=31536000, immutable")
        self.assertEqual(body, "const widget = 1;")

    async def test_if_none_match(self):
        for path in [asset_bundles.BUNDLE_PATHS["css"], "/ext-assets/widget.js"]:
            _status, headers, _body = await http_get(self.app, path)
            etag = headers["etag"]
            for if_none_match, expected in [
                (etag, 304), (f"W/{etag}", 304), ("*", 304), (f'"other", W/{etag}', 304),
                ('"other"', 200), ('W/"other"', 200), (etag.strip('"'), 200),
            ]:
                with self.subTest(path=path, if_none_match=if_none_match):
                    status, headers, body = await http_get(self.app, path, {"If-None-Match": if_none_match})
                    self.assertEqual(status, expected)
                    self.assertEqual(headers["etag"], etag)
                    self.assertEqual(body == "", expected == 304)


class FakeSocket:
    """a connected websocket that records what it is sent. stalled=True never finishes a send"""

    def __init__(self, stalled=False):
        self.client_state = starlette.websockets.WebSocketState.CONNECTED
        self.stalled = stalled
        self.closed = False
        self.sent = []

    async def accept(self):
        pass

    async def send_text(self, text):
        if self.stalled:
            await asyncio.Event().wait()
        self.sent.append(json.loads(text))

    async def send_json(self, message):
        await self.send_text(json.dumps(message))

    async def close(self):
        self.closed = True


def make_channel(socket):
    channel = channel_mod.Webui.__new__(channel_mod.Webui)
    channel.name = "webui"
    channel.log = lambda category, message: None
    channel.logs = []
    channel.server = None
    channel._pending_log_broadcasts = []
    channel._log_flush_handle = None
    channel._loop = None
    channel.websocket_manager = ws_manager.WebSocketManager(channel)
    channel.websocket_manager.active_connections = [socket]
    return channel


class LogLoopAndShutdownTests(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        self.socket = FakeSocket()
        self.channel = make_channel(self.socket)

    async def test_log_from_a_thread_with_its_own_loop_does_not_stop_live_logs(self):
        # an insecure config makes run() return before it starts a server
        self.channel.config = {"network_mode": "internet", "require_login": False}
        await asyncio.wait_for(self.channel.run(), TIMEOUT)

        async def log_from_thread():
            self.channel.on_log("thread", "from another loop")

        await asyncio.to_thread(asyncio.run, log_from_thread())
        self.assertIsNone(self.channel._log_flush_handle)

        self.channel.on_log("main", "still live")
        await asyncio.sleep(self.channel.LOG_BROADCAST_WINDOW * 2)

        self.assertEqual(self.socket.sent, [{"type": "log", "category": "main", "message": "still live"}])
        self.assertEqual([entry["message"] for entry in self.channel.logs], ["from another loop", "still live"])

    async def test_shutdown_sends_pending_logs_first(self):
        self.channel.on_log("core", "Shutting down..")
        await asyncio.wait_for(self.channel.on_shutdown(), TIMEOUT)

        self.assertEqual(self.socket.sent, [
            {"type": "log", "category": "core", "message": "Shutting down.."},
            {"type": "shutdown"},
        ])

    async def test_shutdown_waits_for_a_batch_that_is_already_scheduled(self):
        # the last line reaches the cap, so the batch is a task that has not run yet
        for number in range(self.channel.LOG_BROADCAST_MAX_PENDING):
            self.channel.on_log("core", f"line {number}")
        await asyncio.wait_for(self.channel.on_shutdown(), TIMEOUT)

        self.assertEqual([message["type"] for message in self.socket.sent], ["log_batch", "shutdown"])


class StalledClientTests(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        self.stalled = FakeSocket(stalled=True)
        self.healthy = FakeSocket()
        self.manager = make_channel(self.stalled).websocket_manager
        self.manager.active_connections.append(self.healthy)
        self.manager.SEND_TIMEOUT = 0.05

    def assert_only_stalled_client_dropped(self):
        self.assertEqual(self.manager.active_connections, [self.healthy])
        self.assertTrue(self.stalled.closed)
        self.assertFalse(self.healthy.closed)

    async def test_stream_snapshot_timeout_drops_the_client(self):
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(self.manager.send_stream_snapshot(self.stalled, "c1"), TIMEOUT)
        self.assert_only_stalled_client_dropped()

    async def test_stall_halfway_through_the_snapshot_drops_the_client(self):
        self.stalled.stalled = False
        send_text = self.stalled.send_text

        async def stall_after_first_message(text):
            await send_text(text)
            self.stalled.stalled = True

        self.stalled.send_text = stall_after_first_message
        with self.assertRaises(TimeoutError):
            await asyncio.wait_for(self.manager.send_stream_snapshot(self.stalled, "c1"), TIMEOUT)
        self.assertEqual([message["type"] for message in self.stalled.sent], ["stream_status"])
        self.assert_only_stalled_client_dropped()

    async def test_context_update_timeout_drops_the_client(self):
        # attach_stream sends this right after the snapshot
        await asyncio.wait_for(self.manager.push_context_update(
            "c1", connection=self.stalled, size={"total_tokens": 1}), TIMEOUT)
        self.assert_only_stalled_client_dropped()


if __name__ == "__main__":
    unittest.main()
