const _CHAT_ID_QUERY_RE = /[?&]chat_id=/;
const _JSON_HEADERS = { 'Content-Type': 'application/json' };

function currentChatId() {
    try {
        return Alpine.store('chat').selectedChat || null;
    } catch (e) {
        return null;
    }
}

async function simpleApiFetch(url, signal = null) {
    // unwraps the {success, data} envelope; throws data on failure
    const chatId = currentChatId();
    if (chatId && !_CHAT_ID_QUERY_RE.test(url)) {
        url += (url.includes('?') ? '&' : '?') + 'chat_id=' + encodeURIComponent(chatId);
    }
    const raw_data = await(
        await fetch(url, signal ? { signal } : {})
    ).json()

    if (!raw_data.success) {
        throw raw_data.data;
    }

    return raw_data.data;
}
async function simpleApiPost(url, content=null) {
    // unwraps the {success, data} envelope; throws data on failure
    const chatId = currentChatId();
    if (chatId && content && typeof content === 'object' && !Array.isArray(content) && content.chat_id === undefined) {
        content = { ...content, chat_id: chatId };
    }
    if (chatId && content?.chat_id === undefined && !_CHAT_ID_QUERY_RE.test(url)) {
        url += (url.includes('?') ? '&' : '?') + 'chat_id=' + encodeURIComponent(chatId);
    }
    const raw_data = await(
        await fetch(url, {
            method: "POST",
            headers: _JSON_HEADERS,
            body: JSON.stringify(content)
        })
    ).json()

    if (!raw_data.success) {
        throw raw_data.data;
    }

    return raw_data.data;
}

async function simpleSocketSend(data) {
    // every command names its chat explicitly (mirrors what the HTTP
    // helpers do): inject the chat this tab is viewing unless the caller
    // already set one. commands that ignore chat_id simply ignore the field
    let payload = data;
    if (data && typeof data === 'object' && !Array.isArray(data) && data.chat_id === undefined) {
        const chatId = currentChatId();
        if (chatId) payload = { ...data, chat_id: chatId };
    }

    try {
        return window.socket.send(JSON.stringify(payload));
    } catch (e) {
        return false
    }
}
