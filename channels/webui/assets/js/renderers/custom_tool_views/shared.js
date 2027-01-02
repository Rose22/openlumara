// -- AI GENERATED CODE (qwen3.8-flash-next) :: (2026-10-25) harness:openlumara status:reviewed
// shared machinery for custom tool views: streaming render memo, highlight/
// line helpers, shared error text. per-VIEW files live with their owning
// module and load in the module-scripts bundle after these core files, so
// helper globals always resolve before any view renders.

// -- streaming render memo ----------------------------------------------------

// the backend re-broadcasts the FULL accumulated segment per streamed chunk
// and alpine re-reads the html getter each time: naive rendering is O(n^2)
// with a fresh giant string per pass. memo caches the last output per view
// instance and throttles recomputes to one per STREAM_MEMO_MIN_MS; the bump
// timer's reactive counter re-fires getters so the final tail still lands.
const STREAM_MEMO_MIN_MS = 100;
const STREAM_MEMO_MAX = 16;
const STREAM_MEMO_MAX_BYTES = 12 * 1024 * 1024;
const _STREAM_MEMOS = new Map();
let _STREAM_MEMO_BYTES = 0;

function _memoSize(m) {
    let size = String(m.out || '').length;
    for (const input of m.inputs) {
        if (typeof input === 'string') size += input.length;
        else if (input != null) size += 8;
    }
    return size;
}

function _clearMemo(m) {
    if (m && m.timer) clearTimeout(m.timer);
}

function _evictMemos(bytesToAdd) {
    while (_STREAM_MEMOS.size >= STREAM_MEMO_MAX ||
           (_STREAM_MEMOS.size > 0 && _STREAM_MEMO_BYTES + bytesToAdd > STREAM_MEMO_MAX_BYTES)) {
        const oldestKey = _STREAM_MEMOS.keys().next().value;
        const oldest = _STREAM_MEMOS.get(oldestKey);
        const pending = oldest.timer !== null;
        _clearMemo(oldest);
        _STREAM_MEMO_BYTES -= _memoSize(oldest);
        _STREAM_MEMOS.delete(oldestKey);
        // its getter may be waiting on the tail bump: wake it so it rebuilds from the live inputs
        if (pending) oldest.tick.v++;
    }
}

// identity compare of the primitive inputs is enough: streamed strings change length per chunk
function streamMemo(key, inputs, compute) {
    let m = _STREAM_MEMOS.get(key);
    if (m && m.inputs.length === inputs.length &&
        m.inputs.every((v, i) => v === inputs[i])) {
        _STREAM_MEMOS.delete(key);
        _STREAM_MEMOS.set(key, m);
        return m.out;
    }

    const hadOld = Boolean(m);
    const oldSize = hadOld ? _memoSize(m) : 0;
    // per-memo tick: only this key's getter re-fires on its tail bump, never other views'
    if (!m) m = { inputs: [], out: null, at: 0, timer: null, tick: Alpine.reactive({ v: 0 }) };

    m.tick.v; // tracked read: this memo's bump timer re-fires this getter
    const now = performance.now();
    if (m.out !== null && now - m.at < STREAM_MEMO_MIN_MS) {
        _STREAM_MEMOS.delete(key);
        _STREAM_MEMOS.set(key, m);
        if (m.timer === null) {
            m.timer = setTimeout(() => {
                m.timer = null;
                m.tick.v++;
            }, STREAM_MEMO_MIN_MS);
        }
        return m.out;
    }

    const nextOut = compute();

    if (hadOld) {
        _STREAM_MEMOS.delete(key);
        _STREAM_MEMO_BYTES -= oldSize;
    }

    m.inputs = inputs;
    m.out = nextOut;
    m.at = now;

    const size = _memoSize(m);
    _evictMemos(size);
    _STREAM_MEMOS.set(key, m);
    _STREAM_MEMO_BYTES += size;

    return m.out;
}

// -- shared: highlighting -------------------------------------------------------

// hljs escapes the code: output is safe markup regardless of content.
// huge dumps skip highlight and get plain escaped instead.
function highlightedCode(code, lang) {
    const esc = escapeHtml(code ?? '');
    if (!code || code.length > 200000 || typeof hljs === 'undefined') return esc;
    try {
        if (lang && hljs.getLanguage(lang))
            return hljs.highlight(code, { language: lang }).value;
        // auto-detect runs EVERY grammar in hljs: only guess for small snippets
        if (code.length > 20000) return esc;
        return hljs.highlightAuto(code).value;
    } catch {
        return esc;
    }
}

// -- shared: line-numbered highlighted code blocks ----------------------------

// split highlighted html into per-line divs with a number gutter. operates
// on hljs OUTPUT: tracks open token spans so multi-line tokens (docstrings,
// block comments) stay colored - each line closes and re-opens the spans.
function splitHighlightedLines(html, startLine) {
    const tokenRe = /<[^>]+>|[^<]+/g;
    const open = [];
    const lines = [];
    let cur = '';
    for (const tok of html.match(tokenRe) ?? []) {
        if (tok[0] === '<') {
            if (tok.startsWith('</')) open.pop();
            else if (!tok.endsWith('/>')) open.push(tok);
            cur += tok;
        } else {
            tok.split('\n').forEach((part, i) => {
                if (i > 0) {
                    lines.push(cur + '</span>'.repeat(open.length));
                    cur = open.join('');
                }
                cur += part;
            });
        }
    }
    lines.push(cur + '</span>'.repeat(open.length));
    return lines.map((l, i) =>
        `<div class="code-line"><span class="code-num">${startLine + i}</span>` +
        `<span class="code-text">${l || '\u200b'}</span></div>`
    ).join('');
}

// highlighted + line numbers; startLine offsets the gutter for chunked
// reads. memoized via streamMemo (naive = quadratic on large streamed files).
function codeLinesHtml(code, lang, startLine, cacheKey) {
    if (!code) return '';
    return streamMemo('code:' + cacheKey, [code, lang, startLine ?? 1],
        () => splitHighlightedLines(highlightedCode(code, lang), startLine ?? 1));
}

// -- shared: error text below any custom view ----------------------------------
// parses the response itself so view scopes only need `tool`
// (styling: .display-error in custom_tool_views.css)
function toolDisplayError(tool) {
    const resp = toolResponse(tool);
    if (!resp || resp.status !== 'error') return '';
    const c = resp.content;
    if (typeof c === 'string') return c;
    // structured payloads (shell timeouts/truncation) keep stdout/stderr in
    // content: show just the errors lines, not the raw JSON
    if (c && Array.isArray(c.errors) && c.errors.length) return c.errors.join('\n');
    return JSON.stringify(c);
}
