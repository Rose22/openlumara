import core
import datetime
import inspect

class Chat:
    def __init__(self, channel, chat_data):
        self.channel = channel
        self.data = chat_data
        self.messages = core.messages.Messages(channel, self)

        # each chat has its own Context instance
        self.context = core.context.Context(self)

        # keep track of the most recently used chat
        self.channel.last_used_chat_id.set(self.data.get("id"))
        self.channel.last_used_chat_id.save()

        # caches
        self._cached_system_prompt = None
        self._grouped_history_cache = None
        self._size_cache = {}

        # flags
        self.using_api_token_data = False

    # --------------
    # Getters/Setters
    def get(self, key = None, default = None):
        # get the chat's requested value
        if key in self.data.keys():
            return self.data[key]
        else:
            return default
    async def set(self, key, value, index = None):
        if key in self.data.keys():
            self.data[key] = value
            return True
        
        raise Exception(f"{key} is not a valid chat property")
    # -------------

    async def update_timestamp(self):
        now = datetime.datetime.utcnow().isoformat()
        self.data["updated"] = now
        self.channel.chats.data.save()
    async def record_api_usage(self, num_tokens):
        """caches the API's real prompt token count as the single source of truth,
        along with a mark of how many messages were included in that measurement"""
        self.data["token_usage"] = num_tokens
        try:
            self.data["token_usage_mark"] = len(await self.messages.get())
        except Exception:
            self.data["token_usage_mark"] = 0

        self.using_api_token_data = True
        self._size_cache = {"key": None, "size": None}

        self.channel.chats.data.save()

    async def _call_chat_hook(self, hook_func, module):
        """calls something like on_system_prompt() with optional
        support for a chat parameter, so that ones that dont need it
        dont have to define it"""

        if "chat" in inspect.signature(hook_func).parameters:
            return await hook_func(self)
        return await hook_func()

    async def get_system_prompt(self):
        if self._cached_system_prompt:
            # freeze system prompt on chat start,
            # so that the system prompt can never be modified by toolcalls
            # and the changed system prompt will only apply in a new chat
            return self._cached_system_prompt
        
        if self.channel.manager.pure_mode:
            return ""

        system_prompt = []

        active_character = None
        if self.channel:
            active_character = self.get("metadata").get("character")

        # automatically insert system prompts returned by modules (such as memory)
        sysprompt_top = []
        sysprompt_middle = []
        sysprompt_bottom = []

        chan_prompt = await self._call_chat_hook(self.channel.on_system_prompt, self.channel)
        if chan_prompt:
            sysprompt_top.append(f"# Current channel: {self.channel.name}\n{chan_prompt}")

        for module_name, module in self.channel.manager.modules.items():
            if not core.config.get("model").get("use_tools", False) and module_name not in core.modules.nonagentic:
                # skip most prompts if tools are turned off
                continue

            if module_name in self.channel.manager.broken_modules:
                continue

            char_modules_exempt = ["characters"]
            if (
                self.channel.manager.modules.get("writing_style") and
                self.channel.manager.modules.get("characters") and
                self.channel.manager.modules["characters"].config.get("use_writing_style")
            ):
                char_modules_exempt.append("writing_style")

            characters_mod = self.channel.manager.modules.get("characters")
            if characters_mod:
                for enabled_module in (characters_mod.config.get("enabled_modules") or []):
                    enabled_name = str(enabled_module).strip().lower()
                    if enabled_name and enabled_name not in char_modules_exempt:
                        char_modules_exempt.append(enabled_name)

            if active_character and module_name not in char_modules_exempt and "characters" in self.channel.manager.modules.keys():
                # if a character is currently active, display ONLY the character system prompt
                char_mode = self.channel.manager.modules["characters"].character_mode(active_character)

                if char_mode != "Assistant":
                    continue

            try:
                module_sysprompt = await self._call_chat_hook(module.on_system_prompt, module)
            except Exception as e:
                self.channel.log("module error", f"{module_name}: in on_system_prompt(): {core.detail_error(e)}")
                self.channel.manager.broken_modules.append(module_name)
                continue

            if module_sysprompt and (module_name not in core.config.get("modules").get("disabled_prompts", [])):
                # default to module name
                sysprompt_header = ' '.join(module_name.split('_')).capitalize()
                if hasattr(module, "header") and module.header:
                    # but allow overriding the header
                    sysprompt_header = module.header
                prompt_chunk = f"# {sysprompt_header}\n{str(module_sysprompt).strip()}"

                if module_name in ("agent_framework_awareness", "identity", "memory", "writing_style"):
                    sysprompt_top.append(prompt_chunk)
                elif module_name in ("time", "system"):
                    sysprompt_bottom.append(prompt_chunk)
                else:
                    sysprompt_middle.append(prompt_chunk)

        system_prompt = sysprompt_top+sysprompt_middle+sysprompt_bottom

        if system_prompt:
            sysprompt_str = "\n\n".join(system_prompt)
            self._cached_system_prompt = sysprompt_str
            
            return sysprompt_str
        else:
            return ""

    async def get_end_prompt(self, prevent_recursion=False):
        # only run if the manager has a channel reference
        if not self.channel:
            return None
        
        # don't return endprompt if characters module is active
        active_character = None
        if self.channel:
            active_character = self.get("metadata").get("character")

        # automatically insert system prompts returned by modules (such as memory)
        histend_prompt = []
        for module_name, module in self.channel.manager.modules.items():
            if module_name in self.channel.manager.broken_modules:
                continue

            # if a character is active, use only the character module's endprompt
            if active_character and module_name != "characters":
                continue

            if prevent_recursion and module_name == "token_threshold":
                # if we try to count the system prompt's tokens from the function that counts tokens.. we get recursion
                continue

            if not core.config.get("model").get("use_tools", False) and module_name not in core.modules.nonagentic:
                # skip most prompts if tools are turned off
                continue

            try:
                module_sysprompt = await self._call_chat_hook(module.on_end_prompt, module)
            except Exception as e:
                self.channel.log("module error", f"{module_name}: in on_end_prompt(): {core.detail_error(e)}")
                self.channel.manager.broken_modules.append(module_name)
                continue

            if module_sysprompt:
                sysprompt_header = ' '.join(module_name.split('_')).capitalize()
                if hasattr(module, "header") and module.header:
                    # but allow overriding the header
                    sysprompt_header = module.header
                prompt_chunk = f"# {sysprompt_header}\n{str(module_sysprompt).strip()}"
                histend_prompt.append(prompt_chunk)

        if histend_prompt:
            return "\n\n".join(histend_prompt)
        else:
            return ""

    async def group_history(self):
        messages = self.messages

        if messages.revision is None:
            return await self.channel.turncollector.group_history(await messages.get())

        cache = self._grouped_history_cache

        if (cache is not None and cache["turns"] is not None
                and cache["revision"] == messages.revision
                and messages.mutated_below is None):
            return cache["turns"]

        data = await messages.get()
        turns = None

        if (cache is not None and cache["turns"] is not None
                and messages.mutated_below is None and len(data) >= cache["count"]):
            if cache["turns"] and cache["turns"][-1]["role"] == "assistant":
                boundary = cache["turns"][-1]["first_message_index"]
                prefix = cache["turns"][:-1]
            else:
                boundary = cache["count"]
                prefix = cache["turns"]

            tail = await self.channel.turncollector.group_history(data[boundary:], offset=boundary)
            turns = prefix + tail

        if turns is None:
            turns = await self.channel.turncollector.group_history(data)

        messages.mutated_below = None
        self._grouped_history_cache = {"revision": messages.revision, "turns": turns, "count": len(data)}
        return turns

