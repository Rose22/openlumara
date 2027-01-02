// only the final sentence matters, so normalize a tail window of the reasoning
// instead of all of it (streamed reasoning re-runs this on every token)
const _SNIPPET_TAIL = 512;

// true when the text holds any non-whitespace; same test as `.trim() !== ''`
// without copying or scanning the whole string
function hasText(s) {
    return /\S/.test(s || '');
}

function thoughtSnippet(text, max) {
    const limit = max || 80;
    const raw = text || '';
    // sentence = run of text up to a terminator followed by whitespace
    // (or end of text); the last split piece is the final sentence. A window
    // is exact once it holds a sentence break, since it runs to the end of text
    let span = _SNIPPET_TAIL;
    let parts;
    for (;;) {
        const start = Math.max(0, raw.length - span);
        const t = raw.slice(start).replace(/\s+/g, ' ').trim();
        parts = t.split(/(?<=[.!?\u2026])\s+/);
        if (start === 0 || parts.length > 1) break;
        span *= 2;
    }
    if (parts.length === 1 && !parts[0]) return '';
    const s = parts[parts.length - 1].trim();
    if (s.length <= limit) return s;
    const win = s.slice(0, limit);
    // greedy: matches up through the LAST sentence end inside the window
    const term = win.match(/^[\s\S]*[.!?\u2026](?=\s|$)/);
    if (term && term[0].length >= 12) return term[0].trim();
    const sp = win.lastIndexOf(' ');
    return (sp > 20 ? win.slice(0, sp) : win.slice(0, limit - 1)).replace(/\s+$/, '') + '\u2026';
}