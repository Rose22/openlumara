/*
 * -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-10-01) status:reviewed
 * quick model switcher in the chat header; reuses the settings store's cache
 * and model.name field, so both dropdowns always stay in sync.
 */
function modelQuickSwitch() {
    return {
        saving: false,

        get currentModel() {
            return Alpine.store('settings').categories?.model?.settings?.name?.value || '';
        },

        // prepends the current model when the API doesn't list it (custom names)
        get options() {
            const cached = Alpine.store('settings').cachedModels || [];
            if (this.currentModel && !cached.includes(this.currentModel)) {
                return [this.currentModel, ...cached];
            }
            return cached;
        },

        lazyFetch() {
            const settings = Alpine.store('settings');
            if (!settings.cachedModels || settings.cachedModels.length === 0) {
                settings.fetchModels();
            }
        },

        async setModel(name) {
            if (!name || name === this.currentModel || this.saving) return;

            this.saving = true;
            try {
                await simpleApiPost('/api/model/set', { name });

                // keep the settings store in sync so the modal needs no reload
                const field = Alpine.store('settings').categories?.model?.settings?.name;
                if (field) field.value = name;
            } catch (err) {
                alert('Failed to switch model: ' + err);
            } finally {
                this.saving = false;
            }
        }
    };
}
