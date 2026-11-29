// -- AI GENERATED CODE (qwen3.8-flash-next) :: (2026-10-25) harness:openlumara status:reviewed
// tools_load view (framework meta-tool, webui-owned). memo/highlight:
// ./shared.js; markup: templates/chat/tool_displays.html.

// args' module_names is the live preview while streaming; response is
// {tools, not_found, disabled}. parameters are too big for a card, so the
// view summarises one line per tool, grouped per requested module.
function toolLoadModules(args) {
    return Array.isArray(args.module_names) ? args.module_names : [];
}

function toolLoadGroups(tool, cacheKey) {
    const resp = toolResponse(tool);
    const tools = Array.isArray(resp?.tools) ? resp.tools : [];
    const groups = [];
    const claimed = new Set();
    // group by REQUESTED module names: prefix-match beats name.split (underscores)
    for (const mod of toolLoadModules(toolArgs(tool, cacheKey))) {
        const prefix = String(mod).toLowerCase() + '_';
        const own = tools.filter(t =>
            typeof t?.name === 'string' &&
            t.name.toLowerCase().startsWith(prefix) && !claimed.has(t.name));
        own.forEach(t => claimed.add(t.name));
        if (own.length) groups.push({module: String(mod), tools: own});
    }
    const rest = tools.filter(t => !claimed.has(t?.name));
    if (rest.length) groups.push({module: 'tools', tools: rest});
    return {
        running: !resp,
        groups,
        notFound: Array.isArray(resp?.not_found) ? resp.not_found : [],
        enabled: Array.isArray(resp?.enabled_modules) ? resp.enabled_modules : [],
        disabled: Array.isArray(resp?.disabled) ? resp.disabled : [],
    };
}

document.addEventListener('alpine:init', () => {
    // -- AI GENERATED CODE (Qwen3.8-Flash-Next) :: (2026-10-01) status:reviewed
    registerToolDisplay({
        match: /^tools_load$/,
        view: 'tools-load'
    });
});
