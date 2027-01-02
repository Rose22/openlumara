THEME_STORE = {
    family: localStorage.getItem('themeFamily') || 'pro-oled',
    mode: localStorage.getItem('themeMode') || 'dark',
    themeCache: {},
    themeList: [],
    themeCssStatus: {},

    init() {
        fetch('/api/themes')
            .then(r => r.json())
            .then(data => { this.themeList = data; })
            .catch(e => console.error('Failed to load themes:', e));

        // base and the chosen family don't depend on each other: load them together
        const families = [...new Set(['base', this.family])];
        Promise.all(families.map(family => this.loadThemeFamily(family)))
            .then(() => this.apply(this.family, this.mode));
    },

    async loadThemeFamily(family) {
        if (this.themeCache[family]) {
            return this.themeCache[family];
        }

        try {
            const response = await fetch(`/api/themes/${family}`);
            if (!response.ok) {
                throw new Error(`Failed to load theme: ${response.statusText}`);
            }
            // the server says whether a sidecar css exists, so applyThemeCss never requests a missing one
            this.themeCssStatus[family] = response.headers.get('X-Has-Theme-Css') === '1';
            this.themeCache[family] = await response.json();
            return this.themeCache[family];
        } catch (e) {
            console.error(`Failed to load theme family '${family}':`, e);
            return null;
        }
    },

    apply(family, mode) {
        const themeData = this.themeCache[family];
        if (!themeData) {
            console.error('Theme family not found:', family);
            return;
        }

        // fall back to the other mode if this one doesn't exist
        let effectiveMode = mode;
        if (!themeData[mode]) {
            const alternateMode = mode === 'dark' ? 'light' : 'dark';
            if (themeData[alternateMode]) {
                effectiveMode = alternateMode;
            } else {
                effectiveMode = 'dark';
            }
        }

        const finalTheme = themeData[effectiveMode];
        const root = document.documentElement;

        // base vars first (themes/base.json), the theme overrides them below
        const baseTheme = this.themeCache['base'];
        const baseGroups = baseTheme
            ? ('common' in baseTheme ? [baseTheme.common, baseTheme[effectiveMode]] : [baseTheme])
            : [];
        for (const group of baseGroups) {
            for (const [varName, value] of Object.entries(group || {})) {
                root.style.setProperty(varName, value);
            }
        }

        const fontFam = localStorage.getItem('fontFamily');
        if (fontFam) {
            this.setFont(fontFam);
        }

        const fontSize = localStorage.getItem('fontSize') || 16;
        root.style.setProperty('--font-size-base', `${fontSize}px`);

        const chatWidth = localStorage.getItem('chatContentWidth') || 100;
        root.style.setProperty('--chat-content-width', `${chatWidth}%`);
        
        const messageWidth = localStorage.getItem('messageMaxWidth') || 70;
        root.style.setProperty('--message-max-width', `${messageWidth}%`);

        const fadeEnabled = localStorage.getItem('tokenFadeEnabled') !== 'false';
        const fadeMs = parseInt(localStorage.getItem('tokenFadeMs'), 10);
        root.style.setProperty('--token-fade-duration',
            `${fadeEnabled && !Number.isNaN(fadeMs) ? fadeMs : TOKEN_FADE_DEFAULT_MS}ms`);

        if (finalTheme) {
            for (const [varName, value] of Object.entries(finalTheme)) {
                root.style.setProperty(varName, value);
            }
        }

        if (!(finalTheme && '--button-text' in finalTheme)) {
            // the theme's --button-bg wins over base.json's, same as the cascade
            let buttonBg = [...baseGroups, finalTheme].map(group => group?.['--button-bg']).filter(Boolean).pop();
            // only custom themes use var() here; resolving it costs a style recalc
            if (buttonBg?.includes('var(')) buttonBg = getComputedStyle(root).getPropertyValue('--button-bg').trim();
            const label = this.buttonLabel(buttonBg);
            if (label) root.style.setProperty('--button-text', label);
        }

        const codeThemeLink = document.getElementById('code-theme');
        if (codeThemeLink) {
            codeThemeLink.href = effectiveMode === 'dark'
                ? '/assets/css/code-themes/github-dark.css'
                : '/assets/css/code-themes/github-light.css';
        }

        // theme sidecar css (themes/<family>.css), if any
        this.applyThemeCss(family);

        this.family = family;
        this.mode = effectiveMode;

        localStorage.setItem('themeFamily', family);
        localStorage.setItem('themeMode', effectiveMode);

        window.dispatchEvent(new CustomEvent('theme-changed', {
            detail: { family, mode: effectiveMode }
        }));
    },

    // black or white button label based on the luminance of a --button-bg value (read from the
    // theme data, not computed style, which would force a style recalc inside apply())
    buttonLabel(raw) {
        if (!raw) return null;
        const stops = [];
        for (const m of raw.matchAll(/#([0-9a-f]{3,8})\b|rgba?\(([^)]+)\)/gi)) {
            if (m[1]) {
                let h = m[1];
                if (h.length === 3) h = h.split('').map(c => c + c).join('');
                if (h.length === 8) h = h.slice(0, 6);
                stops.push([0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255));
            } else {
                const parts = m[2].split(',').map(v => parseFloat(v));
                if (parts.length >= 3) stops.push(parts.slice(0, 3).map(v => v / 255));
            }
        }
        if (!stops.length) return null;
        const lin = (c) => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        const avg = stops
            .map(([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b))
            .reduce((a, b) => a + b, 0) / stops.length;
        return avg < 0.40 ? '#fafafa' : '#18181b';
    },

    applyThemeCss(family) {
        const existing = document.getElementById('theme-css');

        // known to have no sidecar css: just make sure nothing is left over
        if (this.themeCssStatus[family] === false) {
            if (existing) existing.remove();
            return;
        }

        if (existing && existing.dataset.themeFamily === family) {
            return; // already applied (e.g. dark/light toggle)
        }
        if (existing) {
            existing.remove();
        }

        const link = document.createElement('link');
        link.id = 'theme-css';
        link.rel = 'stylesheet';
        link.dataset.themeFamily = family;
        link.onload = () => { this.themeCssStatus[family] = true; };
        link.onerror = () => {
            // no sidecar css for this theme: remove tag, don't retry
            this.themeCssStatus[family] = false;
            link.remove();
        };
        link.href = `/themes/${encodeURIComponent(family)}.css`;
        document.head.appendChild(link);
    },

    toggleMode() {
        this.apply(this.family, this.mode === 'dark' ? 'light' : 'dark');
    },

    setFont(font) {
        const root = document.documentElement;
        localStorage.setItem('fontFamily', font);

        if (font && font !== 'default') {
            this.loadLocalFont(font);
            root.style.setProperty('--font-primary', `'${font}', sans-serif`);
        } else {
            root.style.setProperty('--font-primary', "Arial, sans-serif");
        }
    },
    
    setFontSize(size) {
        localStorage.setItem('fontSize', size);

        const root = document.documentElement;
        root.style.setProperty('--font-size-base', `${size}px`);
    },

    loadLocalFonts() {
        const id = 'local-font-faces';
        if (document.getElementById(id)) return;

        const link = document.createElement('link');
        link.id = id;
        link.rel = 'stylesheet';
        link.href = '/assets/fonts/fonts.css';
        document.head.appendChild(link);
    },

    loadLocalFont(fontName) {
        const localFonts = [
            'Inter', 'Roboto', 'Roboto Mono', 'Lato', 'Open Sans',
            'Ubuntu', 'Poppins', 'Montserrat', 'Nunito', 'Source Sans 3',
            'Inconsolata', 'Raleway', 'Quicksand', 'Comfortaa', 'Fredoka',
            'Pacifico', 'Lobster', 'Dancing Script', 'Caveat'
        ];
        if (!localFonts.includes(fontName)) return;
        this.loadLocalFonts();
    },

    // theme families grouped by the word before the first hyphen
    getFamilies() {
        const groups = {};
        const others = [];
        
        for (const theme of this.themeList) {
            const themeInfo = {
                dark: theme.dark,
                light: theme.light
            };
            
            const parts = theme.name.split('-');
            if (parts.length > 1) {
                const groupKey = parts[0].toLowerCase();
                if (!groups[groupKey]) {
                    groups[groupKey] = [];
                }
                groups[groupKey].push({ name: theme.name, ...themeInfo });
            } else {
                others.push({ name: theme.name, ...themeInfo });
            }
        }
        
        others.sort((a, b) => a.name.localeCompare(b.name));
        
        return { groups, others };
    },
    
    getGroupNames() {
        const families = this.getFamilies();
        return Object.keys(families.groups).sort();
    },
    
    getGroupName(groupKey) {
        return groupKey.charAt(0).toUpperCase() + groupKey.slice(1);
    }
}
