const _tempHighlightDiv = document.createElement('div');

const _hlCache = new Map();
let _hlCacheBytes = 0;
const _HL_CACHE_MAX_BYTES = 8 * 1024 * 1024;

function _hlCacheEntrySize(key, value) {
    return key.length + String(value || '').length;
}

function _hlCacheGet(key) {
    if (!_hlCache.has(key)) return undefined;
    const value = _hlCache.get(key);
    _hlCache.delete(key);
    _hlCache.set(key, value);
    return value;
}

function _hlCacheSet(key, value) {
    if (_hlCache.has(key)) {
        _hlCacheBytes -= _hlCacheEntrySize(key, _hlCache.get(key));
        _hlCache.delete(key);
    }

    const size = _hlCacheEntrySize(key, value);
    if (size > _HL_CACHE_MAX_BYTES) return;

    while (_hlCache.size > 0 && _hlCacheBytes + size > _HL_CACHE_MAX_BYTES) {
        const oldestKey = _hlCache.keys().next().value;
        const oldest = _hlCache.get(oldestKey);
        _hlCacheBytes -= _hlCacheEntrySize(oldestKey, oldest);
        _hlCache.delete(oldestKey);
    }

    _hlCache.set(key, value);
    _hlCacheBytes += size;
}

// fence languages that always get the HTML preview button
const _HTML_LANGS = new Set(['html', 'htm', 'xml', 'xhtml', 'svg', 'vue']);
const _HTML_DOCTYPE_RE = /^<!doctype\s/i;
const _HTML_OPEN_RE = /^<[a-z][a-z0-9:-]*(?=[\s/>])/;
const _HTML_CLOSE_RE = /<\/[a-z][a-z0-9:-]*\s*>/i;
const _HTML_ATTR_RE = /<[a-z][a-z0-9:-]*(?:\s[^<>]*[=/>])/;
const _CODE_LANG_RE = /(?:^|\s)language-([\w+#-]+)/;
const _FENCE_LINE_RE = /^ {0,3}(?:`{3,}|~{3,})/gm;

function _isHtmlCode(lang, code) {
    if (lang) return _HTML_LANGS.has(lang.toLowerCase());

    const trimmed = code.trim();
    if (!trimmed.startsWith('<')) return false;

    if (_HTML_DOCTYPE_RE.test(trimmed)) return true;

    if (!_HTML_OPEN_RE.test(trimmed)) return false;

    return _HTML_CLOSE_RE.test(trimmed)
        || _HTML_ATTR_RE.test(trimmed);
}

function renderAskInline(text) {
    if (!text) return '';
    return DOMPurify.sanitize(marked.parseInline(text));
}

function renderMarkdown(text, live = false) {
    if (!text) return '';

    let html = marked.parse(latexProtect(text));

    // protect against XSS
    html = DOMPurify.sanitize(html);

    _tempHighlightDiv.innerHTML = html;

    latexRenderIn(_tempHighlightDiv);

    // -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-15) status:reviewed
    // per-block highlight cache: streamed re-renders no longer re-highlight
    // finished blocks (keyed by lang+code, shared app-wide)
    if (typeof hljs !== 'undefined') {
        const blocks = _tempHighlightDiv.querySelectorAll('pre code');

        blocks.forEach((block, i) => {
            const lang = block.className.replace('language-', '') || undefined;
            const code = block.textContent;
            const key = (lang || 'auto') + '\0' + code;

            // -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-15) status:reviewed
            // skip caching the still-growing last block: it would retain every
            // intermediate highlighted copy (RAM climb); the final state gets
            // cached on the live=false render.
            const cacheable = !(live && i === blocks.length - 1);

            let highlighted = cacheable ? _hlCacheGet(key) : undefined;
            if (highlighted === undefined) {
                highlighted = (lang && hljs.getLanguage(lang))
                    ? hljs.highlight(code, { language: lang }).value
                    : hljs.highlightAuto(code).value;

                if (cacheable) _hlCacheSet(key, highlighted);
            }

            block.innerHTML = highlighted;
            block.classList.add('hljs');
        });
    }

    _tempHighlightDiv.querySelectorAll('pre').forEach((pre) => {
        const codeEl = pre.querySelector(':scope > code');
        if (!codeEl) return;

        let buttons = '';

        if (!live) {
            const langMatch = codeEl.className.match(_CODE_LANG_RE);
            if (_isHtmlCode(langMatch ? langMatch[1] : undefined, codeEl.textContent)) {
                buttons += '<button class="preview-btn" type="button">Preview</button>';
            }
        }

        buttons += '<button class="copy-btn" type="button">Copy</button>';

        pre.insertAdjacentHTML('afterbegin', `<div class="code-actions">${buttons}</div>`);
    });

    const out = _tempHighlightDiv.innerHTML;
    _tempHighlightDiv.innerHTML = '';
    return out;
}

// rendered-markdown cache; only finalized messages get cached (their content can't change)
const _mdCache = new WeakMap();

const LIVE_SPLIT_MIN_CHARS = 20000;
const LIVE_SPLIT_MIN_STEP = 8192;

const _liveSplitCache = new WeakMap();

function _countFenceLines(text, from, to) {
    let count = 0;
    _FENCE_LINE_RE.lastIndex = from;
    let m;
    while ((m = _FENCE_LINE_RE.exec(text)) !== null && m.index < to) count++;
    return count;
}

function renderMarkdownStream(message) {
    const content = message.content || '';
    if (content.length < LIVE_SPLIT_MIN_CHARS) return renderMarkdown(content, true);

    let st = _liveSplitCache.get(message);

    // reset on shrink (regenerate/edit) or whenever the already-rendered
    // prefix no longer matches
    if (st && (content.length < st.cut ||
        content.slice(Math.max(0, st.cut - 32), st.cut) !== st.marker)) {
        st = null;
    }
    if (!st) st = { cut: 0, html: '', parity: 0, marker: '' };
    _liveSplitCache.set(message, st);

    // walk blank-line boundaries back from the end; accept the newest one
    // that is far enough ahead and lands outside any code fence
    let p = content.lastIndexOf('\n\n');
    while (p > 0) {
        const cut = p + 2;
        if (cut - st.cut < LIVE_SPLIT_MIN_STEP) break;

        const fences = _countFenceLines(content, st.cut, cut);
        if ((st.parity + fences) % 2 === 0) {
            st.html += renderMarkdown(content.slice(st.cut, cut), false);
            st.cut = cut;
            st.parity = 0;
            st.marker = content.slice(Math.max(0, cut - 32), cut);
            break;
        }

        p = content.lastIndexOf('\n\n', p - 1);
    }

    return st.html + renderMarkdown(content.slice(st.cut), true);
}

/*
 * renderMarkdown, but lazy: `live` messages are still streaming and re-render
 * per token (hljs included); finalized ones render once, then serve from cache.
 */
function renderMarkdownFor(message, live, raw) {
    if (!message) return '';

    const content = message.content || '';

    if (!live) {
        _liveSplitCache.delete(message);

        const cached = _mdCache.get(message);
        if (cached && cached.source === content && Boolean(raw) === Boolean(cached.raw)) return cached.html;
    }

    // -- AI GENERATED CODE (Qwen3.8-Flash-Next-Gufo) :: (2026-11-24) harness:openlumara
    // raw = escaped text, no pipeline. live = full pipeline incl. hljs - cheap
    // thanks to the block cache, prefix split and per-frame paint coalescing.
    const html = raw ? escapeHtml(content)
        : (live ? renderMarkdownStream(message) : renderMarkdown(content, false));

    if (!live && content && html.length <= 2 * 1024 * 1024) {
        _mdCache.set(message, { source: content, html, raw: Boolean(raw) });
    }

    return html;
}
