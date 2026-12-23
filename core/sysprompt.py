import core
import inspect

# This file puts the system/endprompt methods on the Chat class
# i've split them up into this file because the methods are so huge
# it makes it a pain to navigate through the chat.py file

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

    if core.config.get("core", "enable_channel_prompts"):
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
        active_character = (self.get("metadata") or {}).get("character")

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

# bind the methods onto the Chat class
core.chat.Chat._call_chat_hook = _call_chat_hook
core.chat.Chat.get_system_prompt = get_system_prompt
core.chat.Chat.get_end_prompt = get_end_prompt
