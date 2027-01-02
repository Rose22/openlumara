function isStructured(v) {
    return v !== null && typeof v === 'object';
}

// deeper structures render as formatted JSON: nested rows grow 8x per level
const TOOL_RESULTS_MAX_DEPTH = 6;
const TOOL_RESULTS_MAX_LEAF_CHARS = 20000;

function _jsonLeafText(data) {
    let json;
    try {
        json = JSON.stringify(data, null, 2);
    } catch {
        return '… (nested too deep to show)';  // JSON.stringify recurses, JSON.parse does not
    }
    return json.length > TOOL_RESULTS_MAX_LEAF_CHARS ? json.slice(0, TOOL_RESULTS_MAX_LEAF_CHARS) + '…' : json;
}

// parses a streamed tool response, memoized on its raw string. A string that
// cannot be a complete JSON object or array is rejected before JSON.parse,
// which would throw on every partial chunk
function _parseJsonContainer(src) {
    try {
        const p = JSON.parse(src);
        return (p !== null && typeof p === 'object') ? p : null;
    } catch {
        return null;
    }
}

function _mayBeJsonContainer(src) {
    const t = src.trim();
    const first = t[0];
    const last = t[t.length - 1];
    return (first === '{' || first === '[') && (last === '}' || last === ']');
}

function toolResponseParser(getRaw) {
    // plain closure state, not Alpine data: writes here must not re-trigger rendering
    let cachedSrc;
    let cachedVal = null;
    let cached = false;
    return {
        get parsed() {
            const src = getRaw();
            if (cached && src === cachedSrc) return cachedVal;
            cachedVal = (typeof src === 'string' && !_mayBeJsonContainer(src)) ? null : _parseJsonContainer(src);
            cachedSrc = src;
            cached = true;
            return cachedVal;
        },
    };
}

function valueCell(value, depth) {
    // structured values get nested rows; scalars the capped scroll cell
    if (isStructured(value)) {
        return `<div class="value">${toolResultsRenderer(value, depth + 1)}</div>`;
    }
    return `<div class="value" x-box x-auto-scroll>${toolResultsRenderer(value, depth + 1)}</div>`;
}

function toolResultsRenderer(data, depth = 0) {
    if (data === null) return '<span class="null">null</span>';
    if (typeof data === 'string') return `<span class="string">${escapeHtml(data)}</span>`;
    if (typeof data === 'number') return `<span class="scalar number">${data}</span>`;
    if (typeof data === 'boolean') return `<span class="scalar boolean">${data}</span>`;
    if (data === '') return '<span class="empty">empty</span>';

    if (isStructured(data) && depth >= TOOL_RESULTS_MAX_DEPTH) {
        return `<pre class="json-leaf">${escapeHtml(_jsonLeafText(data))}</pre>`;
    }

    if (Array.isArray(data)) {
        if (data.length === 0) return '<span class="empty">empty</span>';
        const maxItems = depth === 0 ? 12 : 8;
        const visible = data.slice(0, maxItems);
        const remaining = data.length - maxItems;
        let html = `<div class="array-rows${depth > 0 ? ' nested' : ''}">`;
        visible.forEach((item, i) => {
            html += `<div class="kv-row"><span class="key index">${i}</span>${valueCell(item, depth)}</div>`;
        });
        if (remaining > 0) html += `<span class="truncated">+ ${remaining} more</span>`;
        html += `</div>`;
        return html;
    }

    if (typeof data === 'object') {
        const entries = Object.entries(data);
        if (entries.length === 0) return '<span class="empty">empty</span>';
        const maxKeys = depth === 0 ? 12 : 8;
        const visible = entries.slice(0, maxKeys);
        const remaining = entries.length - maxKeys;
        let html = `<div class="kv-rows${depth > 0 ? ' nested' : ''}">`;
        visible.forEach(([key, value]) => {
            html += `<div class="kv-row"><span class="key">${escapeHtml(key)}</span>${valueCell(value, depth)}</div>`;
        });
        if (remaining > 0) html += `<span class="truncated">+ ${remaining} more keys</span>`;
        html += `</div>`;
        return html;
    }

    return `<span class="scalar">${escapeHtml(String(data))}</span>`;
}

function toolResponseRenderer(parsed) {
    if (!isStructured(parsed) || Array.isArray(parsed)) return toolResultsRenderer(parsed);

    let html = '';
    if ('content' in parsed) {
        const c = parsed.content;
        if (isStructured(c)) {
            // object/array content: plain top-level rows, keyless
            html += toolResultsRenderer(c, 0);
        } else {
            html += `<div class="content-row"><div class="value" x-box x-auto-scroll>${toolResultsRenderer(c, 1)}</div></div>`;
        }
    }
    const rest = { ...parsed };
    delete rest.content;
    
    if (Object.keys(rest).length > 0) {
        const sep = 'content' in parsed ? ' response-rest' : '';
        html += `<div class="${sep.trim()}">${toolResultsRenderer(rest, 0)}</div>`;
    }
    return html;
}
