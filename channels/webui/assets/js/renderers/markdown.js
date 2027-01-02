const _tempHighlightDiv = document.createElement('div');

// string-keyed LRU, bounded by the characters it holds (keys and values)
class BoundedLru {
    constructor(maxChars) {
        this.maxChars = maxChars;
        this.chars = 0;
        this.entries = new Map();
    }

    get(key) {
        if (!this.entries.has(key)) return undefined;
        const value = this.entries.get(key);
        this.entries.delete(key);
        this.entries.set(key, value);
        return value;
    }

    set(key, value) {
        this.delete(key);
        const size = key.length + value.length;
        if (size > this.maxChars) return;

        while (this.entries.size > 0 && this.chars + size > this.maxChars) {
            this.delete(this.entries.keys().next().value);
        }
        this.entries.set(key, value);
        this.chars += size;
    }

    delete(key) {
        if (!this.entries.has(key)) return;
        this.chars -= key.length + this.entries.get(key).length;
        this.entries.delete(key);
    }
}

// highlighted code blocks, shared app-wide: a streamed re-render skips finished blocks
const _hlCache = new BoundedLru(8 * 1024 * 1024);

// rendered finished messages: chat switches and turn paging are served from here
const _mdCache = new BoundedLru(6 * 1024 * 1024);

// fence languages that always get the HTML preview button
const _HTML_LANGS = new Set(['html', 'htm', 'xml', 'xhtml', 'svg', 'vue']);
const _HTML_DOCTYPE_RE = /^<!doctype\s/i;
const _HTML_OPEN_RE = /^<[a-z][a-z0-9:-]*(?=[\s/>])/;
const _HTML_CLOSE_RE = /<\/[a-z][a-z0-9:-]*\s*>/i;
const _HTML_ATTR_RE = /<[a-z][a-z0-9:-]*(?:\s[^<>]*[=/>])/;
const _CODE_LANG_RE = /(?:^|\s)language-([\w+#-]+)/;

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

// marked lexes with \n line ends, so its token lengths only index text that has them too
function normalizeNewlines(text) {
    return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

function renderMarkdown(text, live = false) {
    if (!text) return '';
    text = normalizeNewlines(text);

    let html = marked.parse(latexProtect(text));

    // protect against XSS
    html = DOMPurify.sanitize(html);

    // nothing to highlight, decorate or typeset: the sanitized html is already final
    if (!html.includes('<pre') && typeof katex === 'undefined') return html;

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
            const known = Boolean(lang && hljs.getLanguage(lang));

            // -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-15) status:reviewed
            // skip caching the still-growing last block: it would retain every
            // intermediate highlighted copy (RAM climb); the final state gets
            // cached on the live=false render.
            const cacheable = !(live && i === blocks.length - 1);

            let highlighted = cacheable ? _hlCache.get(key) : undefined;
            if (highlighted === undefined) {
                // auto-detect scans the whole block and this block is still growing,
                // so it would rerun every frame: keep marked's escaped text and let
                // the live=false render detect and cache it once
                if (!known && !cacheable) {
                    block.classList.add('hljs');
                    return;
                }

                highlighted = known
                    ? hljs.highlight(code, { language: lang }).value
                    : hljs.highlightAuto(code).value;

                if (cacheable) _hlCache.set(key, highlighted);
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

// the same text renders differently raw, and once KaTeX is loaded (fixed per page load)
function markdownCacheKey(text, raw) {
    return (raw ? 'raw' : 'md') + (typeof katex === 'undefined' ? '' : '+katex') + '\0' + text;
}

/*
 * a finished message: rendered once, then served from the cache
 */
function renderMarkdownFinal(text, raw) {
    if (!text) return '';
    if (!raw) text = normalizeNewlines(text);

    const key = markdownCacheKey(text, raw);
    let html = _mdCache.get(key);
    if (html === undefined) {
        html = raw ? escapeHtml(text) : renderMarkdown(text, false);
        _mdCache.set(key, html);
    }
    return html;
}

// past this many unsettled characters a paint no longer waits for an exact split
const LIVE_SPLIT_MIN_CHARS = 20000;
const LIVE_SPLIT_MIN_STEP = 8192;

// html with nothing to close (<br>, <img>): it cannot swallow the blocks after it
const _VOID_HTML_RE = /^(?:[^<]|<(?:br|hr|img|wbr)\b[^>]*>)*$/i;

// a fence line (run, info) or a blank line, always complete
const _FENCE_OR_BLANK_RE = /^(?: {0,3}(`{3,}|~{3,})(.*)|[ \t]*)\n/gm;

// a reference definition ("[1]: https://...") links text anywhere in the document.
// asked of the lexer, which knows one from a "[INFO]: started" inside code
function _hasRefDefs(tokens) {
    return Object.keys(tokens.links).length > 0;
}

// KaTeX delimiters must not straddle a split, or the two halves typeset wrong:
// an odd count of openers means one is still waiting for its closer
function _mathBalanced(text) {
    const masked = _latexMaskCode(text).masked;
    const unescaped = masked.replace(/\\[\s\S]/g, '');  // "\$5" opens nothing
    const count = (text, re) => (text.match(re) || []).length;
    const displayDollars = count(unescaped, /\$\$/g);
    const singleDollars = count(unescaped, /\$/g) - 2 * displayDollars;
    return displayDollars % 2 === 0
        && singleDollars % 2 === 0
        && count(masked, /\\\[/g) === count(masked, /\\\]/g)
        && count(masked, /\\\(/g) === count(masked, /\\\)/g);
}

// end of the blocks from `cut` that can no longer change as more text streams in.
// marked's top-level blocks are final once a later block has started, with four
// exceptions: a block with no blank line after it ("text\n-" is a heading until the
// "-" becomes a list), trailing blank lines (they belong to the block still open), a block
// whose first line is still partial ("3" may yet become the list item "3. x"), and
// a raw html block, whose open container would swallow the blocks after it
function _settledEnd(content, cut) {
    const tokens = marked.lexer(content.slice(cut));
    if (_hasRefDefs(tokens)) return cut;

    const settles = (token) => token.type !== 'html' || _VOID_HTML_RE.test(token.raw);
    let last = tokens.length - 1;
    while (last >= 0 && tokens[last].type === 'space') last--;

    let end = cut;
    for (let i = 0, at = cut; i < last && settles(tokens[i]); i++) {
        at += tokens[i].raw.length;
        if (tokens[i].type === 'space' || /\n[ \t]*\n$/.test(tokens[i].raw)) end = at;
    }
    if (end === cut || content.indexOf('\n', end) === -1) return cut;
    if (typeof katex !== 'undefined' && !_mathBalanced(content.slice(cut, end))) return cut;

    return end;
}

// end of the last blank line outside a code fence, or 0. a cut there is only good
// enough to stream with: it may still split a list, a formula or an open container
function _blankLineEnd(text) {
    let fence = '';
    let end = 0;
    for (const { 0: line, 1: run, 2: info, index } of text.matchAll(_FENCE_OR_BLANK_RE)) {
        if (run === undefined) {
            if (!fence) end = index + line.length;
        } else if (!fence) {
            if (run[0] === '~' || !info.includes('`')) fence = run;
        } else if (run.startsWith(fence) && !info.trim()) {
            fence = '';
        }
    }
    return end;
}

/*
 * one streaming message. blocks that have settled are rendered once and stay
 * in the DOM; each paint only renders the tail, the block still growing.
 * markdown content must come with \n line ends (normalizeNewlines).
 */
class LiveMarkdown {
    constructor() {
        this.reset(false);
    }

    reset(raw) {
        this.raw = Boolean(raw);
        this.streamed = false;  // true once a paint has gone through this stream
        this.settledText = '';  // the content already settled: later content must still start with it
        this.html = '';         // rendered settled html so far
        this.mathText = '';     // latexProtect of the settled pieces, to compare with the whole
        this.exact = true;      // false once a blank-line split may differ from a full render
    }

    // the dom holds this stream (same mode), and `content` still extends what was settled
    matches(content, raw) {
        return this.streamed && Boolean(raw) === this.raw && content.startsWith(this.settledText);
    }

    // settles what has closed since the last call: `settledHtml` is new and final,
    // `tailHtml` replaces the previous tail
    // `settledRaw` is the source of `settledHtml`
    advance(content) {
        this.streamed = true;
        let settledRaw = '';
        let settledHtml = '';
        if (!this.raw) {
            const cut = this.settledText.length;
            let end = _settledEnd(content, cut);
            if (end === cut && content.length - cut > (this.exact ? LIVE_SPLIT_MIN_CHARS : LIVE_SPLIT_MIN_STEP)) {
                end += _blankLineEnd(content.slice(cut));
                if (end > cut) this.exact = false;
            }
            if (end > cut) {
                settledRaw = content.slice(cut, end);
                settledHtml = renderMarkdown(settledRaw, false);
                this.html += settledHtml;
                this.mathText += latexProtect(settledRaw);
                this.settledText = content.slice(0, end);
            }
        }
        return { settledRaw, settledHtml, tailHtml: this._renderTail(content, true) };
    }

    // the finished message: the settled html plus the rendered tail, cached whole.
    // null when the settled html is not what a full render gives: another message,
    // an inexact split, a definition that links text settled before it arrived, or a
    // formula that turned out to span a split
    finish(content, raw) {
        if (!this.exact || !this.matches(content, raw)) return null;
        if (this.settledText) {
            if (content.includes(']:') && _hasRefDefs(marked.lexer(content))) return null;
            if (this.mathText + latexProtect(content.slice(this.settledText.length)) !== latexProtect(content)) return null;
        }

        const tailHtml = this._renderTail(content, false);
        const html = this.html + tailHtml;
        _mdCache.set(markdownCacheKey(content, this.raw), html);
        return { tailHtml, html };
    }

    _renderTail(content, live) {
        const tail = content.slice(this.settledText.length);
        return this.raw ? escapeHtml(tail) : renderMarkdown(tail, live);
    }
}
