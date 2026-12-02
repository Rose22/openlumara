import core
import os
import msgpack
import ulid
import datetime
import rich

class Chats:
    """holds data pertaining to the chats index"""

    def __init__(self, channel):
        self.channel = channel
        self.path = os.path.join("chats", self.channel.name) # other parts of the framework need this, so yeah

        self.data = core.storage.StorageList(os.path.join(self.path, "index"), "msgpack")

    def _find_index(self, id: str):
        """find index of the chat with that ID"""
        for index, chat in enumerate(self.data):
            if chat.get("id", "").upper() == id.upper():
                return index

        return None

    async def new(self, title: str = 'New chat', category: str = 'general', metadata: dict = None):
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

        self.data.append(new_chat)
        self.data.save()

        self.channel.last_used_chat_id.set(new_id)

        return True

    # -----------
    # Getters/Setters
    async def get(self, chat_id: str):
        """returns a chat instance holding the data of the target chat ID"""
        index = self._find_index(chat_id)
        if index < 0:
            return None

        chat = core.chat.Chat(self.channel, self.data[index])
        return chat
    async def get_last_used(self):
        if not self.channel.last_used_chat_id.get():
            await self.new()

        return await self.get(self.channel.last_used_chat_id.get())
    async def get_all(self):
        return self.data
    # -----------
