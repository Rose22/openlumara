"""
FastAPI creator: middleware, sessions, asset mounts and the module extension API
"""
import os
import hashlib
import inspect
import ipaddress

import fastapi
import fastapi.staticfiles
import starlette.middleware.gzip
import starlette.middleware.sessions

import core

import channels.webui.utils as utils
import channels.webui.routes.bundles as bundles_routes
import channels.webui.routes.pages as pages_routes
import channels.webui.routes.chats as chats_routes
import channels.webui.routes.settings as settings_routes
import channels.webui.routes.libraries as libraries_routes
import channels.webui.routes.system as system_routes
import channels.webui.routes.themes as themes_routes
import channels.webui.routes.pwa as pwa_routes
import channels.webui.routes.ws as ws_routes

# endpoints that are blocked when enable_admin_settings is off.
ADMIN_ONLY_ENDPOINTS = [
    "/api/settings/load",
    "/api/settings/save",
    "/api/settings/field",
    "/api/check_connection",
    "/api/models",
    "/api/model/set",
    "/api/reconnect",
    "/api/chat/prompt",
    "/api/system/logs",
    "/api/system/restart",
    "/api/system/context_size",
    "/api/system/update_check",
    "/api/system/update",
    "/api/system/entry_updates",
    "/api/system/entry_update",
    "/api/system/update_all",
    
    "/api/libraries/status",
    "/api/libraries/stage",
    "/api/libraries/progress",
    "/api/libraries/cancel",
    "/api/libraries/install",
    "/api/libraries/update",
    "/api/libraries/uninstall",
    "/api/libraries/source",
]

async def create_fastapi(channel):
    app = fastapi.FastAPI()

    # cross-origin isolation
    @app.middleware("http")
    async def coi_middleware(request: fastapi.Request, call_next):
        response = await call_next(request)
        response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
        response.headers["Cross-Origin-Embedder-Policy"] = "credentialless"

        if channel.config.get("allow_external_media"):
            media_sources = "'self' data: blob: https: http:"
        else:
            media_sources = "'self' data: blob:"

        host = request.headers.get("host", "")
        csp = (
            "default-src 'self'; "
            "script-src 'self' 'unsafe-inline' 'unsafe-eval'; "
            "style-src 'self' 'unsafe-inline'; "
            f"img-src {media_sources}; "
            f"media-src {media_sources}; "
            "font-src 'self' data:; "
            f"connect-src 'self' ws://{host}; "
            "worker-src 'self'; manifest-src 'self'; "
            "form-action 'self'; base-uri 'self'; "
            "object-src 'none'; frame-ancestors 'self'"
        )

        response.headers["Content-Security-Policy"] = csp

        return response

    # -- AI GENERATED CODE (Qwen3.8 Flash Next) :: (11-06-2026) harness:openlumara
    # "this machine" for the crucial-endpoint gate: loopback always, plus any CIDR
    # in trusted_networks (default: private ranges); unparseable entries skipped.
    def _client_is_trusted(request):
        host = request.client.host if request.client else None
        if not host:
            return False
        try:
            ip = ipaddress.ip_address(host)
        except ValueError:
            return False
        if ip.is_loopback:
            return True
        nets = channel.config.get("trusted_networks", None)
        if nets is None:
            nets = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"]
        if not isinstance(nets, (list, tuple)):
            return False
        for entry in nets:
            try:
                if ip in ipaddress.ip_network(str(entry), strict=False):
                    return True
            except ValueError:
                continue
        return False

    @app.middleware("http")
    async def auth_middleware(request: fastapi.Request, call_next):
        # the custom header blocks API data leaks via plain GETs from injected HTML (<img src=".../api/settings/load">)
        if (request.url.path.startswith("/api") or request.url.path == "/logout") and request.headers.get("x-openlumara") != "1":
            return fastapi.responses.JSONResponse(
                status_code=403,
                content={"data": "Missing request header", "success": False}
            )

        # -- AI GENERATED CODE (Qwen3.8 Flash Next) :: (11-06-2026) harness:openlumara
        # crucial endpoints: refused to untrusted callers (even with auth disabled)
        # unless they logged in. uvicorn's proxy_headers + forwarded_allow_ips=
        # "127.0.0.1" rewrites client IP from XFF, so same-machine tunnels count
        # as remote and LAN hosts can't forge XFF; a local process can only ever
        # forge itself INTO the trusted class, never a remote one out of it.
        if (
            request.url.path in ADMIN_ONLY_ENDPOINTS
            and not _client_is_trusted(request)
            and not (
                request.session.get("authenticated", False)
                and request.session.get("creds_fp") == channel.credentials_fingerprint
            )
        ):
            return fastapi.responses.JSONResponse(
                status_code=403,
                content={
                    "data": "These endpoints are only reachable from this machine, or after logging in",
                    "success": False,
                }
            )

        if not channel.config.get("enable_admin_settings", True):
            if request.url.path in ADMIN_ONLY_ENDPOINTS:
                return fastapi.responses.JSONResponse(
                    status_code=403,
                    content={"data": "Admin settings are disabled", "success": False}
                )

        # login is only ENFORCEABLE when both credentials are set (auth_enforced):
        # with empty credentials nobody can log in, so nobody gets locked out.
        if not channel.auth_enforced:
            return await call_next(request)
        
        # Skip auth for login page and assets
        sw_paths = ("sw.js", "manifest.json", "icon-192.png", "icon-512.png", "favicon.ico")
        if request.url.path in ["/login", "/logout"] or request.url.path.lstrip('/') in sw_paths or str(request.url.path).startswith("/assets/"):
            return await call_next(request)
        
        # -- AI GENERATED CODE (Qwen3-Coder Next) :: (11-06-2026) harness:openlumara
        # a session stays valid only while its credential fingerprint matches the
        # configured credentials: changing them revokes all sessions, no restart.
        if (
            not request.session.get("authenticated", False)
            or request.session.get("creds_fp") != channel.credentials_fingerprint
        ):
            if str(request.url.path).startswith("/api"):
                return fastapi.responses.JSONResponse(
                    status_code=401,
                    content={"detail": "Unauthorized"}
                )
            if request.url.path != "/login":
                return fastapi.responses.RedirectResponse(url="/login", status_code=303)
        
        return await call_next(request)

    # SECOORITYYYYYY SOMEONE TUGGED ON MY HAAIIIIIRRR
    session_lifetime_days = channel.config.get("login_lifetime") or 30
    signing_key = channel.session_secret_value
    cookie_name = "session_" + hashlib.sha256(signing_key.encode()).hexdigest()[:12]
    channel.session_cookie_name = cookie_name
    app.add_middleware(
        starlette.middleware.sessions.SessionMiddleware,
        session_cookie=cookie_name,
        secret_key=signing_key,
        max_age=session_lifetime_days * 86400,
        # CSRF hardening
        same_site="strict"
    )

    # -- AI GENERATED CODE (Qwen3-Coder Next) :: (11-06-2026) harness:openlumara
    # append Secure to any Set-Cookie when the request came over https (scheme
    # rewritten from X-Forwarded-Proto for listed proxies); http localhost unaffected.
    # must register AFTER SessionMiddleware so it runs outside it and sees the cookie.
    @app.middleware("http")
    async def secure_cookie_middleware(request: fastapi.Request, call_next):
        response = await call_next(request)
        if request.url.scheme == "https":
            cookies = response.headers.getlist("set-cookie")
            if cookies:
                updated = []
                for cookie in cookies:
                    attrs = [a.strip().lower() for a in cookie.split(";")]
                    if "secure" not in attrs:
                        cookie += "; Secure"
                    updated.append(cookie)
                del response.headers["set-cookie"]
                for cookie in updated:
                    response.headers.append("set-cookie", cookie)
        return response

    # bundle routes go before the /assets mount, which would otherwise answer them with a 404
    bundles_routes.register(app, channel)
    app.mount("/assets", fastapi.staticfiles.StaticFiles(directory=channel.assets_path), name="assets")

    # module-provided assets (<module>/webui/assets/) under /ext-assets/
    @app.get("/ext-assets/{module_name}/{asset_path:path}")
    async def ext_module_assets(request: fastapi.Request, module_name: str, asset_path: str):
        module = channel.manager.modules.get(module_name)
        if module is not None and channel._ui_extension_enabled(module):
            mounts = getattr(module, "asset_mounts", None) or {}
            norm = str(asset_path).replace("\\", "/").lstrip("/")
            for prefix, root in mounts.items():
                prefix = str(prefix).strip("/").lower()
                root = os.path.expanduser(str(root)) if root else ""
                if not prefix or not root or not os.path.isdir(root):
                    continue
                if norm == prefix or norm.startswith(prefix + "/"):
                    rel = norm[len(prefix):].lstrip("/")
                    root_real = os.path.realpath(root)
                    full_path = os.path.realpath(os.path.join(root, rel))
                    if not full_path.startswith(root_real + os.sep) or not os.path.isfile(full_path):
                        raise fastapi.HTTPException(status_code=404, detail="Asset not found")
                    return bundles_routes.module_asset_response(request, full_path)

        # default: <module>/webui/assets/
        module_dir = channel._ui_asset_dirs().get(module_name)
        if module_dir is None:
            raise fastapi.HTTPException(status_code=404, detail="Unknown module or no assets")

        module_root = os.path.realpath(module_dir)
        full_path = os.path.realpath(os.path.join(module_dir, asset_path))

        if not full_path.startswith(module_root + os.sep) or not os.path.isfile(full_path):
            raise fastapi.HTTPException(status_code=404, detail="Asset not found")

        return bundles_routes.module_asset_response(request, full_path)

    def _ui_api_lookup(module_name, route_path, method):
        """resolve /api/ext/<module>/<path> to a bound handler.
        returns (handler, None) on success or (None, reason) on miss."""
        module = channel.manager.modules.get(module_name)
        if module is None:
            return None, "unknown module"
        
        if not channel._ui_extension_enabled(module):
            return None, "webui extension disabled"
        
        wanted_path = str(route_path).strip("/").lower()
        route_exists = False
        for klass in type(module).__mro__:
            for attr_name, attr in vars(klass).items():
                meta = getattr(attr, "_ui_route", None)
                if not meta or meta["path"] != wanted_path:
                    continue
                route_exists = True
                if meta["method"] != method:
                    continue

                if meta.get("admin_only", True) and not channel.config.get("enable_admin_settings", True):
                    return None, "admin-only"
                return getattr(module, attr_name), None
            
        if not route_exists:
            return None, "route not found"
        return None, f"route only accepts {'GET' if method != 'GET' else 'POST'}"

    @app.api_route("/api/ext/{module_name}/{route_path:path}", methods=["GET", "POST", "PUT", "DELETE"])
    async def ext_api(module_name: str, route_path: str, request: fastapi.Request):
        """forwards to a module handler marked with the @webui.route decorator"""
        handler, reason = _ui_api_lookup(module_name, route_path, request.method)
        if handler is None:
            if reason == "admin-only":
                status = 403
            elif "accepts" in reason:
                status = 405
            else:
                status = 404
            return fastapi.responses.JSONResponse(utils.api_result(reason, success=False), status_code=status)

        await channel._set_as_active_channel()

        body = None
        if request.method != "GET":
            try:
                body = await request.json()
            except Exception:
                body = None

        kwargs = {"body": body, "query": dict(request.query_params)}

        if "chat" in inspect.signature(handler).parameters:
            chat = None
            chat_id = None
            if isinstance(body, dict):
                chat_id = body.get("chat_id")
            if not chat_id:
                chat_id = request.query_params.get("chat_id")

            if chat_id:
                chat = await channel.chats.get(str(chat_id))

            # no chat_id (or an unknown one) means the handler gets
            # chat=None, never a guessed chat: chat-aware routes are
            # expected to guard for it themselves
            kwargs["chat"] = chat

        try:
            outcome = await handler(**kwargs)
        except Exception as e:
            channel.log("webui", f"ext api error {module_name}/{route_path}: {core.detail_error(e)}")
            return utils.api_result(core.detail_error(e), success=False)

        # unwrap the module-side self.result() convention into the api envelope
        if isinstance(outcome, dict) and "status" in outcome and "content" in outcome:
            return utils.api_result(outcome["content"], outcome["status"] == "success")
        return utils.api_result(outcome, True)

    pages_routes.register(app, channel)
    chats_routes.register(app, channel)
    settings_routes.register(app, channel)
    libraries_routes.register(app, channel)
    system_routes.register(app, channel)
    themes_routes.register(app, channel)
    pwa_routes.register(app, channel)
    ws_routes.register(app, channel)

    # added last, so it wraps every other middleware: http responses are compressed after
    # the COI/CSP headers and cookies are set. websocket scopes pass straight through.
    app.add_middleware(starlette.middleware.gzip.GZipMiddleware, minimum_size=500, compresslevel=5)

    return app
