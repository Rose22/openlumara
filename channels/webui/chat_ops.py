"""
functions/operations that affect chats
"""

import asyncio
import os

import core

async def op_chat_switch(channel, chat_id, set_focus=True):
    chat = await channel.chats.get(chat_id)
    if chat is None:
        return False

    if set_focus:
        await channel.chats.set_focus(chat_id)

    return True

async def op_chat_new(channel, category="general", title=None, tags=None):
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

    # refreshes other tabs' sidebars without forcing them to switch
    await ws_mgr.broadcast({
        "type": "chat_created",
        "id": new_id,
    })
    return new_id

async def op_chat_delete(channel, chat_id):
    ws_mgr = channel.websocket_manager
    chat = await channel.chats.get(chat_id)
    stream_task = ws_mgr.stream_tasks.get(chat_id)
    queue_task = getattr(chat, "_queue_task", None) if chat is not None else None

    cancel_error = None
    if chat is not None:
        try:
            await channel.manager.API.cancel(owner=chat)
        except asyncio.CancelledError as e:
            cancel_error = e
        except Exception as e:
            channel.log(channel.name, f"error cancelling chat request: {core.detail_error(e)}")
    if stream_task is not None:
        if not stream_task.done():
            stream_task.cancel()
        await asyncio.gather(stream_task, return_exceptions=True)
    if queue_task is not None and queue_task is not asyncio.current_task():
        if not queue_task.done():
            queue_task.cancel()
        await asyncio.gather(queue_task, return_exceptions=True)

    await channel.chats.delete(chat_id)
    await ws_mgr.unregister_stream(chat_id)
    ws_mgr.reset_streams(chat_id)
    ws_mgr.stream_states.pop(chat_id, None)

    ws_mgr.stream_tasks.pop(chat_id, None)
    ws_mgr.stream_indexes.pop(chat_id, None)
    ws_mgr.request_queue.pop(chat_id, None)

    for ask_id, ask in list(ws_mgr.pending_asks.items()):
        if ask.get("chat_id") != chat_id:
            continue
        future = ask.get("future")
        if future is not None and not future.done():
            future.cancel()
        ws_mgr.pending_asks.pop(ask_id, None)

    history_path = core.get_data_path(os.path.join(
        channel.chats.path, "history", f"{chat_id}.json"
    ))
    channel.chats._search_history_cache.pop(history_path, None)

    if channel.focused_chat_id.get() == chat_id:
        recent = channel.chats.get_all()
        if recent:
            await channel.chats.set_focus(recent[0].get("id"))

    await ws_mgr.broadcast({
        "type": "chat_deleted",
        "id": chat_id,
        "streaming_chat_ids": list(ws_mgr.streaming_chat_ids),
    })
    if cancel_error is not None:
        raise cancel_error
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

async def op_chat_rename(channel, title, chat_id):
    """renames a chat by its id, saves, notifies"""
    chat = await channel.chats.get(chat_id) if chat_id else None
    if chat is None:
        return False

    chat.data["title"] = title
    await chat.save()
    tags = chat.get("tags") or []

    await channel.websocket_manager.broadcast({
        "type": "chat_metadata_updated",
        "chat_id": chat.get("id"),
        "title": title,
        "tags": tags,
    })
    return True
