import core


class LegacyChatStore:
    """compatibility facade emulating the old unified Chat class
    (index + current chat in one object) on top of the new
    Chats/Chat split. lives at channel.context.chat.

    remove once every consumer has migrated to channel.chats
    and per-chat Chat instances"""

    def __init__(self, channel):
        self.channel = channel
        self._cached_chat = None

    @property
    def _current(self):
        chat_id = self.channel.last_used_chat_id.get()
        if not chat_id:
            raise Exception("no chat is currently loaded")

        if self._cached_chat is not None and self._cached_chat.get("id") == chat_id:
            return self._cached_chat

        index = self.channel.chats._find_index(chat_id)
        if index is None:
            raise Exception(f"last used chat '{chat_id}' no longer exists")

        self._cached_chat = core.chat.Chat(self.channel, self.channel.chats.data[index])
        return self._cached_chat

    @property
    def data(self):
        return self.channel.chats.data

    @property
    def messages(self):
        return self._current.messages

    @property
    def context(self):
        return self._current.context

    @property
    def current(self):
        return self.channel.chats._find_index(self.channel.last_used_chat_id.get() or "")

    @property
    def _cached_system_prompt(self):
        return self._current._cached_system_prompt

    @_cached_system_prompt.setter
    def _cached_system_prompt(self, value):
        self._current._cached_system_prompt = value

    # ------------------
    # index operations
    # ------------------
    def _find_index(self, id: str):
        return self.channel.chats._find_index(id)

    def get_all(self):
        return self.channel.chats.get_all()

    def get_categories(self):
        return self.channel.chats.get_categories()

    async def search(self, query: str, max_results: int = 100, search_in_content: bool = True):
        return await self.channel.chats.search(query, max_results, search_in_content)

    async def new(self, category: str = "general", title: str = "New chat", metadata: dict = None):
        return await self.channel.chats.new(title=title, category=category, metadata=metadata)

    async def delete(self, id: str):
        return await self.channel.chats.delete(id)

    async def load(self, id: str):
        index = self.channel.chats._find_index(id)
        if index is None:
            raise Exception("tried to load a blank chat id!")

        if self.channel.last_used_chat_id.get().upper() == id.upper():
            return False

        self._cached_chat = core.chat.Chat(self.channel, self.channel.chats.data[index])
        return True

    # ------------------
    # current-chat operations
    # ------------------
    def get(self, key = None, default = None, index = None):
        if index is not None:
            data = self.channel.chats.data[index]
            if key is None:
                return data
            return data.get(key, default)

        return self._current.get(key, default)

    async def set(self, key, value, index = None):
        if index is not None:
            result = self.channel.chats.set(key, value, index)
        else:
            result = await self._current.set(key, value)
            self.channel.chats.data.save()

        return result

    async def clear(self):
        return await self._current.clear()

    async def export(self):
        return await self._current.export()

    async def update_timestamp(self):
        return await self._current.update_timestamp()

    async def record_api_usage(self, num_tokens):
        return await self._current.record_api_usage(num_tokens)

    async def get_system_prompt(self):
        return await self._current.get_system_prompt()

    async def get_end_prompt(self, prevent_recursion=False):
        return await self._current.get_end_prompt(prevent_recursion=prevent_recursion)

    async def group_history(self):
        return await self._current.group_history()


class LegacyChannelContext:
    """compatibility proxy for the old channel.context.
    resolves to the last used chat's Context for every call,
    with channel.context.chat serving the old unified store.

    remove once every consumer has migrated to per-chat
    chat.context and channel.chats"""

    def __init__(self, channel):
        self.channel = channel
        self.chat = LegacyChatStore(channel)

    @property
    def SUMMARIZATION_CUTOFF(self):
        return core.context.Context.SUMMARIZATION_CUTOFF

    @property
    def _ctx(self):
        return self.chat._current.context

    async def get(self, **kwargs):
        return await self._ctx.get(**kwargs)

    async def compress(self):
        return await self._ctx.compress()

    async def is_over_threshold(self):
        return await self._ctx.is_over_threshold()

    async def get_total_tokens(self):
        return await self._ctx.get_total_tokens()

    async def get_size(self):
        return await self._ctx.get_size()

    async def get_latest_summary(self):
        return await self._ctx.get_latest_summary()

    def invalidate_size_cache(self):
        self._ctx.invalidate_size_cache()
