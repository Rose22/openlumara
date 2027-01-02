"""
Routes for the cold-load asset bundles (see channels/webui/asset_bundles.py).

A url whose ?v= matches the current version is immutable, so it can be cached for a
year. Any other url revalidates on each load, and the ETag answers with a 304.

module_asset_response serves one module file (/ext-assets/). Those can sit behind the
login, so only the browser may cache them, never a shared proxy.
"""

import fastapi

from channels.webui.asset_bundles import AssetBundles, BUNDLE_PATHS, BUNDLE_KIND, file_version

MEDIA_TYPES = {"css": "text/css", "js": "text/javascript"}
CACHE_CONTROL = "public, max-age=31536000, immutable"
MODULE_CACHE_CONTROL = "private, max-age=31536000, immutable"


# -- AI GENERATED CODE (Claude Opus 5.6) :: 2027-01-02 harness:Claude Code
def _not_modified(request, etag):
    tags = [tag.strip().removeprefix("W/") for tag in request.headers.get("if-none-match", "").split(",")]
    return "*" in tags or etag in tags


def _cache_control(request, version, immutable):
    return immutable if request.query_params.get("v") == version else "no-cache"


def register(app, channel):
    channel.asset_bundles = AssetBundles(channel)

    def serve(name):
        async def handler(request: fastapi.Request):
            bundle = channel.asset_bundles.get(name)
            etag = f'"{bundle.etag}"'
            headers = {"Cache-Control": _cache_control(request, bundle.etag, CACHE_CONTROL), "ETag": etag}

            if _not_modified(request, etag):
                return fastapi.Response(status_code=304, headers=headers)
            return fastapi.Response(bundle.body, media_type=MEDIA_TYPES[BUNDLE_KIND[name]], headers=headers)

        return handler

    for name, path in BUNDLE_PATHS.items():
        app.get(path, include_in_schema=False)(serve(name))


def module_asset_response(request, full_path):
    """a module file. ?v= matching the file's current version makes it immutable; a missing
    or stale ?v= gets no-cache, so the browser revalidates and a changed file is never served stale"""
    version = file_version(full_path)
    etag = f'"{version}"'
    headers = {"Cache-Control": _cache_control(request, version, MODULE_CACHE_CONTROL), "ETag": etag}

    if _not_modified(request, etag):
        return fastapi.Response(status_code=304, headers=headers)
    return fastapi.responses.FileResponse(full_path, headers=headers)
