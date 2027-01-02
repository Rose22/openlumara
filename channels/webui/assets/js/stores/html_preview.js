/*
 * state for the docked HTML preview panel: markdown.js injects a Preview
 * button on fenced HTML blocks, which pushes the raw code here via show().
 * SECURITY: the code's JS runs (deliberately bypassing DOMPurify), but the
 * sandbox omits allow-same-origin - opaque origin, no access to app/storage/tokens.
 */
/*
 * guard prepended to the preview: cancels the navigation default for links,
 * form submits and window.open; #fragment/javascript: hrefs and anchor click
 * handlers keep working. new-tab vectors stay blocked via missing allow-popups.
 */
/*
 * theme bridge: the opaque-origin iframe can't read the app's CSS custom
 * props, so serialize every --var on <html> into a :root rule (+ google-font
 * links + minimal base styling), inserted BEFORE the code's own styles so
 * self-styling content still wins.
 */
let _themeStyleBlockCache = null;

function _themeStyleBlock(force = false) {
    if (_themeStyleBlockCache !== null && !force) return _themeStyleBlockCache;

    const root = document.documentElement;

    const names = new Set();
    for (const name of root.style) names.add(name);
    const cs = getComputedStyle(root);
    for (const name of cs) {
        if (name.startsWith('--')) names.add(name);
    }

    let vars = '';
    for (const name of names) {
        const value = cs.getPropertyValue(name);
        if (value) vars += `${name}:${value};`;
    }

    const mode = (Alpine.store('theme') && Alpine.store('theme').mode) || 'dark';

    let fontLinks = '';
    document.querySelectorAll('link[href*="fonts.googleapis"]').forEach((l) => {
        fontLinks += `<link rel="stylesheet" href="${l.href}">`;
    });

    _themeStyleBlockCache = `<style>` +
        `:root{color-scheme:${mode};${vars}}` +
        `html{background:var(--bg-primary);color:var(--text-primary);` +
        `font-family:var(--font-primary,Arial,sans-serif);font-size:var(--font-size-base,16px);line-height:1.6}` +
        `::-webkit-scrollbar{width:6px;height:6px}` +
        `::-webkit-scrollbar-thumb{background:var(--scrollbar,transparent);border-radius:99px}` +
        `::-webkit-scrollbar-track{background:transparent}` +
        `*{scrollbar-width:thin;scrollbar-color:var(--scrollbar,transparent) transparent}` +
        `</style>` + fontLinks;

    return _themeStyleBlockCache;
}

window.addEventListener('load', (event) => {
    const tag = event.target && event.target.tagName;
    if (tag === 'LINK' || tag === 'STYLE') _themeStyleBlockCache = null;
}, true);

const HTML_PREVIEW_GUARD = '<base href="about:srcdoc">' +
    '<script>' +
    'document.addEventListener("click", function (e) {' +
        'var a = e.target && e.target.closest ? e.target.closest("a") : null;' +
        'if (!a) return;' +
        'var href = a.getAttribute("href");' +
        'if (href === null) return;' +
        'if (href.charAt(0) === "#" || /^javascript:/i.test(href)) return;' +
        'e.preventDefault();' +
    '}, true);' +
    'document.addEventListener("submit", function (e) { e.preventDefault(); }, true);' +
    'window.open = function () { return null; };' +
'</scr' + 'ipt>';

HTML_PREVIEW_STORE = {
    open: false,
    html: '',

    // inject the app's theme vars, or render purely with the html's own styling
    useTheme: localStorage.getItem('htmlPreviewUseTheme') !== 'false',

    _docCache: null,
    _docHtml: null,
    _docUseTheme: false,

    _invalidateDocCache() {
        this._docCache = null;
        this._docHtml = null;
    },

    toggleTheme() {
        this.useTheme = !this.useTheme;
        localStorage.setItem('htmlPreviewUseTheme', this.useTheme);
        this._invalidateDocCache();
        if (this.open) this.refresh();
    },

    // guard + theme bridge go AFTER a leading <!DOCTYPE>: it must stay first
    // or the preview drops into quirks mode
    get srcdoc() {
        if (!this.html) {
            this._invalidateDocCache();
            return '';
        }

        if (this._docCache !== null && this._docHtml === this.html && this._docUseTheme === this.useTheme) {
            return this._docCache;
        }

        this._invalidateDocCache();

        const inject = HTML_PREVIEW_GUARD + (this.useTheme ? _themeStyleBlock() : '');
        const doctype = /^\s*<!DOCTYPE[^>]*>/i.exec(this.html);

        let doc;
        if (doctype) {
            const end = doctype.index + doctype[0].length;
            doc = this.html.slice(0, end) + inject + this.html.slice(end);
        } else {
            doc = inject + this.html;
        }

        if (this.html.length < 524288) {
            this._docCache = doc;
            this._docHtml = this.html;
            this._docUseTheme = this.useTheme;
        }

        return doc;
    },

    width: Math.max(340, Math.min(720, Math.round(window.innerWidth * 0.42))),

    show(code) {
        this._invalidateDocCache();
        this.html = code;
        this.open = true;
    },

    close() {
        if (this._resizeDrag) this._resizeDrag.cleanup();
        this.open = false;
        this.html = '';
        this._invalidateDocCache();
    },

    // blanking srcdoc for a tick forces the iframe to reload on identical content
    refresh() {
        this._invalidateDocCache();

        const content = this.html;
        this.html = '';

        Alpine.nextTick(() => {
            this._invalidateDocCache();
            this.html = content;
        });
    },

    openInTab() {
        const win = window.open('', '_blank');
        if (!win) return;
        win.document.title = 'HTML Preview';
        const frame = win.document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts allow-modals allow-forms');
        frame.style.cssText = 'border:0;position:fixed;inset:0;width:100vw;height:100vh';
        frame.srcdoc = this.srcdoc;
        win.document.body.appendChild(frame);
    },

    startResize(e) {
        if (this._resizeDrag) {
            e.preventDefault();
            return;
        }

        e.preventDefault();

        const pointerId = e.pointerId;
        const target = e.currentTarget || e.target;

        try {
            target.setPointerCapture(pointerId);
        } catch (err) {}

        let frameId = null;
        let pendingClientX = null;

        const applyWidth = () => {
            frameId = null;
            if (pendingClientX === null) return;
            this._setWidth(window.innerWidth - pendingClientX);
        };

        const move = (ev) => {
            if (ev.pointerId !== undefined && ev.pointerId !== pointerId) return;

            pendingClientX = ev.clientX;
            if (frameId !== null) return;

            frameId = requestAnimationFrame(applyWidth);
        };

        let ended = false;
        const stop = (ev) => {
            if (ev && ev.pointerId !== undefined && ev.pointerId !== pointerId) return;
            if (ended) return;

            if (frameId !== null) {
                cancelAnimationFrame(frameId);
                applyWidth();
            }

            ended = true;
            this._resizeDrag = null;

            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', stop);
            window.removeEventListener('pointercancel', stop);
            window.removeEventListener('blur', stop);
            if (target) target.removeEventListener('lostpointercapture', stop);
            document.body.style.userSelect = '';

            try {
                if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
            } catch (err) {}
        };

        this._resizeDrag = { pointerId, cleanup: stop };

        document.body.style.userSelect = 'none';
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', stop);
        window.addEventListener('pointercancel', stop);
        window.addEventListener('blur', stop);
        if (target) target.addEventListener('lostpointercapture', stop);
    },

    _setWidth(px) {
        // leave at least a usable sliver of chat to the left
        const max = Math.max(340, window.innerWidth - 360);
        this.width = Math.max(300, Math.min(px, max));
    },
}

// srcdoc bakes theme vars in at build time: a theme switch while open needs a reload
window.addEventListener('theme-changed', () => {
    _themeStyleBlockCache = null;

    const store = Alpine.store('htmlPreview');
    if (store && store.open && store.useTheme) store.refresh();
});
