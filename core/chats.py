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

        self._instance_cache = {}

    def _find_index(self, id: str):
        """find index of the chat with that ID"""
        for index, chat in enumerate(self.data):
            if chat.get("id", "") == id.upper():
                return index

        return -1

    async def new(self, title: str = 'New chat', category: str = 'general', metadata: dict = None, temporary=False):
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
            return core.chat.Chat(self.channel, new_chat, temporary_true)

        self.data.append(new_chat)
        self.data.save()

        self._instance_cache[new_id] = core.chat.Chat(self.channel, new_chat)
        return self._instance_cache[new_id]

    # -----------
    # Getters/Setters
    async def get(self, chat_id: str):
        """returns a chat instance holding the data of the target chat ID"""
        # try cache first
        if chat_id in self._instance_cache.keys():
            return self._instance_cache[chat_id]

        # otherwise use a new chat object
        index = self._find_index(chat_id)
        if index < 0:
            return None

        self._instance_cache[chat_id] = core.chat.Chat(self.channel, self.data[index])
        return self._instance_cache[chat_id]
    def get_all(self):
        return self.data

    async def get_focused(self):
        """get the chat that's currently in focus.
        this is an optional helper for channels that use a single-chat-at-a-time approach,
        such as the CLI channel."""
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

