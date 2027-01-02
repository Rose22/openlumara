"""
Cold-load asset bundles.

The chat page used to request every stylesheet and script on its own (about 130
requests on a cold load). The core files now concatenate into four bundles, each
served at a content-hashed URL. A bundle is rebuilt only when one of its source
files changes, so the page never runs stale code. The individual files stay
routable for anything that still links to them.

    /assets/css/_bundle.css?v=<hash>     chat stylesheets (login.css is not part of it)
    /assets/js/_bundle_libs.js?v=<hash>  libraries the page needs before Alpine starts
    /assets/js/_bundle_app.js?v=<hash>   utils and components
    /assets/js/_bundle_init.js?v=<hash>  Alpine stores and init.js

Module stylesheets and scripts (/ext-assets/) are not bundled. Each file gets its
own tag with a ?v=<version> url (see AssetBundles.module_urls), so a syntax error or
a top-level throw in one module script stays in that one script.
"""

import hashlib
import os
import posixpath
import re
from collections import namedtuple

import channels.webui.utils as utils

# the bundle routes, by bundle name
BUNDLE_PATHS = {
    "css": "/assets/css/_bundle.css",
    "libs": "/assets/js/_bundle_libs.js",
    "app": "/assets/js/_bundle_app.js",
    "init": "/assets/js/_bundle_init.js",
}
BUNDLE_KIND = {"css": "css", "libs": "js", "app": "js", "init": "js"}

# non-deferred libraries, in the order the page loads them (alpine.min.js stays a separate defer script)
LIB_SCRIPTS = [
    "js/libs/alpine-autosize.min.js",
    "js/libs/alpine-animation.min.js",
    "js/libs/alpine-collapse.min.js",
    "js/libs/alpine-intersect.min.js",
    "js/libs/purify.min.js",
    "js/libs/highlight.min.js",
    "js/libs/marked.min.js",
]

# -- AI GENERATED CODE (Claude Opus 5.6) :: 2027-01-02 harness:Claude Code
# a whole url(...) token. a quoted ref runs to its closing quote, so a url(...) nested in a data: uri is never matched on its own
CSS_URL_RE = re.compile(
    r"""url\(\s*(?:(?P<quote>["'])(?P<quoted>(?:\\.|(?!(?P=quote))[^\\])*)(?P=quote)|(?P<bare>[^'")\s]+))\s*\)""", re.DOTALL)
# refs that don't depend on the stylesheet's location: data:, http: and other schemes, absolute paths, fragments
FIXED_REF_RE = re.compile(r"[a-zA-Z][a-zA-Z0-9+.-]*:|[/#]")

Bundle = namedtuple("Bundle", "body etag")

# the core source file listing, cached per assets folder. AssetBundles.get drops it when a listed file is gone (e.g. after a git pull)
_listing_cache = {}


def _main_listing(assets_path):
    cached = _listing_cache.get(assets_path)
    if cached is not None:
        return cached

    def js_in(folder):
        names = sorted(os.listdir(os.path.join(assets_path, "js", folder)))
        return [f"js/{folder}/{name}" for name in names if name.endswith(".js")]

    cached = {
        "css": ["css/" + f for f in utils.get_recursive_assets(
            os.path.join(assets_path, "css"), "css", skip=["code-themes", "login.css"])],
        "files": ["js/" + f for f in utils.get_recursive_assets(
            os.path.join(assets_path, "js"), "js", skip=["init.js", "stores", "libs", "utils", "fetch_gate.js"])],
        "utils": js_in("utils"),
        "stores": js_in("stores"),
    }
    _listing_cache[assets_path] = cached
    return cached


def _sources(channel, name):
    """(file path, url) pairs for a bundle, in load order"""
    assets_path = channel.assets_path

    def asset(rel):
        return os.path.join(assets_path, rel), "/assets/" + rel

    if name == "css":
        return [asset(rel) for rel in _main_listing(assets_path)["css"]]
    if name == "libs":
        return [asset(rel) for rel in LIB_SCRIPTS]
    if name == "app":
        listing = _main_listing(assets_path)
        return [asset(rel) for rel in listing["utils"] + listing["files"]]
    if name == "init":
        listing = _main_listing(assets_path)
        return [asset(rel) for rel in listing["stores"] + ["js/init.js"]]
    raise KeyError(name)


def rewrite_css_urls(css, file_url):
    """rewrites relative url(...) refs so they still resolve from the bundle's location"""
    base = posixpath.dirname(file_url)

    def absolute(match):
        quote, ref = match["quote"] or "", match["quoted"] or match["bare"]
        if not ref or FIXED_REF_RE.match(ref):
            return match[0]
        return f"url({quote}{posixpath.normpath(posixpath.join(base, ref))}{quote})"

    return CSS_URL_RE.sub(absolute, css)


def _build(kind, sources):
    chunks = []
    for path, url in sources:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
        if kind == "css":
            chunks.append(f"/* {url} */\n" + rewrite_css_urls(text, url))
        else:
            chunks.append(f"// {url}\n{text}")

    # ";" between scripts so a file that ends without a semicolon can't merge into the next one
    body = ("\n" if kind == "css" else "\n;\n").join(chunks).encode("utf-8")
    return Bundle(body, hashlib.sha256(body).hexdigest()[:12])


def _stat_key(path):
    st = os.stat(path)
    return st.st_mtime_ns, st.st_size


def file_version(path):
    """short version of one file, from its mtime and size: it changes whenever the file is edited"""
    st = os.stat(path)
    return hashlib.sha256(f"{st.st_mtime_ns}:{st.st_size}".encode()).hexdigest()[:12]


class AssetBundles:
    """builds one channel's core bundles, and rebuilds each only when a source file's mtime or size changes"""

    def __init__(self, channel):
        self.channel = channel
        self._built = {}  # name -> (stamp, Bundle)

    # -- AI GENERATED CODE (Claude Opus 5.6) :: 2027-01-02 harness:Claude Code
    def get(self, name):
        try:
            return self._get(name)
        except FileNotFoundError:
            # a listed file was deleted or renamed: list the folder again and retry once
            _listing_cache.pop(self.channel.assets_path, None)
            return self._get(name)

    def _get(self, name):
        sources = _sources(self.channel, name)
        stamp = tuple((path, _stat_key(path)) for path, _url in sources)

        cached = self._built.get(name)
        if cached is None or cached[0] != stamp:
            cached = (stamp, _build(BUNDLE_KIND[name], sources))
            self._built[name] = cached
        return cached[1]

    def url(self, name):
        """the versioned url to put in the page, or None when the bundle has no sources"""
        bundle = self.get(name)
        return f"{BUNDLE_PATHS[name]}?v={bundle.etag}" if bundle.body else None

    def module_urls(self, ext):
        """one url per module file (ext is "css" or "js"), in load order, each with its ?v=<version>.
        a file that vanished since the listing is left unversioned, so it is served no-cache"""
        module_dirs = self.channel._ui_asset_dirs()
        urls = []
        for url in self.channel._ui_asset_urls(ext):
            module_name, rel = url[len("/ext-assets/"):].split("/", 1)
            try:
                urls.append(f"{url}?v={file_version(os.path.join(module_dirs[module_name], rel))}")
            except OSError:
                urls.append(url)
        return urls
