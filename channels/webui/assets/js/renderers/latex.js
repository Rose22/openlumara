// -- AI GENERATED CODE (Qwen4 35B A3B) :: (2026-12-06) harness:openlumara
/*
 * KaTeX support for the markdown pipeline.
 *
 * The KaTeX library is only served by index.html while the webui's
 * enable_latex channel setting is on. With the setting off, katex is
 * undefined and every function here short-circuits to a no-op.
 *
 * Supported delimiters:
 *   display: $$...$$ and \[...\]
 *   inline:  $...$ and \(...\)
 * Math inside fenced code blocks and inline code spans is never touched.
 */

const _LATEX_TOKEN_RE = /\uE000(\d+)\uE001/g;

const _LATEX_FENCE_RE = /(^|\n)( {0,3})(`{3,}|~{3})[^\n]*\n[\s\S]*?(?:\n {0,3}\3(?=[ \t]*(?:\n|$))|$)/g;
const _LATEX_INLINE_CODE_RE = /(`+)(?:[^`]|(?!\1)`)+\1/g;

const _LATEX_DISPLAY_DOLLAR_RE = /\$\$([\s\S]+?)\$\$/g;
const _LATEX_DISPLAY_BRACKET_RE = /\\\[([\s\S]+?)\\\]/g;
const _LATEX_INLINE_PAREN_RE = /\\\(([\s\S]+?)\\\)/g;
const _LATEX_INLINE_DOLLAR_RE = /(?<!\\)\$(?!\s)((?:\\[\s\S]|[^$\\])+?)(?<![\s\\])\$(?!\d)/g;

function _latexAttr(value) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/\$/g, '&#36;')
        .replace(/\\/g, '&#92;')
        .replace(/\n/g, '&#10;');
}

function _latexSpan(tex, display) {
    tex = tex.trim();
    if (!tex) return '';

    const mode = display ? ' data-math-mode="block"' : '';
    return '<span class="latex-math"' + mode + ' data-math="' + _latexAttr(tex) + '"></span>';
}

function _latexMaskCode(text) {
    const code = [];

    const stash = (match) => {
        code.push(match);
        return '\uE000' + (code.length - 1) + '\uE001';
    };

    const masked = text
        .replace(_LATEX_FENCE_RE, stash)
        .replace(_LATEX_INLINE_CODE_RE, stash);

    return { masked, code };
}

function _latexUnmask(text, code) {
    return text.replace(_LATEX_TOKEN_RE, (match, index) => code[Number(index)]);
}

function latexProtect(text) {
    if (typeof katex === 'undefined' || !text) return text;
    if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) return text;

    const masked = _latexMaskCode(text);

    const withMath = masked.masked
        .replace(_LATEX_DISPLAY_DOLLAR_RE, (match, tex) => _latexSpan(tex, true))
        .replace(_LATEX_DISPLAY_BRACKET_RE, (match, tex) => _latexSpan(tex, true))
        .replace(_LATEX_INLINE_PAREN_RE, (match, tex) => _latexSpan(tex, false))
        .replace(_LATEX_INLINE_DOLLAR_RE, (match, tex) => _latexSpan(tex, false));

    return _latexUnmask(withMath, masked.code);
}

function latexRenderIn(root) {
    if (typeof katex === 'undefined' || !root || !root.querySelectorAll) return;

    root.querySelectorAll('.latex-math').forEach((el) => {
        const tex = el.getAttribute('data-math');
        if (tex === null) return;

        try {
            katex.render(tex, el, {
                displayMode: el.getAttribute('data-math-mode') === 'block',
                throwOnError: false,
                strict: false
            });
        } catch (err) {
            el.textContent = tex;
        }
    });
}
