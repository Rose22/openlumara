
const SHORTCUT_DEFS = [
    {
        id: 'scroll_up', label: 'Scroll chat up',
        description: 'Scroll the message view up by roughly one screen.',
        default: 'PageUp'
    },
    {
        id: 'scroll_down', label: 'Scroll chat down',
        description: 'Scroll the message view down by roughly one screen.',
        default: 'PageDown'
    },
    {
        id: 'prev_turn', label: 'Jump to previous message',
        description: 'Jump to the previous turn in the chat, highlighting it. Loads older turns as needed.',
        default: 'Alt+PageUp'
    },
    {
        id: 'next_turn', label: 'Jump to next message',
        description: 'Jump to the next turn in the chat, highlighting it.',
        default: 'Alt+PageDown'
    },
    {
        id: 'prev_chat', label: 'Previous chat',
        description: 'Switch to the previous chat in the sidebar list.',
        default: 'Alt+ArrowUp'
    },
    {
        id: 'next_chat', label: 'Next chat',
        description: 'Switch to the next chat in the sidebar list.',
        default: 'Alt+ArrowDown'
    },
    {
        id: 'prev_sidebar_tab', label: 'Previous sidebar tab',
        description: 'Switch to the previous tab in the sidebar strip, wrapping around.',
        default: 'Alt+Shift+PageUp'
    },
    {
        id: 'next_sidebar_tab', label: 'Next sidebar tab',
        description: 'Switch to the next tab in the sidebar strip, wrapping around.',
        default: 'Alt+Shift+PageDown'
    },
    {
        id: 'copy_last_assistant', label: 'Copy last reply',
        description: 'Copy the last assistant message to the clipboard.',
        default: 'Ctrl+Shift+Y'
    },
    {
        id: 'regenerate_last_assistant', label: 'Regenerate last reply',
        description: 'Regenerate the last assistant message.',
        default: 'Ctrl+Shift+G'
    },
    {
        id: 'command_palette', label: 'Command palette',
        description: 'Open the command palette, which reaches every action in the interface.',
        default: 'Ctrl+K'
    },
    {
        id: 'global_search', label: 'Global search',
        description: 'Open (or close) the global search dialog.',
        default: 'Ctrl+Space'
    },
    {
        id: 'toggle_sidebar', label: 'Toggle sidebar',
        description: 'Show or hide the sidebar.',
        default: 'Ctrl+B'
    }
];

const BLOCKED_SHORTCUTS = [
    'Ctrl+N', 'Ctrl+W', 'Ctrl+T', 'Ctrl+Shift+N', 'Ctrl+Shift+T',
    'Ctrl+Shift+I', 'Ctrl+Shift+J', 'Ctrl+Shift+C', 'Ctrl+Tab', 'Ctrl+F5',
    'Ctrl+PageUp', 'Ctrl+PageDown'
];

const SHORTCUT_MIGRATIONS = {
    'Ctrl+PageUp': 'Alt+PageUp',
    'Ctrl+PageDown': 'Alt+PageDown'
};

const SHORTCUT_NAMED_KEYS = {
    ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
    PageUp: 'PageUp', PageDown: 'PageDown', Home: 'Home', End: 'End',
    Space: 'Space', Enter: 'Enter', Tab: 'Tab', Escape: 'Escape',
    Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`',
    IntlBackslash: '\\'
};

for (let i = 1; i <= 12; i++) { SHORTCUT_NAMED_KEYS['F' + i] = 'F' + i; }

const BARE_MODIFIER_KEYS = ['Control', 'Alt', 'Shift', 'Meta', 'OS'];
const _BARE_MODIFIER_SET = new Set(BARE_MODIFIER_KEYS);
const _KEY_CODE_RE = /^Key[A-Z]$/;
const _DIGIT_CODE_RE = /^Digit[0-9]$/;
const _NUMPAD_CODE_RE = /^Numpad([0-9])$/;

function shortcutBaseKey(e) {
    const code = e.code || '';

    if (_KEY_CODE_RE.test(code)) return code.slice(3);
    if (_DIGIT_CODE_RE.test(code)) return code.slice(5);
    if (_NUMPAD_CODE_RE.test(code)) return 'Num' + code[6];
    if (SHORTCUT_NAMED_KEYS[code]) return SHORTCUT_NAMED_KEYS[code];

    if (e.key && e.key.length === 1) return e.key.toUpperCase();
    return null;
}

function shortcutFromEvent(e) {
    if (_BARE_MODIFIER_SET.has(e.key)) return null;

    const base = shortcutBaseKey(e);
    if (!base) return null;

    let combo = '';
    if (e.ctrlKey || e.metaKey) combo += 'Ctrl+';
    if (e.altKey) combo += 'Alt+';
    if (e.shiftKey) combo += 'Shift+';

    return combo ? combo + base : base;
}

function normalizeBinding(binding) {
    if (!binding || typeof binding !== 'string') return null;

    const parts = binding.split('+');
    const rawBase = parts.pop();
    if (!rawBase) return null;

    const base = shortcutBaseKey({ code: rawBase === ' ' ? 'Space' : rawBase, key: rawBase });
    if (!base) return null;

    const mods = [];
    for (const mod of parts) {
        const m = mod.toLowerCase();
        if (m === 'ctrl' || m === 'control' || m === 'meta' || m === 'cmd' || m === 'command') {
            if (!mods.includes('Ctrl')) mods.push('Ctrl');
        } else if (m === 'alt' || m === 'option') {
            if (!mods.includes('Alt')) mods.push('Alt');
        } else if (m === 'shift') {
            if (!mods.includes('Shift')) mods.push('Shift');
        } else {
            return null;
        }
    }

    return mods.concat(base).join('+');
}

const _EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

function isEditableElement(el) {
    if (!el || !el.tagName) return false;
    if (el.isContentEditable) return true;
    return _EDITABLE_TAGS.has(el.tagName);
}

const FIELD_EDIT_KEYS = ['Space', 'Enter', 'Tab', 'Backspace', 'Delete'];
const FIELD_EDIT_KEY_SET = new Set(FIELD_EDIT_KEYS);
const _NUM_BINDING_RE = /^Num/;

function isTypingBinding(binding) {
    if (!binding) return false;
    if (binding.includes('+')) return false;  
    if (binding.length === 1) return true;    
    if (_NUM_BINDING_RE.test(binding)) return true;    
    return FIELD_EDIT_KEY_SET.has(binding);
}

function formatBinding(binding) {
    if (!binding) return 'Unbound';
    return binding.split('+').join(' + ');
}
