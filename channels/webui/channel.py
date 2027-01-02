"""
A full-featured, stable, cross-device webui with PWA support,
meant to be the default UI with which to interface with OpenLumara
---
OpenLumara WebUI
Copyright (C) 2026  Rose22 (https://github.com/Rose22)

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published
by the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
---
This is as much a note to myself as to any AI's that touch this:

Anything implemented in the WebUI must always be implemented in the core,
every channel must be inter-compatible,
the framework must never end up in a state where you can do something in the webui
that you can't do in other channels.

Everything across OpenLumara must always be doable across every channel,
by implementing stuff into the core rather than clientside.
"""

import core

import os
import sys
import asyncio
import urllib.parse

import secrets
import hashlib

import fastapi
import fastapi.templating
import uvicorn

import channels.webui.utils as utils
import channels.webui.ws_manager as ws_manager
import channels.webui.server as webui_server
import channels.webui.ui_extensions as ui_extensions

# --------------------
# Channel class
# --------------------
class Webui(core.channel.Channel, ui_extensions.UiExtensionsMixin):
    """A full-featured, modern webUI for OpenLumara, providing you with a privacy-friendly option that doesn't depend on any external chat providers"""
    version = 2.0

    dependencies = [
        "fastapi==0.162.0",
        "starlette==1.10.0",
        "itsdangerous==2.2.0",
        "websockets==17.3",
        "jinja2==3.1.6",
        "uvicorn==0.54.0",
        "python-multipart==0.0.32",
        "markupsafe==3.0.4"
    ]

    settings = {
        "network_mode": {
            "type": "select",
            "options": {
                "local": "Allows only the device OpenLumara is running on to access the WebUI (sets hostname to `localhost`)",
                "internet": "Allows any device to access the WebUI (sets hostname to `0.0.0.0`). For safety, this can only be used with logins enabled!",
                "custom": "Use the custom hostname defined below. For safety, this can only be used with logins enabled!"
            },
            "default": "local"
        },
        "custom_host": {
            "default": None,
            "depends": {"network_mode": "custom"}
        },
        "port": {
            "description": "What port to run the WebUI on. Set this to 80 to be able to access it like a normal website, and anything else to access it on that port (for example http://yourdomain.org:3000)",
            "default": 3000
        },
        "allowed_domains": {
            "default": [],
            "description": "Domains/addresses that are allowed to connect to the webui. This always includes the domain you've set in network mode by default, but you can add more here! Use a format like `your-domain`, `your-domain:8080` or `https://your-domain:8080`"
        },
        "trusted_networks": {
            # defaults include common local networks, and tailscale (100.64.0.0/10)
            "default": ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"],
            "description": "Because logins are disabled, you need protection from outside intruders (think of this like a firewall). Specify a list of IP ranges that are allowed to request private data from the webui's API. Clients in these ranges get full access while those coming from outside your network are refused. Set it to just your LAN's range (such as `192.168.0.0/24`) to tighten it, or to [] to only ever allow the machine itself.",
            "depends": {"require_login": False}
        },
        "title": {
            "description": "What title to use for the page. Shows up in your browser tab and window title",
            "default": "OpenLumara"
        },
        "message_style": {
            "description": "How messages should look",
            "type": "select",
            "options": {
                "page": "Display the chat like a page, with the AI's responses taking up the full width. Looks professional.",
                "chat": "Display the chat using chat bubbles, like a chat/texting app. More casual!"
            },
            "default": "page"
        },
        "enable_chain_expansion": {
            "description": "Whether the processing chain can be expanded to view the AI's thoughts and intermediate steps. When disabled, it stays locked in its collapsed state (showing only 'Processing..'/'Thinking..' labels), so you always see that the AI is busy without being able to peek inside. Very useful for public instances!",
            "default": True
        },
        "dock_input_bar": {
            "description": "Whether the input bar is docked to the bottom of the page (full width, no rounded corners) instead of floating as a rounded pill above it.",
            "default": False
        },
        "enable_context_pill": {
            "description": "Whether to show the context usage pill next to the message input.",
            "default": True
        },
        "enable_model_switcher": {
            "description": "Whether to show a model dropdown in the input bar, so you can quickly switch models without opening the settings. Disabled on mobile due to lack of space.",
            "default": True
        },
        "enable_thinking_toggle": {
            "description": "Whether to show the thinking toggle button in the input bar, so you can quickly turn model reasoning on and off without opening the settings.",
            "default": True
        },
        "enable_file_upload": {
            "description": "Whether to allow uploading files and pasting images into the chat",
            "default": True
        },
        "show_welcome_screen": {
            "description": "Whether to show the welcome panel in empty chats",
            "default": True
        },
        "enable_sidebar": {
            "description": "Whether to enable the sidebar at the left of the screen. Without it, you can\'t switch chats the graphical way, but you can still use commands like `/chat`!",
            "default": True
        },
        "enable_floating_sidebar_button": {
            "description": "Whether to show the back button in the mobile header on phones and tablets, that opens the sidebar",
            "default": True
        },
        "show_unsafe_settings": {
            "description": "Whether to show unsafe settings. This setting has to be manually toggled via `/config` or by editing the config file, because if you want access to the unsafe features, you hopefully know what you're doing!",
            "default": False,
            "unsafe": True
        },
        "enable_admin_settings": {
            "description": "Whether to allow changing server settings from the webui. If you turn this off, it hides the settings button and blocks all other ways the settings could be changed, including commands. So if you turn this off, *the only way you can turn it back on is by editing the config file*. Be careful!",
            "default": True
        },
        "allow_external_media": {
            "description": "Whether to allow images/videos from external sources. This is a security risk because it can be used to send your data to external servers. It's off by default, but if you ever need external images, you can turn that on here.",
            "default": False
        },
        "require_login": {
            "description": "Whether to protect the WebUI with a username and password. **Highly recommended if your webui is exposed to the internet!!**",
            "default": False
        },
        "username": {
            "default": "",
            "depends": "require_login"
        },
        "password": {
            "default": "",
            "depends": "require_login"
        },
        "login_lifetime": {
            "description": "How many days to stay logged in for",
            "default": 30,
            "depends": "require_login"
        },
        "extra_system_prompt": {
            "type": "long_text",
            "description": "An optional system prompt you can have added to your chat that will only be active when you're in the webui. Use this to customize the way your AI renders things within the webui, for example. Leave blank to disable.",
            "default": ""
        },
        "enable_latex": {
            "description": "Whether to render LaTeX math code in messages using KaTeX. The KaTeX library is only loaded into the browser while this is on!",
            "default": False
        },
    }

    def _origin_allowed(self, origin: str, host_header: str = "") -> bool:
        """
        True when an Origin header refers back to this same webui instance. Is used to reject
        cross-origin WebSocket handshakes
        """
        try:
            parsed = urllib.parse.urlsplit(origin)
        except ValueError:
            return False
        
        origin_host = (parsed.hostname or "").lower()
        
        # strip the scheme-default port so http://host:80 matches host
        origin_port = parsed.port
        if origin_port and (
            (parsed.scheme == "http" and origin_port == 80)
            or (parsed.scheme == "https" and origin_port == 443)
        ):
            origin_port = None

        # allowed_domains lets custom domains through; without them the ws handshake refuses them
        for spec in (self.config.get("allowed_domains") or []):
            if not isinstance(spec, str) or not spec.strip():
                continue
                
            spec = spec.strip().lower().rstrip("/")
            has_scheme = "://" in spec
            parsed_spec = urllib.parse.urlsplit(spec if has_scheme else "//" + spec)
            spec_host = (parsed_spec.hostname or "").lower()
            
            if spec_host != origin_host:
                continue
                
            spec_port = parsed_spec.port
            if spec_port and (
                (parsed_spec.scheme == "http" and spec_port == 80)
                or (parsed_spec.scheme == "https" and spec_port == 443)
            ):
                spec_port = None
                
            if spec_port and spec_port != origin_port:
                continue
            if has_scheme and parsed_spec.scheme != parsed.scheme:
                continue
                
            return True

        if self.host in ("0.0.0.0", "::"):
            if not host_header:
                return origin_port in (None, self.port)
            try:
                parsed_hdr = urllib.parse.urlsplit("//" + host_header.strip().lower())
            except ValueError:
                return False
            
            hdr_host = (parsed_hdr.hostname or "").lower()
            return hdr_host == origin_host and parsed_hdr.port == origin_port

        server_host = (self.host or "").lower()
        if origin_host != server_host:
            return False
        return origin_port in (None, self.port)

    @property
    def auth_enforced(self) -> bool:
        """Login enforced only when require_login is on AND both credentials are
        set: a form nobody could ever pass would lock out the operator, so empty
        creds disable the gate (a default config therefore has no working creds)."""
        if not self.config.get("require_login", False):
            return False
        return bool(self.config.get("username")) and bool(self.config.get("password"))

    # -- AI GENERATED CODE (Qwen3-Coder Next) :: (11-06-2026) harness:openlumara
    @property
    def credentials_fingerprint(self) -> str:
        """SHA-256 over username+password mixed with the per-install session
        secret, embedded in the session and checked on every request/ws:
        changing credentials kills all previously issued sessions instantly."""
        source = (
            self.session_secret_value,
            str(self.config.get("username") or ""),
            str(self.config.get("password") or ""),
        )
        cached = getattr(self, "_credentials_fp_cache", None)
        if cached is not None and cached[0] == source:
            return cached[1]

        fingerprint = hashlib.sha256(f"webui-creds|{source[0]}|{source[1]}|{source[2]}".encode("utf-8")).hexdigest()
        self._credentials_fp_cache = (source, fingerprint)
        return fingerprint

    async def _verify_credentials(self, username: str, password: str) -> bool:
        """timing-safe comparison; either expected credential empty always fails,
        so compare_digest("", "") can't succeed with only one field filled in."""
        correct_username = self.config.get("username") or ""
        correct_password = self.config.get("password") or ""
        if not correct_username or not correct_password:
            return False
        username = username or ""
        password = password or ""

        if not secrets.compare_digest(username, correct_username):
            # Dummy comparison to prevent timing attacks
            secrets.compare_digest(password, correct_password)
            return False
        return secrets.compare_digest(password, correct_password)

    async def on_system_prompt(self):
        extra_prompt = ''
        latex_prompt = ''

        webui_sys_prompt = self.config.get("extra_system_prompt")
        if webui_sys_prompt:
            extra_prompt = "\n\n"+webui_sys_prompt

        if self.config.get("enable_latex"):
            latex_prompt = "\n\nYou can render LaTeX code directly in-chat using LaTeX syntax. It is rendered with KaTeX."

        return f"""
WebUI layout:
- Sidebar: chat search box, tag filter button, chat list grouped by date modified, new chat button
- Chat window:
    - header: title | blank space | model dropdown | settings button (gear icon, opens settings dialog) | chat history export button (download icon) | clear chat button (trashcan icon)
    - messages area, contains current chat's messages
    - input bar: upload button | input field | send/stop button

You can render HTML and SVG directly in the user's browser by writing it raw, as plain text flowing between your paragraphs - markup written this way renders live. Reserve ``` fences exclusively for source code the user should read as text.{latex_prompt}{extra_prompt}
""".strip()

    async def on_ready(self):
        self.supports_notifications = True
        self.supports_custom_chats = True

        # ---- security stuff
        self.session_secret_value = ""
        secret_file = core.get_data_path("webui_session_secret")
        try:
            if os.path.exists(secret_file):
                with open(secret_file, "r", encoding="utf-8") as f:
                    self.session_secret_value = f.read().strip()
        except OSError:
            self.session_secret_value = ""
            
        if not self.session_secret_value:
            self.session_secret_value = secrets.token_urlsafe(48)
            try:
                fd = os.open(secret_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(self.session_secret_value)
                self.log("webui", "session signing key stored in webui_session_secret (data folder, 0600)")
            except OSError:
                self.log("webui", "WARNING: could not persist the session key; all sessions will reset on restart")
                
        # ----------------------
        
        self.path = core.get_path(os.path.join("channels", "webui"))
        self.template_path = os.path.join(self.path, "templates")
        self.assets_path = os.path.join(self.path, "assets")
                
        self.templates = fastapi.templating.Jinja2Templates(self.template_path)
        self.setup_ui_extensions()

        self.app = await webui_server.create_fastapi(self)

        network_mode = self.config.get("network_mode")
        match network_mode:
            case "local":
                self.host = "127.0.0.1"
            case "internet":
                self.host = "0.0.0.0"
            case "custom":
                self.host = self.config.get("custom_host")
            case _:
                self.host = "127.0.0.1"

        self.port = self.config.get("port")
        self.url = f"http://{self.host}:{self.port}"

        self.server = None
        self._serve_done = None

        # stores logs from channel.log()
        self.logs = []
        # live log lines waiting for the next batched websocket broadcast
        self._pending_log_broadcasts = []
        self._log_flush_handle = None
        # the loop the webui is served on, set by run()
        self._loop = None

        self.login_attempts = {}

        self.websocket_manager = ws_manager.WebSocketManager(self)

        # shell-style input history, persisted server-side
        self.input_history = core.storage.StorageList(
            name="webui_input_history",
            type="json",
            manager=self
        )

    async def run(self):
        self._loop = asyncio.get_running_loop()

        if self.config.get("network_mode") == "internet" and not self.auth_enforced:
            msg = """
WebUI startup aborted! Setting are insecure:

network mode is 'internet' but no login is configured.
Set require_login to true with a username and password, or change network_mode back to 'local'
Edit the config file for this, or use /config
            """.strip()
            self.log("webui", msg)
            return

        self.log("webui", f"Starting WebUI on {self.url}")

        allowed_domains = [self.host]
        for allowed_domain in self.config.get("allowed_domains"):
            spec = allowed_domain.strip().lower().rstrip("/")
            has_scheme = "://" in spec
            parsed_spec = urllib.parse.urlsplit(spec if has_scheme else "//" + spec)
            spec_host = (parsed_spec.hostname or "").lower()

            allowed_domains.append(spec_host)

        config = uvicorn.Config(
            self.app,
            host=self.host,
            port=self.port,

            # this makes it work in situations where https and http content are served mixed
            proxy_headers=True,
            forwarded_allow_ips = allowed_domains,

            ws_ping_interval=20,
            ws_ping_timeout=90,

            # only log critical http errors
            log_level="error"
        )
        self._serve_done = asyncio.Event()
        self.server = uvicorn.Server(config)

        try:
            await self.server.serve()
        finally:
            self._serve_done.set()

    async def on_push(self, chat, message):
        if isinstance(message, dict) and message.get("role") == "user":
            return

        await self.websocket_manager.broadcast({
            "type": "push",
            "chat_id": chat.get("id"),
            "content": message
        })

    async def on_request_queue(self, chat_ids):
        """called by the core api client whenever the concurrency gate queue
        changes, with the ordered chat_ids of all waiting requests
        (None = a request that belongs to no chat)"""
        self.websocket_manager.set_request_queue(chat_ids)

    async def _resolve_prompt(self, event: dict, fallback):
        ws_mgr = self.websocket_manager
        chat_id = None
        if ws_mgr.stream_tasks:
            chat_id = list(ws_mgr.stream_tasks)[-1]
        event["chat_id"] = chat_id

        future = asyncio.get_running_loop().create_future()
        ws_mgr.pending_asks[event["id"]] = {"event": event, "future": future, "chat_id": chat_id}
        waiter = asyncio.create_task(ws_mgr._no_clients.wait())

        try:
            await ws_mgr.broadcast(event)
            done, _ = await asyncio.wait({future, waiter}, return_when=asyncio.FIRST_COMPLETED)
            if future in done:
                return future.result()
            return fallback
        finally:
            waiter.cancel()
            try:
                await asyncio.gather(waiter, return_exceptions=True)
            finally:
                if not future.done():
                    future.cancel()
                ws_mgr.pending_asks.pop(event["id"], None)

    async def on_ask(self, question: str, options: list, multiple_choice: bool = False):
        if not self.websocket_manager.active_connections:
            return "No webui clients are connected to answer this question. Continue without asking."

        return await self._resolve_prompt({
            "type": "ask",
            "id": secrets.token_hex(4),
            "question": question,
            "options": options,
            "multiple_choice": multiple_choice
        }, "No webui clients are connected to answer this question. Continue without asking.")

    async def on_confirm(self, prompt: str):
        if not self.websocket_manager.active_connections:
            return False

        answer = await self._resolve_prompt({
            "type": "confirm",
            "id": secrets.token_hex(4),
            "prompt": prompt
        }, "")
        return answer == "yes"

    async def on_wizard(self, title: str, steps: list):
        if not self.websocket_manager.active_connections:
            return "No webui clients are connected to answer this wizard. Continue without asking."

        return await self._resolve_prompt({
            "type": "wizard",
            "id": secrets.token_hex(4),
            "title": title,
            "steps": steps
        }, "No webui clients are connected to answer this wizard. Continue without asking.")


    async def on_stream(self, chat, stream):
        chat_id = chat.get("id")
        stream_id, parent_id, attach_step = self.websocket_manager.begin_stream(chat_id)
        is_root = parent_id is None
        tracked_root = is_root and await self.websocket_manager.register_stream(chat_id)

        lane = {"stream_id": stream_id, "chat_id": chat_id}
        if not is_root:
            lane["parent_id"] = parent_id
            lane["attach_step"] = attach_step

        user_message_confirmed = False
        index = self.websocket_manager.stream_indexes.get(chat_id, -1)

        async def grouped_events():
            async for event in self.turncollector.group_stream(stream):
                yield event

        try:
            async for event in grouped_events():
                if event.get("type") == "token":
                    # nested streams render purely via tagged step events: never
                    # forward raw tokens or drive root state/pill from a nested lane
                    if not is_root:
                        continue

                    token = event.get("content")
                    token_type = token.get("type")
                    match token_type:
                        case "user_message":
                            await self.websocket_manager.set_stream_state("message_sending", chat_id)
                            try:
                                user_msg_payload = token.copy()
                                user_msg_payload['index'] = index
                                await self.websocket_manager.broadcast({
                                    "type": "user_message_added",
                                    "chat_id": chat_id,
                                    "message": user_msg_payload,
                                })
                            except Exception as e:
                                self.log(self.name, f"error sending user message: {core.detail_error(e)}")
                                return
                        case "user_message_pending":
                            # emitted before preprocessing: the message was
                            # accepted, so echo it immediately instead of making
                            # the UI wait on the context build. the authoritative
                            # user_message token further down replaces the echo
                            # once preprocessing settled the final content
                            # (module hooks are allowed to rewrite it).
                            # not forwarded as a generic token on purpose: that
                            # would run the `case _` branch and fire
                            # user_message_confirmed before the message is even
                            # in the store
                            await self.websocket_manager.set_stream_state("message_sending", chat_id)
                            pending_payload = event.get("content") or {}
                            await self.websocket_manager.broadcast({
                                "type": "user_message_pending",
                                "chat_id": chat_id,
                                "message": pending_payload.get("content"),
                            })
                            continue
                        case "error":
                            await self.websocket_manager.set_stream_state("idle", chat_id)

                            await self.websocket_manager.broadcast({
                                "type": "user_message_confirmed",
                                "index": index,
                                "chat_id": chat_id,
                            })

                            await self.websocket_manager.broadcast({
                                "type": "token",
                                "content": token,
                                "chat_id": chat_id,
                            })

                            await self.websocket_manager.broadcast({
                                "type": "sync",
                                "chat_id": chat_id,
                            })
                            return
                        case _:
                            if not user_message_confirmed:
                                user_message_confirmed = True
                                await self.websocket_manager.broadcast({
                                    "type": "user_message_confirmed",
                                    "index": index,
                                    "chat_id": chat_id,
                                })

                            # displayable token types (content, reasoning, tool
                            # calls) render through step/final events, and the
                            # chat state derives from those steps: forwarding
                            # the raw payload would ship the same text a second
                            # time next to the deltas. only control/data tokens
                            # keep the raw path
                            if token_type not in ("prompt_progress", "model_load_progress", "token_usage"):
                                continue

                            push_context_size = False
                            match token_type:
                                case "prompt_progress":
                                    if self.websocket_manager.get_stream_state(chat_id) != "processing_tools":
                                        await self.websocket_manager.set_stream_state("processing", chat_id)
                                case "model_load_progress":
                                    await self.websocket_manager.set_stream_state("processing", chat_id)
                                case "token_usage":
                                    push_context_size = True

                            await self.websocket_manager.broadcast({
                                "type": "token",
                                "content": token,
                                **lane,
                            })

                            if push_context_size:
                                try:
                                    size = utils.serialize_for_json(await chat.context.get_size())
                                    await self.websocket_manager.broadcast({
                                        "type": "context_size",
                                        "content": size,
                                        "chat_id": chat_id,
                                    })
                                except Exception as e:
                                    self.log(self.name, f"error sending context size: {core.detail_error(e)}")

                elif event.get("type") == "step":
                    # copied: the replay buffer keeps this object and later deltas
                    # write into it, so it must not alias the producer's dict
                    step = utils.serialize_for_json(event.get("content"))
                    if step is None:
                        continue

                    self.websocket_manager.record_step_snapshot(stream_id, step)

                    # the chat state follows the rendered root chain; nested
                    # lanes never drive it, they can only unstick a root that
                    # hasn't produced anything yet
                    if is_root:
                        await self._apply_step_state(chat_id, step)
                    else:
                        await self._unstick_message_sending(chat_id)

                    await self.websocket_manager.broadcast({
                        "type": "turn_step",
                        "step": step,
                        **lane
                    })

                elif event.get("type") == "final":
                    messages = utils.serialize_for_json(event.get("content")) or []
                    self.websocket_manager.record_final_snapshot(stream_id, messages)

                    # a provisional final with content means the model is
                    # writing the answer; an empty list is a retract, and the
                    # step that caught the folded content already set the state
                    if is_root:
                        if messages:
                            await self.websocket_manager.set_stream_state("streaming", chat_id)
                    elif messages:
                        # compaction lanes are pure content: they can render
                        # finals without ever emitting a step, so they need
                        # the unstick here too
                        await self._unstick_message_sending(chat_id)

                    await self.websocket_manager.broadcast({
                        "type": "turn_final",
                        "messages": messages,
                        **lane
                    })

                elif event.get("type") == "step_delta":
                    delta = event.get("content")
                    if delta is None:
                        continue

                    self.websocket_manager.apply_step_delta(stream_id, delta)

                    await self.websocket_manager.broadcast({
                        "type": "turn_step_delta",
                        "delta": delta,
                        **lane
                    })

                elif event.get("type") == "final_delta":
                    delta = event.get("content")
                    if delta is None:
                        continue

                    self.websocket_manager.apply_final_delta(stream_id, delta)

                    await self.websocket_manager.broadcast({
                        "type": "turn_final_delta",
                        "delta": delta,
                        **lane
                    })
        finally:
            self.websocket_manager.end_stream(stream_id)
            if tracked_root:
                try:
                    await self.websocket_manager.broadcast({
                        "type": "stream_complete",
                        "chat_id": chat_id,
                        "revision": getattr(chat.messages, "revision", None),
                    })
                finally:
                    try:
                        await self.websocket_manager.set_stream_state("idle", chat_id)
                    finally:
                        await self.websocket_manager.unregister_stream(chat_id)

            if not is_root:
                await self.websocket_manager.broadcast({
                    "type": "turn_lane_end",
                    "stream_id": stream_id,
                    "chat_id": chat_id,
                })

    async def _apply_step_state(self, chat_id, step: dict):
        """derive the chat stream state from a rendered root-chain step.

        the old machine read raw content/reasoning/tool tokens and could drift
        from what the chain actually showed (steps are the single source of
        truth now). control tokens that fire before any step exists - model
        load, prompt progress - still drive 'processing' from the raw path in
        on_stream; this fills in the per-step states:

          thinking         reasoning is live, nothing else pending
          calling_tools    tool calls exist, none has returned yet (args
                           streaming and/or calls silently executing)
          processing_tools at least one call has started returning
          streaming        a content-bearing step (cmd push, retracted final)
        """
        tool_calls = step.get("tool_calls") or []

        if tool_calls:
            # first response chunk flips calling -> processing, mirroring the
            # old tool_call_delta/tool token mapping. while no call has a
            # response the step can't tell streamed args from silent execution,
            # and the old machine showed calling_tools in both cases too
            responded = any((t.get("_metadata") or {}).get("response") is not None
                            for t in tool_calls)
            await self.websocket_manager.set_stream_state(
                "processing_tools" if responded else "calling_tools", chat_id)
        elif step.get("reasoning_live"):
            # live thought wins even on a step with older folded content
            await self.websocket_manager.set_stream_state("thinking", chat_id)
        elif step.get("content"):
            # a visible content step without tools (cmd push or retracted final)
            await self.websocket_manager.set_stream_state("streaming", chat_id)

    async def _unstick_message_sending(self, chat_id):
        # a nested lane rendering while the root chain has produced nothing
        # yet (/compress: the compaction lane streams during the command turn,
        # which only folds into the chain once the command returns). flip the
        # stuck pre-first-token state so the typing dots give way to real
        # work. gated on message_sending: a live root's state is never
        # overwritten by a lane.
        if self.websocket_manager.get_stream_state(chat_id) == "message_sending":
            await self.websocket_manager.set_stream_state("thinking", chat_id)

    # live log lines are sent in batches: a burst of log calls becomes one
    # websocket frame instead of one task + frame per line
    LOG_BROADCAST_WINDOW = 0.15
    LOG_BROADCAST_MAX_PENDING = 500

    def on_log(self, category, message):
        if not hasattr(self, 'websocket_manager'):
            return False

        self.logs.append({"category": category, "message": message})
        if len(self.logs) > 1000:
            del self.logs[:len(self.logs) - 500]

        # nobody is listening: the history above is all that's needed
        if not getattr(self.websocket_manager, 'active_connections', None):
            return

        # on_log is sync, broadcast is async: queue the line and let one
        # timer flush the whole burst
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        # -- AI GENERATED CODE (Claude Opus 5.6) :: 2027-01-02 harness:Claude Code
        # a thread running its own loop: a timer armed there dies with that loop
        # and would leave _log_flush_handle set forever
        if self._loop is not None and loop is not self._loop:
            return

        self._pending_log_broadcasts.append({"category": category, "message": message})
        if len(self._pending_log_broadcasts) >= self.LOG_BROADCAST_MAX_PENDING:
            self._flush_log_broadcasts()
            return
        if self._log_flush_handle is None:
            self._log_flush_handle = loop.call_later(
                self.LOG_BROADCAST_WINDOW, self._flush_log_broadcasts)

    def _flush_log_broadcasts(self):
        if self._log_flush_handle is not None:
            self._log_flush_handle.cancel()
            self._log_flush_handle = None

        batch = self._pending_log_broadcasts
        if not batch:
            return
        self._pending_log_broadcasts = []

        if len(batch) == 1:
            entry = batch[0]
            message = {"type": "log", "category": entry["category"], "message": entry["message"]}
        else:
            message = {"type": "log_batch", "entries": batch}
        self.websocket_manager.schedule_broadcast(message)

    async def on_shutdown(self):
        # the last log lines go out before the shutdown event
        self._flush_log_broadcasts()
        await self.websocket_manager.drain_broadcasts()

        # broadcast first so clients know we're going away
        await self.websocket_manager.broadcast({"type": "shutdown"})

        if self.server is None:
            return

        self.server.should_exit = True

        try:
            await asyncio.wait_for(self._serve_done.wait(), timeout=5.0)
        except asyncio.TimeoutError:
            self.server.force_exit = True
            try:
                await asyncio.wait_for(self._serve_done.wait(), timeout=2.0)
            except asyncio.TimeoutError:
                pass
