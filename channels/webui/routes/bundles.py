"""
Routes for the cold-load asset bundles (see channels/webui/asset_bundles.py).

A bundle URL carries its content hash (?v=...), so a response can be cached for a
year. The same ETag answers If-None-Match with a 304.

module_asset_response serves one module file (/ext-assets/). A url whose ?v= matches
the file's current version is immutable; any other url revalidates on each load.
"""

import fastapi

from channels.webui.asset_bundles import AssetBundles, BUNDLE_PATHS, BUNDLE_KIND, file_version

MEDIA_TYPES = {"css": "text/css", "js": "text/javascript"}
CACHE_CONTROL = "public, max-age=31536000, immutable"


def _not_modified(request, etag):
    return etag in [t.strip() for t in request.headers.get("if-none-match", "").split(",")]


def register(app, channel):
    channel.asset_bundles = AssetBundles(channel)

    def serve(name):
        async def handler(request: fastapi.Request):
            bundle = channel.asset_bundles.get(name)
            etag = f'"{bundle.etag}"'
            headers = {"Cache-Control": CACHE_CONTROL, "ETag": etag}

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
    cache_control = CACHE_CONTROL if request.query_params.get("v") == version else "no-cache"
    headers = {"Cache-Control": cache_control, "ETag": etag}

    if _not_modified(request, etag):
        return fastapi.Response(status_code=304, headers=headers)
    return fastapi.responses.FileResponse(full_path, headers=headers)
