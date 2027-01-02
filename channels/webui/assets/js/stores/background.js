BACKGROUND_STORE = {
    enabled: localStorage.getItem('bgImageEnabled') === 'true',
    mode: localStorage.getItem('bgImageMode') === 'page' ? 'page' : 'chat',
    brightness: parseInt(localStorage.getItem('bgBrightness'), 10) || 100,
    blur: parseInt(localStorage.getItem('bgBlur'), 10) || 0,
    dataUrl: null,

    _db: null,
    _blob: null,
    _objectUrl: null,

    async init() {
        try {
            this._db = await this._openDb();
            const stored = await this._idb('readonly');
            if (stored instanceof Blob) {
                this._adoptBlob(stored);
            } else if (typeof stored === 'string' && stored.startsWith('data:')) {
                const blob = this._dataUrlToBlob(stored);
                this._adoptBlob(blob);
                this._idb('readwrite', blob)
                    .catch(e => console.warn('Failed to migrate background image:', e));
            } else {
                this.dataUrl = null;
            }
        } catch (e) {
            console.warn('Background image storage unavailable:', e);
        }
        this.apply();
    },

    _adoptBlob(blob) {
        if (this._objectUrl) URL.revokeObjectURL(this._objectUrl);
        this._blob = blob;
        this._objectUrl = URL.createObjectURL(blob);
        this.dataUrl = this._objectUrl;
    },

    _dataUrlToBlob(dataUrl) {
        const comma = dataUrl.indexOf(',');
        const mime = (dataUrl.slice(0, comma).match(/:(.*?);/) || [])[1] || 'image/png';
        const bin = atob(dataUrl.slice(comma + 1));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Blob([bytes], { type: mime });
    },

    apply() {
        const root = document.documentElement;
        const show = this.enabled && !!this.dataUrl;

        root.classList.toggle('has-bg', show);
        root.classList.toggle('bg-page', this.mode === 'page');
        root.classList.toggle('bg-chat', this.mode === 'chat');

        let layer = document.getElementById('bg-layer');
        const host = this.mode === 'page'
            ? document.body
            : document.getElementById('chat-window');

        if (!show || !host) {
            if (layer) layer.remove();
            this._bgAppliedUrl = null;
            return;
        }

        if (!layer) {
            layer = document.createElement('div');
            layer.id = 'bg-layer';
            layer.setAttribute('aria-hidden', 'true');
            this._bgAppliedUrl = null;
        }
        if (layer.parentElement !== host) host.prepend(layer);

        if (this._bgAppliedUrl !== this.dataUrl) {
            this._bgAppliedUrl = this.dataUrl;
            layer.style.backgroundImage = `url("${this.dataUrl}")`;
        }
        const filters = [];
        if (this.brightness !== 100) filters.push(`brightness(${this.brightness / 100})`);
        if (this.blur > 0) filters.push(`blur(${this.blur}px)`);
        layer.style.filter = filters.length ? filters.join(' ') : 'none';
        layer.style.inset = this.blur > 0 ? (this.blur * -3) + 'px' : '0';
    },

    toggle() {
        this.enabled = !this.enabled;
        localStorage.setItem('bgImageEnabled', String(this.enabled));
        this.apply();
    },

    setMode(mode) {
        this.mode = mode;
        localStorage.setItem('bgImageMode', mode);
        this.apply();
    },

    setBrightness(val) {
        this.brightness = val;
        localStorage.setItem('bgBrightness', String(val));
        this.apply();
    },

    setBlur(val) {
        this.blur = val;
        localStorage.setItem('bgBlur', String(val));
        this.apply();
    },

    error: null,

    handleUpload(event) {
        const file = event.target.files[0];
        event.target.value = '';
        this.error = null;
        if (!file) return;

        if (!file.type.startsWith('image/')) {
            this.error = 'That is not an image file.';
            return;
        }
        if (file.size > 15 * 1024 * 1024) {
            this.error = 'Image too large (max 15 MB) - try a smaller one.';
            return;
        }

        this._adoptBlob(file);
        this.enabled = true;
        localStorage.setItem('bgImageEnabled', 'true');
        this.apply();
        this._idb('readwrite', file)
            .catch(e => console.warn('Failed to persist background image:', e));
    },

    clear() {
        if (this._objectUrl) URL.revokeObjectURL(this._objectUrl);
        this._objectUrl = null;
        this._blob = null;
        this.dataUrl = null;
        this.enabled = false;
        localStorage.setItem('bgImageEnabled', 'false');
        this.apply();
        this._idb('readwrite', null)
            .catch(e => console.warn('Failed to remove stored background image:', e));
    },

    _openDb() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open('lumara-background', 1);
            req.onupgradeneeded = () => { req.result.createObjectStore('images'); };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    },

    _idb(mode, value) {
        return new Promise((resolve, reject) => {
            if (!this._db) { reject(new Error('database not open')); return; }
            const tx = this._db.transaction('images', mode);
            const store = tx.objectStore('images');
            const req = mode === 'readonly' ? store.get('background')
                      : value === null ? store.delete('background')
                      : store.put(value, 'background');
            tx.oncomplete = () => resolve(req.result);
            tx.onerror = () => reject(tx.error);
        });
    }
};
