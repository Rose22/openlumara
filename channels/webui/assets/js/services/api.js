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
    if (chatId && !/[?&]chat_id=/.test(url)) {
        url += (url.includes('?') ? '&' : '?') + 'chat_id=' + encodeURIComponent(chatId);
    }
    raw_data = await(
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
    raw_data = await(
        await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(content)
        })
    ).json()

    if (!raw_data.success) {
        throw raw_data.data;
    }

    return raw_data.data;
}

async function simpleSocketSend(data) {
    try {
        return window.socket.send(JSON.stringify(data));
    } catch (e) {
        return false
    }
}
