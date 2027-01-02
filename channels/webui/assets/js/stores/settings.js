SETTINGS_STORE = {
    apiStatus: false,
    apiError: false,

    originalCategories: {},
    _originalSnapshot: '{}',
    changedModuleSettings: new Set(),
    categories: {},

    activeCategory: null,
    loading: false,

    // error: full-page load failure | saveError: dismissible banner (server refusals)
    error: null,
    saveError: null,

    showUnsafe: false,

    cachedModels: null,
    modelsLoadError: null,

    systemPrompt: '',

    _snapshotOriginal() {
        this.originalCategories = JSON.parse(JSON.stringify(this.categories));
        this._originalSnapshot = JSON.stringify(this.categories);
    },

    get hasChanges() {
        return JSON.stringify(this.categories) !== this._originalSnapshot;
    },

    get sortedCategories() {
        return Object.entries(this.categories)
            .filter(([cat]) => cat !== 'system_updates')
            .sort(([a, catA], [b, catB]) => (catA.order || 0) - (catB.order || 0));
    },

    get groupedSubItems() {
        return (cat, enabledOnly = false) => {
            const catData = this.categories[cat];
            if (!catData || !catData.enabled) return [];

            const moduleCategories = catData.moduleCategories || {};
            const pool = enabledOnly ? [...catData.enabled] : [...catData.enabled, ...catData.disabled];
            const visible = pool.filter(item =>
                this.showUnsafe || !(catData.unsafeModules || {})[item]
            );

            const groups = {};
            for (const item of visible) {
                const label = moduleCategories[item] || "Other";
                if (!groups[label]) groups[label] = [];
                groups[label].push(item);
            }

            const sorted = Object.entries(groups).sort(([a], [b]) => {
                if (a === "Other") return 1;
                if (b === "Other") return -1;
                return a.localeCompare(b);
            });

            const hideLabels = sorted.length === 1 && sorted[0][0] === "Other";
            return sorted.map(([label, items]) => ({
                label: hideLabels ? "" : label,
                items
            }));
        };
    },

    async init() {
        // admin lockdown: endpoints are blocked server-side; skip instead of 403-spamming
        if (window.ADMIN_SETTINGS_DISABLED) return;

        // load() also checks the api connection
        await this.load();
    },

    async load() {
        this.loading = true;
        this.error = null;
        this.saveError = null;

        try {
            const payload = await simpleApiFetch('/api/settings/load');

            this.categories = payload.categories;
            this._snapshotOriginal();
            this.changedModuleSettings.clear();

            this.showUnsafe = payload.show_unsafe_settings;

            await this.refreshSystemPrompt();
        } catch (err) {
            console.error('Failed to load settings:', err);
            this.error = err.message || 'Failed to load settings';
        } finally {
            this.loading = false;
        }

        // the api indicator must track the connection even when the settings failed to load
        await this.checkApiConnection();
    },

    async refreshSystemPrompt() {
        if (!currentChatId()) {
            this.systemPrompt = 'No chat is loaded, so a system prompt has not been constructed';
            return;
        }
        try {
            this.systemPrompt = await simpleApiFetch("/api/chat/prompt");
        } catch (e) {
            this.systemPrompt = '';
        }
    },

    async checkApiConnection() {
        try {
            this.apiStatus = await simpleApiFetch("/api/check_connection");

            if (this.apiStatus) {
                this.modelsLoadError = null;
            }
        } catch (e) {
           this.apiStatus = false;
        }
    },

    async fetchModels() {
        console.log("fetching models..");

        this.loading = true;

        try {
            this.cachedModels = await simpleApiFetch('/api/models');
            this.modelsLoadError = null;
        } catch (err) {
            console.error('Failed to fetch models:', err);
            this.modelsLoadError = err || 'Failed to fetch models';
            this.cachedModels = null;
        }

        this.loading = false;
    },

    async saveSettings() {
        this.loading = true;
        this.error = null;
        this.saveError = null;

        console.log("saving settings to server..");

        try {
            const result = await simpleApiPost('/api/settings/save', {
                categories: JSON.parse(JSON.stringify(this.categories)),
                changed_modules: Array.from(this.changedModuleSettings)
            });

            if (result?.requires_restart) {
                console.log("restarting server..");
                this._snapshotOriginal();
                this.changedModuleSettings.clear();

                await Alpine.store('system').restart("Restarting the server to apply your changes..");
                return;
            }

            else if (result?.requires_reconnect) {
                try {
                    console.log("reconnecting API");
                    await simpleApiPost('/api/reconnect', {});
                    this.apiError = null;
                } catch (reconnectErr) {
                    this.apiError = reconnectErr;
                    console.warn('Reconnect failed:', reconnectErr);
                }
            }

            this._snapshotOriginal();

            await this.refreshSystemPrompt();

            const ui = Alpine.store('ui');
            localStorage.setItem('expandReasoning', ui.expandReasoning);

            this.changedModuleSettings.clear();
        } catch (err) {
            this.saveError = (err && err.message) ? err.message : (err || 'Failed to save settings');
        } finally {
            this.loading = false;
        }
    },

    resetChanges() {
        const restore = (target, source) => {
            for (const key of Object.keys(target)) {
                if (!(key in source)) continue;
                const t = target[key];
                const s = source[key];
                const bothObj = t && s && typeof t === 'object' && typeof s === 'object';
                if (bothObj && !Array.isArray(t) && !Array.isArray(s)) {
                    restore(t, s);
                } else if (t !== s) {
                    // deep-copy so later edits never touch the snapshot
                    target[key] = (s && typeof s === 'object') ? JSON.parse(JSON.stringify(s)) : s;
                }
            }
        };
        restore(this.categories, this.originalCategories);

        this.changedModuleSettings.clear();
        this.error = null;
        this.saveError = null;
        this.apiError = null;
    },

    toggleEnabled(category, itemName) {
        const cat = this.categories[category];
        if (!cat) return;

        const isEnabled = cat.enabled.includes(itemName);
        
        if (isEnabled) {
            cat.enabled = cat.enabled.filter(item => item !== itemName);
            cat.disabled.push(itemName);
        } else {
            cat.disabled = cat.disabled.filter(item => item !== itemName);
            cat.enabled.push(itemName);
        }

        cat.enabled.sort();
        cat.disabled.sort();
    },

}
