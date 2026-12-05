import core
import os
import ulid
import datetime

class Chats:
    """holds data pertaining to the chats index"""

    def __init__(self, channel):
        self.channel = channel
        self.path = os.path.join("chats", self.channel.name) # other parts of the framework need this, so yeah

        self.data = core.storage.StorageList(os.path.join(self.path, "index"), "msgpack")

        # caches
        self._instance_cache = {}
        self._search_history_cache = {}

    def _find_index(self, id: str):
        """find index of the chat with that ID"""
        for index, chat in enumerate(self.data):
            if chat.get("id", "") == id:
                return index

        return -1

    async def new(self, title: str = 'New chat', category: str = 'general', metadata: dict = None, temporary=False, custom_id: str = None):
        if custom_id:
            new_id = custom_id
        else:
            # generate a random ID
            new_id = str(ulid.ULID())[-8:] # so it turns out truncating the ULID from the front can lead to identical id's.. yikes

        if metadata is None:
            metadata = {}

        now = datetime.datetime.utcnow().isoformat()

        new_chat = {
            "id": new_id,
            "title": title,
            "category": category,
            "tags": [],
            "token_usage": 0,
            "token_usage_mark": 0,
            "metadata": metadata,
            "created": now,
            "updated": now
        }

        if temporary:
            # just don't store it
            new_chat["id"] = "tmp-"+new_chat["id"]
            return core.chat.Chat(self.channel, new_chat, temporary=True)

        self.data.append(new_chat)
        self.data.save()

        self._instance_cache[new_id] = core.chat.Chat(self.channel, new_chat)

        # set token usage so that it shows the prompt's usage right away when starting a new chat
        await self._instance_cache[new_id].set("token_usage", await self._instance_cache[new_id].context.get_total_tokens())
        return self._instance_cache[new_id]

    async def custom_chat(self, chat_id: str, title: str, category: str = 'general', metadata: dict = {}, temporary: bool = False):
        """creates a new chat with a custom ID, or returns the chat with that ID if it already exists"""
        if not self.channel.supports_custom_chats:
            return await self.get_focused()

        # check if it exists already
        index = self._find_index(chat_id)
        if index >= 0:
            # return it if it's in the cache
            if chat_id in self._instance_cache:
                return self._instance_cache[chat_id]

            # otherwise return a handler to the existing chat
            chat = core.chat.Chat(self.channel, self.data[index])
            self._instance_cache[chat_id] = chat
            return chat

        metadata['custom_chat'] = True

        # otherwise create
        return await self.new(title=title, category=category, metadata=metadata, temporary=temporary, custom_id=chat_id)

    # -----------
    # Getters/Setters
    async def get(self, chat_id: str, custom: bool = False):
        """returns a chat instance holding the data of the target chat ID"""
        # try cache first
        if chat_id in self._instance_cache.keys():
            return self._instance_cache[chat_id]

        # otherwise use a new chat object
        index = self._find_index(chat_id)
        if index < 0:
            if custom:
                return await self.new(custom_id=chat_id)
            return None

        self._instance_cache[chat_id] = core.chat.Chat(self.channel, self.data[index])
        return self._instance_cache[chat_id]
    def get_all(self):
        """returns all chats in the storage, sorted by updated date (most recent first)"""
        sorted_chats = sorted(self.data, key=lambda c: c.get("updated", ""), reverse=True)
        return sorted_chats

    async def get_focused(self):
        """get the chat that's currently in focus.
        this is an optional helper for channels that use a single-chat-at-a-time approach,
        such as the CLI channel."""
        if not core.config.get("core", "auto_resume_chats"):
            chat = await self.new()
            await self.set_focus(chat.get("id"))
            return chat

        focus_id = self.channel.focused_chat_id.get()
        if focus_id:
            chat = await self.get(focus_id)
            if chat:
                return chat

        # create one if it doesn't exist
        return await self.new()
    async def set_focus(self, chat_id: str):
        """sets what chat is currently in focus"""
        if self._find_index(chat_id) < 0:
            return False

        self.channel.focused_chat_id.set(chat_id)
        self.channel.focused_chat_id.save()
        return True

    def get_categories(self):
        collected_categories = []
        for chat in self.data:
            if chat.get("category") not in collected_categories:
                collected_categories.append(chat.get("category"))
        return collected_categories
    # ----------

    # ------------------
    # Data mutators
    async def delete(self, id: str):
        """delete an entire chat"""

        index = self._find_index(id)
        if index < 0:
            return False

        # remove the chat history file
        messages_path = core.get_data_path(os.path.join(
            "chats",
            self.channel.name,
            "history",
            f"{id}.json"
        ))
        try:
            os.remove(messages_path)
        except FileNotFoundError:
            pass

        # and remove it from the index file
        self.data.pop(index)
        self.data.save()

        # and the cache
        if id in self._instance_cache.keys():
            cached = self._instance_cache.pop(id)
            if cached._queue_task:
                cached._queue_task.cancel()

        # remove the stale focus index
        if self.channel.focused_chat_id.get() == id:
            self.channel.focused_chat_id.set("")
            self.channel.focused_chat_id.save()

        return True
    # ------------------

    # ------------------
    # Search/filters etc
    # ------------------
    def _history_text(self, chat_id):
        # reads a chat history file and flattens its message contents into one searchable string,
        # cached per-file by mtime so unchanged histories skip re-reading.
        import json

        path = core.get_data_path(os.path.join(self.path, "history", f"{chat_id}.json"))
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            return ""

        cached = getattr(self, "_search_history_cache", None)
        if cached is None:
            cached = {}
            self._search_history_cache = cached
        if path in cached and cached[path][0] == mtime:
            return cached[path][1]

        try:
            with open(path, 'r', encoding='utf-8') as f:
                messages = json.load(f)
        except Exception:
            return ""

        parts = []
        for message in messages:
            if message.get("role") == "tool":
                continue

            content = message.get("content", "")
            if isinstance(content, list):
                content = " ".join(
                    part.get("text", "")
                    for part in content
                    if isinstance(part, dict) and part.get("type") == "text"
                )

            if isinstance(content, str) and content.strip():
                parts.append(content)

        text = "\n".join(parts)
        cached[path] = (mtime, text)
        return text

    async def search(self, query: str, max_results: int = 100, search_in_content: bool = True):
        """search across all chats for messages matching the query, ranked by core.search (BM25)"""
        if not query or not str(query).strip():
            return []

        entries = []
        metas = {}
        for chat_meta in self.data:
            chat_id = chat_meta.get("id")
            if not chat_id:
                continue

            title = chat_meta.get("title") or ""
            category = chat_meta.get("category") or ""
            text = self._history_text(chat_id) if search_in_content else ""

            if not title and not text:
                continue

            metas[chat_id] = chat_meta
            entries.append({"id": chat_id, "title": title, "category": category, "text": text})

        weights = {"title": 2.0, "category": 1.0}
        if search_in_content:
            weights["text"] = 1.0

        ranked = await core.search.search(entries, query, field_weights=weights, top_n=max_results)

        if not ranked:
            return []

        query_lower = query.strip().lower()
        found_chats = []
        for hit in ranked:
            entry = hit["entry"]
            found = dict(metas[entry["id"]])

            if query_lower and query_lower in (entry.get("title") or "").lower():
                found["title_match"] = True

            if entry.get("text"):
                snippets = core.search.make_snippets(entry["text"], query, max_snippets=3)
                if snippets:
                    found["messages_found"] = len(snippets)
                    found["message_snippets"] = snippets

            found_chats.append(found)

        return found_chats
