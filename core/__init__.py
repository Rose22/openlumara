import os

version = 1.0

firstrun = False
quiet = False
debug = False
debug_stream = False
proceed_migration = False

from core.functions import *
import core.exceptions

user_module_path = core.get_path("user_modules", sandbox=False)
if not os.path.exists(user_module_path):
    os.makedirs(user_module_path, exist_ok=True)

user_channel_path = core.get_path("user_channels", sandbox=False)
if not os.path.exists(user_channel_path):
    os.makedirs(user_channel_path, exist_ok=True)

# wtf tiktoken?! apparentely you don't work offline... might need to switch off it ASAP
# cache_dir = core.get_path(".tiktoken_cache")
# os.makedirs(cache_dir, exist_ok=True)
# os.environ["TIKTOKEN_CACHE_DIR"] = cache_dir

import core.config
import core.storage
import core.search
import core.module
import core.commands
import core.tokens
import core.context
import core.context_debug
import core.tool_loader
import core.toolcalls
import core.messages
import core.chats

import core.chat
# the sysprompt.py file contains the system prompt-related methods
# they get auto bound on import
# they were so huge that i wanted to split them into a seperate file because
# it made the code a pain to navigate through
import core.sysprompt

import core.processors
import core.turns
import core.channel

import core.modules
import core.module_manager
import core.http_sse
import core.api

# handle first run
firstrun_path = core.get_data_path("firstrun")
if not os.path.exists(firstrun_path):
    firstrun = True
    with open(firstrun_path, 'w', encoding="utf-8") as f:
        f.write("")

import core.manager
