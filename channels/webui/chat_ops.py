"""
functions/operations that affect chats
"""

async def op_chat_switch(channel, chat_id, set_focus=True):
    """loads a chat and notifies all clients.

    a running stream is deliberately NOT cancelled: chats can be browsed
    freely mid-stream. sending is locked to the streaming chat by
    ws_manager.start_stream."""
    ws_mgr = channel.websocket_manager

    chat = await channel.chats.get(chat_id)
    if chat is None:
        return False

    if set_focus:
        await channel.chats.set_focus(chat_id)

    ws_mgr.active_chat_id = chat_id
    await ws_mgr.broadcast({"type": "chat_switched", "id": chat_id})

    return True

async def op_chat_new(channel, category="general", title=None, tags=None):
    """creates a chat, switches to it, notifies all clients.
    like op_chat_switch, a running stream in another chat is left alone."""
    ws_mgr = channel.websocket_manager

    kwargs = {"category": category}
    if title:
        kwargs["title"] = title

    chat = await channel.chats.new(**kwargs)
    new_id = chat.get("id")

    if tags:
        chat.data["tags"] = list(tags)
        await chat.save()

    await channel.chats.set_focus(new_id)

    ws_mgr.active_chat_id = new_id

    await ws_mgr.broadcast({"type": "chat_switched", "id": new_id})
    return new_id

async def op_chat_delete(channel, chat_id):
    """deletes a chat and points all clients at whatever is loaded now"""
    await channel.chats.delete(chat_id)

    focused = await channel.chats.get_focused()

    await channel.websocket_manager.broadcast({
        "type": "chat_switched",
        "id": focused.get("id"),
    })
    return True

def validate_category_format(name):
    name = (name or "").strip()

    if not name:
        return "category name cannot be empty", None
    if ":" in name:
        return "':' is reserved for subcategories", None

    return None, name

def validate_category_name(name, chat_store):
    """for explicitly creating a new category"""
    error, name = validate_category_format(name)
    if error:
        return error, None

    existing = [
        (chat.get("category") or "general")
        for chat in chat_store.data
    ]
    if name in existing:
        return f"'{name}' already exists", None

    return None, name

async def op_chat_rename(channel, title, chat_id=None):
    """renames a chat (current chat when no id given), saves, notifies"""
    if chat_id:
        chat = await channel.chats.get(chat_id)
        if chat is None:
            return False
    else:
        chat = await channel.chats.get_focused()

    chat.data["title"] = title
    await chat.save()
    tags = chat.get("tags") or []

    await channel.websocket_manager.broadcast({
        "type": "chat_metadata_updated",
        "title": title,
        "tags": tags,
    })
    return True
