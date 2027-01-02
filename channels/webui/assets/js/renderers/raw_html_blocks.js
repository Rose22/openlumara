// -- AI GENERATED CODE (Qwen3.8 Flash Next) :: 2026-11-07 status:unreviewed
/*
 * marked extension: raw <svg>/HTML container blocks may span blank lines
 * (fix for github issue #122). CommonMark ends an HTML block at its first
 * blank line, tearing model-written inline SVG into element + code block;
 * this tokenizes a block-level container from its opening tag through the
 * *matching* closing tag, blank lines included.
 * - inline tags (<b>, <span>, ...) keep normal markdown behavior
 * - closing tag found by counting nesting; comments/CDATA skipped whole
 * - an unclosed container consumes the rest of the source (streaming blocks
 *   render whole instead of split)
 * - pre/code/script/style/textarea stay with marked: its rule allows blank lines
 * - this only changes TOKENIZING; DOMPurify still sanitizes the final html
 *   (see renderers/markdown.js) - nothing here bypasses XSS protection.
 */
(function () {
    if (typeof marked === 'undefined' || !marked.use) return;

    // tags with optional closing tags (p, li, td, tr...) are excluded on
    // purpose: unclosed, they'd swallow the whole message.
    const CONTAINER_TAGS = new Set([
        'svg', 'html', 'body', 'div', 'table', 'thead', 'tbody', 'tfoot',
        'section', 'article', 'aside', 'header', 'footer', 'nav', 'main',
        'figure', 'details', 'summary', 'form', 'fieldset', 'blockquote',
        'ul', 'ol', 'dl', 'center', 'video', 'audio', 'canvas', 'picture',
        'iframe', 'object', 'select', 'template'
    ]);

    const OPEN_TAG = /^ {0,3}<([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>])/;
    const ANY_OPEN_TAG = /(?:^|\n) {0,3}<([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>])/g;
    const CLOSING_SCANNERS = new Map();

    const escapeRegexRe = /[.*+?^${}()|[\]\\]/g;

    function escapeRegex(value) {
        return value.replace(escapeRegexRe, '\\$&');
    }

    // index just past the matching closing tag, or -1 if never closed
    function findClosingTag(src, tag, from) {
        let scanner = CLOSING_SCANNERS.get(tag);

        if (!scanner) {
            scanner = new RegExp(
                '<!--[\\s\\S]*?(?:-->|$)' +
                '|<!\\[CDATA\\[[\\s\\S]*?(?:\\]\\]>|$)' +
                '|</?' + escapeRegex(tag) + '(?=[\\s/>])[^>]*?>',
                'gi'
            );
            CLOSING_SCANNERS.set(tag, scanner);
        }

        scanner.lastIndex = from;

        let depth = 0;
        let match;
        while ((match = scanner.exec(src)) !== null) {
            // comment or CDATA: contents don't count
            if (match[0][1] === '!') continue;

            if (match[0][1] === '/') {
                depth--;
            } else if (match[0].slice(-2) !== '/>') {
                depth++;
            }

            if (depth <= 0) return scanner.lastIndex;
        }
        return -1;
    }

    marked.use({
        extensions: [{
            name: 'rawHtmlContainer',
            level: 'block',

            // lets a paragraph end at a line starting a container tag
            start(src) {
                // marked passes the whole remaining document on every block
                // token, so most calls scan prose with no '<' at all: reject
                // those with one indexOf before the regex walks it
                if (!src.includes('<')) return undefined;

                ANY_OPEN_TAG.lastIndex = 0;
                let match;
                while ((match = ANY_OPEN_TAG.exec(src)) !== null) {
                    if (CONTAINER_TAGS.has(match[1].toLowerCase())) {
                        return match.index;
                    }
                }
                return undefined;
            },

            tokenizer(src) {
                const open = OPEN_TAG.exec(src);
                if (!open) return undefined;

                const tag = open[1].toLowerCase();
                if (!CONTAINER_TAGS.has(tag)) return undefined;

                const end = findClosingTag(src, tag, open[0].indexOf('<'));

                let raw;
                if (end === -1) {
                    // never closed: take everything (DOMPurify closes the element)
                    raw = src;
                } else {
                    // take the close tag's whole line: '</svg> trailing text' must not confuse the lexer
                    const nl = src.indexOf('\n', end);
                    raw = (nl === -1) ? src : src.slice(0, nl + 1);
                }

                return {
                    type: 'rawHtmlContainer',
                    raw,
                    text: raw.trim(),
                    block: true
                };
            },

            renderer(token) {
                return token.raw;
            }
        }]
    });
})();
