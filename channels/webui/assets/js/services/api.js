async function simpleApiFetch(url, signal = null) {
    // unwraps the {success, data} envelope; throws data on failure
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
