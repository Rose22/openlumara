const UPLOAD_STORE = {
    files: [],

    // _dragDepth counters child enter/leave so inner elements don't flicker the overlay
    dragging: false,
    _dragDepth: 0,

    init() {
        // swallow file drags app-wide: a drop missing the chat window must never navigate away
        window.addEventListener('dragover', (e) => {
            if (this.isFileDrag(e)) e.preventDefault();
        });
        window.addEventListener('drop', (e) => {
            if (this.isFileDrag(e)) e.preventDefault();
        });
    },

    isFileDrag(event) {
        return event.dataTransfer?.types?.includes('Files') ?? false;
    },

    onDragEnter(event) {
        if (!this.isFileDrag(event)) return;
        this._dragDepth += 1;
        this.dragging = true;
    },

    onDragOver(event) {
        if (!this.isFileDrag(event)) return;
        event.preventDefault(); // marks the window as an accepted drop target
    },

    onDragLeave(event) {
        if (!this.isFileDrag(event)) return;
        this._dragDepth = Math.max(0, this._dragDepth - 1);
        if (this._dragDepth === 0) this.dragging = false;
    },

    onDrop(event) {
        this._dragDepth = 0;
        this.dragging = false;
        if (!this.isFileDrag(event)) return; // let text drops keep native behavior (e.g. into the textarea)
        event.preventDefault();

        const files = event.dataTransfer?.files;
        if (files?.length) this.files.push(...files);
    },

    addFile(event) {
        this.files.push(...event.target.files);
        if (this.files.length === 0) return;
        event.target.value = "";
    },

    removeFile(index) {
        this.files.splice(index, 1);
    },

    readFileAsBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                const result = String(reader.result || '');
                const comma = result.indexOf(',');
                resolve(comma >= 0 ? result.slice(comma + 1) : result);
            };
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
        });
    },

    async pasteImage(event) {
        const items = event.clipboardData?.items;
        if (!items) return;

        for (const item of items) {
            if (item.type.startsWith('image/')) {
                const blob = item.getAsFile();
                if (blob) {
                    const timestamp = Date.now();
                    const ext = blob.type.split('/')[1] || 'png';
                    const file = new File([blob], `pasted-image-${timestamp}.${ext}`, {
                        type: blob.type
                    });
                    this.files.push(file);
                }
            }
        }
    },

    clear() {
        this.files = [];
        this.processed = [];
        this.dragging = false;
        this._dragDepth = 0;
    }
};
