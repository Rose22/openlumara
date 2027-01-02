function secretFieldKeyword(title) {
    if (!title) return null;
    const t = title.toLowerCase();
    for (const kw of ['password', 'token', 'key']) {
        if (t.includes(kw)) return kw;
    }
    return null;
}

function isSecretKey(key) {
    if (!key) return false;
    const k = String(key).toLowerCase();
    if (secretFieldKeyword(k)) return true;
    return ['bearer', 'authorization', 'credential'].some(w => k.includes(w));
}
