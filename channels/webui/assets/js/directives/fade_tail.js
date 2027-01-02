// -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-09-16) status:reviewed
/* shared machinery for the streamed-token fade-in.

   streaming paints replace content wholesale, destroying animating spans.
   instead we sample (paint time, text length) into a timeline: chars that
   appeared within the fade window get re-wrapped in .token-fade with a
   negative animation-delay for the time already elapsed, so fades resume
   across repaints instead of restarting or snapping opaque.

   used by x-md and x-fade-text / x-fade-html (reasoning, tool args/results). */

const TOKEN_FADE_DEFAULT_MS = 350;
const _emptyBatches = Object.freeze([]);

const _tokenFadePrefs = {
    enabled: true,
    ms: TOKEN_FADE_DEFAULT_MS
};

function refreshTokenFadePrefs() {
    _tokenFadePrefs.enabled = localStorage.getItem('tokenFadeEnabled') !== 'false';

    const ms = parseInt(localStorage.getItem('tokenFadeMs'), 10);
    _tokenFadePrefs.ms = Number.isNaN(ms) ? TOKEN_FADE_DEFAULT_MS : ms;
}

refreshTokenFadePrefs();

window.addEventListener('token-fade-prefs-changed', refreshTokenFadePrefs);
window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === 'tokenFadeEnabled' || event.key === 'tokenFadeMs') {
        refreshTokenFadePrefs();
    }
});

function tokenFadeDuration() {
    if (!_tokenFadePrefs.enabled) return 0;
    if (window.animationPreferences?.isEnabled() === false) return 0;

    return _tokenFadePrefs.ms / (window.animationPreferences?.factor() || 1);
}

class TailFadeTimeline {
    constructor() {
        this.samples = [];
        this.lastLen = 0;
    }

    // record a paint of `len` text chars at `now`. returns the fade
    // batches still within the window, newest first: [{count, delay}]
    record(len, now, fadeMsOverride) {
        const fadeMs = fadeMsOverride === undefined ? tokenFadeDuration() : fadeMsOverride;
        if (fadeMs <= 0) {
            if (this.samples.length) this.samples.length = 0;
            this.lastLen = len;
            return _emptyBatches;
        }

        // shrink (regenerate/edit/reparse): drop timeline so stale lengths can't make bogus batches
        if (len < this.lastLen) {
            if (this.samples.length) this.samples.length = 0;
        }
        this.lastLen = len;

        this.samples.push({ t: now, len });

        // newest settled sample: everything up to its len is opaque, after it still fades
        const cutoff = now - fadeMs;
        let anchorIdx = -1;
        for (let i = this.samples.length - 1; i >= 0; i--) {
            if (this.samples[i].t <= cutoff) { anchorIdx = i; break; }
        }
        if (anchorIdx > 0) this.samples = this.samples.slice(anchorIdx);

        const batches = [];
        const start = this.samples[0].t <= cutoff ? 1 : 0;
        for (let i = this.samples.length - 1; i >= start; i--) {
            const prevLen = i > 0 ? this.samples[i - 1].len : 0;
            const count = this.samples[i].len - prevLen;
            if (count > 0) batches.push({ count, delay: now - this.samples[i].t });
        }
        return batches;
    }

    reset() {
        this.samples = [];
        this.lastLen = 0;
    }
}

const _tailStack = [];

function collectTailTextNodes(root, needChars) {
    const out = [];
    let collected = 0;
    _tailStack.length = 0;
    _tailStack.push(root);

    while (_tailStack.length && collected < needChars) {
        const node = _tailStack.pop();

        if (node.nodeType === Node.TEXT_NODE) {
            const parent = node.parentElement;
            if (!parent || parent.closest('.copy-btn, .preview-btn') || parent.closest('.token-fade')) continue;
            out.push(node);
            collected += node.nodeValue.length;
            continue;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.classList.contains('copy-btn') || node.classList.contains('preview-btn') || node.classList.contains('token-fade')) continue;

        const children = node.childNodes;
        for (let i = 0; i < children.length; i++) _tailStack.push(children[i]);
    }

    out.reverse();
    return out;
}

function batchCharCount(batches) {
    let need = 0;
    for (const b of batches) need += b.count;
    return need;
}

// wrap the last `count` chars in .token-fade with the elapsed delay; skips
// already-wrapped nodes, so repeated calls peel batches without double-wrapping
function wrapTailChars(nodes, count, delayMs) {
    let remaining = count;
    for (let i = nodes.length - 1; i >= 0 && remaining > 0; i--) {
        const textNode = nodes[i];
        if (textNode.parentElement.closest('.token-fade')) continue;

        const len = textNode.nodeValue.length;

        let toWrap;
        if (remaining >= len) {
            toWrap = textNode;
            remaining -= len;
        } else {
            // only the tail of this node belongs to this batch: split it
            toWrap = textNode.splitText(len - remaining);
            remaining = 0;
        }

        const span = document.createElement('span');
        span.className = 'token-fade';
        if (delayMs > 0) span.style.animationDelay = '-' + Math.round(delayMs) + 'ms';
        toWrap.parentNode.insertBefore(span, toWrap);
        span.appendChild(toWrap);
    }
}
