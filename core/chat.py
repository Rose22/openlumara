import core
import datetime
import inspect
import asyncio
import traceback

class Chat:
    def __init__(self, channel, chat_data, temporary=False):
        self.channel = channel
        self.data = chat_data
        self.messages = core.messages.Messages(channel, self, temporary=temporary)

        # each chat has its own Context instance
        self.context = core.context.Context(self)

        # -- caches
        self._cached_system_prompt = None

        # -- state flags
        # temporary chats dont save to disk
        self.temporary = temporary

        self.sending_message = False
        self.force_disable_tools = False
        self.override_tools = None
        self._chain_idle = asyncio.Event()
        self._chain_idle.set()

        # makes sure only one request can be sent at a time per chat
        self._send_lock = asyncio.Lock()

        # start the "push queue" which handles messages that are pushed to chats without
        # the user first sending a message. this is what powers announcements and the like
        self.push_queue = asyncio.Queue()
        self._queue_task = None

        # used to track whether to preserve reasoning
        # for only the current "agentic turn"
        # (so that reasoning from older toolcalls can be discarded)
        self.agentic_loop_start = -1

    # --------------
    # Getters/Setters
    def get(self, key = None, default = None):
        if key is None:
            return self.data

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
    # --------------

    # ---------------
    # Cache shenamanigans
    async def update_timestamp(self):
        now = datetime.datetime.utcnow().isoformat()
        self.data["updated"] = now
        await self.save()
    async def record_api_usage(self, num_tokens):
        """caches the API's real prompt token count as the single source of truth,
        along with a mark of how many messages were included in that measurement"""
        self.data["token_usage"] = num_tokens
        try:
            self.data["token_usage_mark"] = len(await self.messages.get())
        except Exception:
            self.data["token_usage_mark"] = 0

        await self.save()
    # ----------------

    # ----------------
    # Mutations
    async def save(self):
        if self.temporary:
            return False
        return self.channel.chats.data.save()
    async def clear(self):
        await self.messages.clear()

        # reset stored token usage data
        await self.set("token_usage", 0)
        self.data["token_usage_mark"] = 0

        await self.save()

        for name, module in self.channel.manager.modules.items():
            await module.on_chat_clear(self)

        return True

    async def group_history(self):
        return await self.channel.turncollector.group_history(await self.messages.get())
    # -----------------

    # -----------------
    # Sending and streaming logic
    async def throw_stream_error(self, error):
        """
        helper method to make throwing errors during a stream consistent
        since it's easy to forget to add an error to context in addition to yielding it..
        """
        # add the error message to context
        await self.messages.add({"role": "assistant", "content": f"Error: {error}"})

        # and pass it on to yield
        return {"type": "error", "content": error}

    def _build_final_assistant_message(self, final_content = None, final_reasoning = None):
        # python has a bug where, if you pass a default value in the function definition,
        # all calls to the function then share the reference to that value,
        # which, well, pollutes future calls...

        if final_content is None:
            final_content = []
        if final_reasoning is None:
            final_reasoning = []

        assistant_message = {
            "role": "assistant",
            "content": "".join(final_content)
        }

        if final_reasoning:
            assistant_message["reasoning_content"] = "".join(final_reasoning)

        return assistant_message

    async def _send_preprocess(self, message: str, files: list = None, commands_authorized = False):
        """
        internal helper function so that send() and send_stream()
        both use many of the same code paths and i don't have to keep maintaining each one individually
        """
        await self.channel._set_as_active_channel()
        user_message = message

        self.context._overflow_warned = False

        # sometimes legacy parts of the openlumara framework still send dicts.
        # that is not supposed to happen, and i need to find the code that does it
        # so, TODO: find the legacy code that calls channel.send()/send_stream() with dicts
        # but for now.. to avoid breaking everything, i'll convert
        if isinstance(user_message, dict):
            user_message = user_message.get("content", "")

        if isinstance(user_message, str):
            # process any commands
            is_cmd = user_message.strip().lower().startswith(
                core.config.get("core", "cmd_prefix").strip().lower()
            )

            if is_cmd:
                try:
                    cmd_response = await self.channel.commands.process_input(self, user_message, authorized=commands_authorized)
                except Exception as e:
                    self.channel.log(self.channel.name, f"Error while executing command: {core.detail_error(e)}")
                    # no need to add a message to context here, as process_input() already does that
                    return {"type": "error", "content": str(core.detail_error(e))}

                if cmd_response:
                    # process_input already adds to context
                    return {"type": "cmd_response", "content": str(cmd_response), "is_cmd": True}
                else:
                    return {"type": "blank"}

            # apply any on_user_message() hooks
            for module_name, module in self.channel.manager.modules.items():
                if hasattr(module, "on_user_message"):
                    try:
                        if asyncio.iscoroutinefunction(module.on_user_message):
                            usr_msg_result = await module.on_user_message(user_message)
                        else:
                            usr_msg_result = module.on_user_message(user_message)
                    except Exception as e:
                        self.channel.log("module error", f"{module_name}: in on_user_message(): {core.detail_error(e)}")

                    if usr_msg_result is False:
                        await self.messages.add({"role": "user", "content": user_message})
                        return {"type": "module_intercept"}
                    elif usr_msg_result is not None:
                        user_message = usr_msg_result

        # apply multimodal content if applicable
        user_message_processed = await core.processors.process_multimodal(self.channel, message=user_message, files=files)

        # and add the user's message to context
        add_success = await self.messages.add(user_message_processed)
        if not add_success:
            return {"type": "error", "content": "Unknown error while adding user message to context"}

        # mark the start of the current agentic loop
        self.agentic_loop_start = len(await self.messages.get()) - 1

        # reconnect if needed
        try:
            await self.channel.manager.API.attempt_connect()
        except core.api.APIError as e:
            return {"type": "error", "content": str(e)}

        # build the context window
        context = await self.context.get(system_prompt=True, end_prompt=True)

        # and return the results for use in send() and send_stream()
        return {"type": "ready", "user_message": user_message_processed.get("content"), "context": context}

    async def _send_postprocess(self, assistant_message, add_to_context=True):
        if add_to_context:
            await self.messages.add(assistant_message)

        # run module event hooks
        for module_name, module in self.channel.manager.modules.items():
            if hasattr(module, "on_assistant_message"):
                try:
                    if asyncio.iscoroutinefunction(module.on_assistant_message):
                        await module.on_assistant_message(assistant_message.get("content", ""))
                    else:
                        module.on_assistant_message(assistant_message.get("content", ""))
                except Exception as e:
                    self.channel.log("module error", f"{module_name}: in on_assistant_message(): {core.detail_error(e)}")

    async def send(self, message: str, files: list = None, commands_authorized=False, add_to_context=True, interrupt=False, **kwargs):
        """sends a message to the AI from within the current channel"""
        if self.sending_message and interrupt:
            drained = await self.abort()
            if not drained:
                return

        # let interrupt-style commands like /stop bypass the queue
        if isinstance(message, str):
            _, cmd_name, _ = await self.channel.commands._extract_cmd(message)
            if cmd_name and cmd_name.lower().strip() in self.channel.commands.INTERRUPT_COMMANDS:
                return await self._send_inner(message, files=files, commands_authorized=commands_authorized, add_to_context=add_to_context, **kwargs)

        # if interrupt is off, queue the message if another one is still being streamed.
        # a real wait is registered with the api queue so channels can show
        # the queued label; a free lock skips registration entirely
        api = self.channel.manager.API
        wait_handle = None
        if self._send_lock.locked():
            wait_handle = core.api.APIHandle(owner=self)
            wait_handle.task = asyncio.current_task()
            api.register_chat_wait(wait_handle)
        try:
            await self._send_lock.acquire()
        except BaseException:
            if wait_handle is not None:
                api.unregister_chat_wait(wait_handle)
            raise
        if wait_handle is not None:
            api.unregister_chat_wait(wait_handle)
        try:
            if wait_handle is not None and wait_handle.cancelled:
                return
            self._chain_idle.clear()
            self.sending_message = True
            try:
                return await self._send_inner(message, files=files, commands_authorized=commands_authorized, add_to_context=add_to_context, **kwargs)
            finally:
                self._chain_idle.set()
                self.sending_message = False
        finally:
            self._send_lock.release()
        

    async def _send_inner(self, message: str, files: list = None, commands_authorized=False, add_to_context=True, **kwargs):
        # preprocessing (API connection logic, command processing, user message module hooks, etc)
        processed = await self._send_preprocess(message, files, commands_authorized)
        match processed["type"]:
            case "cmd_response":
                return self.channel.format_message({"role": "assistant", "content": processed["content"]})
            case "blank":
                return
            case "module_intercept":
                return
            case "error":
                return {"role": "assistant", "content": processed["content"]}

        # request the AI response and add it to context
        try:
            response = await self.channel.manager.API.send(processed["context"], use_tools=(not self.force_disable_tools), tools=self.override_tools, owner=self, **kwargs)
        # handle any errors
        except core.api.APIError as e:
            self.channel.log("api", e)
            return {"role": "assistant", "content": str(e)}

        # make a copy of the response message and edit it
        assistant_message = dict(response)
        assistant_message["role"] = "assistant"

        tool_calls = assistant_message.get("tool_calls")
        if tool_calls:
            # process() does all the toolcalling, but it also returns the raw toolcall stream for our own use
            final_message = None

            async for sub_token in self.channel.tc_manager.process(
                assistant_message,
                chat=self,
                push=True
            ):
                if sub_token.get("type") == "final":
                    final_message = sub_token.get("content")

            if final_message:
                await self._send_postprocess(final_message)
                return self.channel.format_message(final_message)
            return None

        # postprocessing ( mainly assistant message module hooks, but this can be extended later :) )
        await self._send_postprocess(assistant_message, add_to_context=add_to_context)
        return self.channel.format_message(assistant_message)

    async def _handle_streaming_toolcalls(self, token, prior_content=None, prior_reasoning=None):
        final_content = list(prior_content) if prior_content else []
        final_reasoning = list(prior_reasoning) if prior_reasoning else []

        toolcall_request = await self.channel.tc_manager._build_recursive_request(token, final_content, final_reasoning)

        # the AI has decided to call a tool, so now we start the recursive toolcall loop (aka agentic loop)
        # AI calls tool -> gets response -> decides whether it needs to call more tools -> does so if needed -> gets response -> rinse and repeat
        async for sub_token in self.channel.tc_manager.process(toolcall_request, chat=self):
            if sub_token.get("type") == "final":
                # this is the final message in the recursive toolcalling loop, so we add it to context
                await self.messages.add(sub_token.get("content"))

            yield sub_token

    async def send_stream(self, message: str, files: list = None, commands_authorized=False, add_to_context=True, interrupt=False, **kwargs):
        """sends a message to the AI from within the current channel, streaming version"""
        if self.sending_message and interrupt:
            drained = await self.abort()
            if not drained:
                return

        # let interrupt-style commands like /stop bypass the queue
        if isinstance(message, str):
            _, cmd_name, _ = await self.channel.commands._extract_cmd(message)
            if cmd_name and cmd_name.lower().strip() in self.channel.commands.INTERRUPT_COMMANDS:
                async for token in self._send_stream_inner(message, files=files, commands_authorized=commands_authorized, add_to_context=add_to_context, **kwargs):
                    yield token
                return

        # if interrupt is off, queue the message if another one is still being streamed
        api = self.channel.manager.API
        wait_handle = None
        if self._send_lock.locked():
            wait_handle = core.api.APIHandle(owner=self)
            wait_handle.task = asyncio.current_task()
            api.register_chat_wait(wait_handle)
        try:
            await self._send_lock.acquire()
        except BaseException:
            if wait_handle is not None:
                api.unregister_chat_wait(wait_handle)
            raise
        if wait_handle is not None:
            api.unregister_chat_wait(wait_handle)

        # reset push defer flag
        self._chain_idle.clear()
        
        # set send flag
        self.sending_message = True
        
        try:
            if wait_handle is not None and wait_handle.cancelled:
                return
            async for token in self._send_stream_inner(message, files=files, commands_authorized=commands_authorized, add_to_context=add_to_context, use_tools=(not self.force_disable_tools), tools=self.override_tools, **kwargs):
                yield token
        finally:
            self.sending_message = False
            self._chain_idle.set()
            self._send_lock.release()

    async def _send_stream_inner(self, message: str, files: list = None, commands_authorized=False, add_to_context=True, emit_user_message=True, **kwargs):
        yield {"type": "user_message_pending", "content": message}

        # preprocessing (API connection logic, command processing, user message module hooks, etc)
        # this also adds the user's message to context, so we don't need to do that in this function
        processed = await self._send_preprocess(message, files, commands_authorized)

        match processed["type"]:
            case "cmd_response":
                # immediately yield both the user message and the command response, so that they both display
                yield {"type": "user_message", "content": message, "is_cmd": True}
                yield {"type": "content", "content": processed["content"], "is_cmd": True}
                return
            case "blank":
                yield {"type": "content", "content": "BLANK"}
                return
            case "module_intercept":
                # let modules intercept messages, stopping the rest of the chain and doing whatever with the contents of the message
                # in on_user_message()
                return
            case "error":
                # immediately yield the user message
                yield {"type": "user_message", "content": message, "is_cmd": True}
                yield await self.throw_stream_error(processed["content"])
                return

        user_message = processed.get("user_message") #alias for readability

        # yield user message as a special token for display in UI's (because user message can be modified by module hooks)
        if emit_user_message:
            yield {"type": "user_message", "content": user_message}
        
        # estimate tokens used for user message
        user_message_token_estimation = 0
        try:
            user_message_token_estimation = await self.context.get_total_tokens()
        except Exception as e:
            self.channel.log_error("Error while trying to estimate token use", e)
            yield await self.throw_stream_error(f"Error while trying to estimate token use: {core.detail_error(e)}")
            return

        # yield so it updates throughout all channels that display token count
        yield {"type": "token_usage", "content": user_message_token_estimation, "source": "estimation"}

        final_content = []
        final_reasoning = []
        tc_response = None
        tool_calls_occurred = False
        fetched_token_usage = False

        # and stream the response to the caller of this method
        try:
            stream = self.channel.manager.API.send_stream(processed.get("context"), owner=self, **kwargs)
            self._stream_task = asyncio.current_task()
        except Exception as e:
            yield await self.throw_stream_error(f"Error while starting stream: {core.detail_error(e)}")
            return

        try:
            async for token in stream:
                token_type = token.get("type")

                # handle any errors
                if token_type == "error":
                    self.channel.log(self.channel.name, f"Error: {token.get('content')}")

                    # add the content that has been accumulated so far, so that we don't lose incomplete messages
                    assistant_message = self._build_final_assistant_message(final_content, final_reasoning)
                    await self.messages.add(assistant_message)

                    yield await self.throw_stream_error(token.get("content"))
                    return

                # always yield the token to the caller
                yield token

                if token_type == "content":
                    # this is a normal piece of streamed text
                    final_content.append(token.get("content"))
                elif token_type == "reasoning":
                    final_reasoning.append(token.get("content"))
                elif token_type == "tool_call_delta":
                    # yay toolcall arg streaming!
                    pass
                elif token_type == "tool_calls":
                    tool_calls_occurred = True
                    async for subtoken in self._handle_streaming_toolcalls(token, final_content, final_reasoning):
                        yield subtoken
                elif token_type == "tool":
                    # this is a toolcall response.. we only need to yield it
                    pass
                elif token_type == "token_usage":
                    # this is the final token usage count, usually emitted at the end of the stream
                    token_usage = token.get("content")
                    if isinstance(token_usage, int):
                        if token_usage > 0:
                            # cache the API's reported token usage
                            # all context measurement methods will then use it from this point on
                            await self.record_api_usage(token_usage)

                            fetched_token_usage = True
        except asyncio.CancelledError:
            # if the stream is cancelled at this level, we need to handle the accumulated content in a special way

            if tool_calls_occurred:
                # since at this point, tc_manager.process() has added a bunch of messages with content, reasoning, and toolcalls and their responses to context
                # tc_manager.process() takes care of it, finalizing the last message and adding it to context
                # so we just abort
                return
            else:
                # otherwise, we actually want the normal assistant message adding path to be taken
                pass
        except Exception as e:
            yield await self.throw_stream_error(core.detail_error(e))

        if tool_calls_occurred:
            # if tool calls occurred, tc_manager has already added the final
            # message to context, so we can publish and abort early here
            yield {
                "type": "token_usage",
                "content": await self.context.get_total_tokens(),
                "source": "API" if fetched_token_usage else "estimation",
            }
            return

        assistant_message = self._build_final_assistant_message(final_content, final_reasoning)
        await self._send_postprocess(assistant_message, add_to_context=add_to_context)

        yield {
            "type": "token_usage",
            "content": await self.context.get_total_tokens(),
            "source": "API" if fetched_token_usage else "estimation",
        }

    async def abort(self, timeout: float = 10):
        api = self.channel.manager.API
        await api.cancel(owner=self)

        if not self.sending_message:
            return True

        try:
            await asyncio.wait_for(self._chain_idle.wait(), timeout=timeout)
            return True
        except asyncio.TimeoutError:
            self.channel.log(self.channel.name, "abort: chat did not drain in time")
            return False
    # -----------------

    # -----------------
    async def _push_consumer(self):
        """Consumes messages from the queue and triggers on_push sequentially"""
        while not getattr(self, "_shutting_down", False):
            got = False

            try:
                # wait with pushing messages into the channel until the turn is complete
                message, defer, add_to_chat = await self.push_queue.get()
                got = True
                if defer and add_to_chat:
                    await self._chain_idle.wait()
                    # add to context only after the gate opens, so the message
                    # lands strictly after the assistant's final message
                    await self.messages.add(message)

                await self.channel.on_push(self, self.channel.format_message(message))
            except asyncio.CancelledError:
                break
            except Exception as e:
                # Always log full traceback for easier debugging
                self.channel.log(self.name, traceback.format_exc())
                self.channel.log(self.name, f"error in message consumer: {str(e)}")
                await asyncio.sleep(0.5)
            finally:
                if got:
                    self.push_queue.task_done()

    # Pushing / announcements / notifications
    async def push(self, message, add_to_chat=True, defer=True):
        """push a message to the push queue, which will instantly display it in the current chat"""

        # if a channel explicitely states it does not support notifications, 
        # override add_to_chat
        if not self.channel.supports_notifications:
            add_to_chat = bool(True)

        # message can be either a str or a dict.
        # if dict, just use it as-is
        # otherwise, turn it into an openAI message dict
        if not isinstance(message, dict):
            message = {"role": "assistant", "content": str(message)}

        # start the push queue if not already started
        if self._queue_task is None or self._queue_task.done():
            self._queue_task = asyncio.create_task(self._push_consumer())

        # deferred messages are added to context by _push_consumer() once the
        # turn is done, so they can't end up between the toolcall chain and
        # the final message
        if not defer and add_to_chat:
            await self.messages.add(message)

        await self.push_queue.put((message, defer, add_to_chat))

    async def accumulate_stream(self, stream, content, reasoning, use_tools=True):
        """this is used to collect the tokens from a stream so they can be returned as a final message object"""
        toolcall_final = None

        async for token in stream:
            token_type = token.get("type")
            if token_type == "content":
                content.append(token.get("content"))
            elif token_type == "reasoning":
                reasoning.append(token.get("content"))
            elif token_type == "tool_call_delta":
                pass
            elif token_type == "tool_calls":
                if not use_tools:
                    continue

                yield token
                async for subtoken in self._handle_streaming_toolcalls(token, content, reasoning):
                    if subtoken.get("type") == "final":
                        toolcall_final = subtoken.get("content")
                    yield subtoken
            elif token_type == "tool":
                pass
            yield token

        if toolcall_final:
            if toolcall_final.get("reasoning_content"):
                reasoning.append(toolcall_final["reasoning_content"])
            if toolcall_final.get("content"):
                content.append(toolcall_final["content"])

    async def push_stream(self, stream, use_tools=False):
        """
        call this from any channel in order to send a stream into the channel without needing the user's input
        for example: self.push_stream(self.send_stream('blah'))

        the channel's overridable on_stream() method will then take the pushed stream and loop through its tokens
        (if it is defined)

        returns the final message as a chat completions message object that
        can be used however you wish
        """
        content = []
        reasoning = []

        # this is just a wrapper that accumulates the tokens,
        # so call the real event callback
        await self.channel.on_stream(self, self.accumulate_stream(stream, content, reasoning, use_tools=use_tools))

        msg = {"role": "assistant"}
        if reasoning:
            msg["reasoning_content"] = "".join(reasoning)
        if content:
            msg["content"] = "".join(content)

        return msg
    # -----------------------------------

    # -----------------
    # Data stuff
    async def export(self):
        """exports the current chat to a file"""

        turns = await self.group_history()

        turn_export = []
        for turn in turns:
            turn_lines = []
            turn_lines.append(f"--- {turn.get('role')} ---")

            # extract content
            items = []
            for message in turn.get("messages"):
                role = message.get("role")
                content = message.get("content")
                toolcalls = message.get("tool_calls")

                # handle content
                if content and role != "tool" and not toolcalls:
                    if isinstance(content, str):
                        items.append(('content', content.strip()))
                    elif isinstance(content, list):
                        for part in content:
                            if part.get("type") == "text":
                                items.append(('content', part.get('text').strip()))
                
                # handle toolcalls
                if toolcalls:
                    for toolcall in toolcalls:
                        items.append(('tool', self.channel.tc_manager.display_call(toolcall)))

            # group items by type
            blocks = []
            current_block_type = None
            current_block_items = []

            for item_type, item_content in items:
                if item_type != current_block_type:
                    # Type changed, save previous block
                    if current_block_items:
                        blocks.append(current_block_items)
                    current_block_type = item_type
                    current_block_items = []
                current_block_items.append(item_content)
            
            # don't forget the last block
            if current_block_items:
                blocks.append(current_block_items)

            # join blocks with double newlines, items within blocks with single newlines
            formatted_blocks = ["\n".join(block) for block in blocks]
            turn_lines.append("\n\n".join(formatted_blocks))

            turn_export.append("\n".join(turn_lines))

        return "\n\n".join(turn_export)
    # -----------------
