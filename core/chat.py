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

        # caches
        self._cached_system_prompt = None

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
        self.channel.chats.data.save()
    async def clear(self):
        await self.messages.clear()

        # reset stored token usage data
        await self.set("token_usage", 0)
        self.data["token_usage_mark"] = 0

        await self.save()

        for name, module in self.channel.manager.modules.items():
            await module.on_chat_clear()

        return True

    async def group_history(self):
        return await self.channel.turncollector.group_history(await self.messages.get())
    # -----------------

    # -----------------
    # Sending and streaming logic
    async def throw_stream_error(self, chat, error):
        """
        helper method to make throwing errors during a stream consistent
        since it's easy to forget to add an error to context in addition to yielding it..
        """
        # add the error message to context
        await self.messages.add({"role": "assistant", "content": f"Error: {error}"})

        # and pass it on to yield
        return {"type": "error", "content": error}

    async def send(self, message: str, files: list = None, commands_authorized=False, add_to_context=True, **kwargs):
        """sends a message to the AI from within the current channel"""
        
        if self.sending_message:
            await self.queue_steering_message(message, files=files, commands_authorized=commands_authorized)
            return

        # reset push defer flag
        self._chain_idle.clear()
        
        # set send flag
        self.sending_message = True
        
        try:
            result = await self._send_inner(message, files=files, commands_authorized=commands_authorized, add_to_context=add_to_context, **kwargs)

            while self.queued_message is not None:
                queued = self.queued_message
                self.queued_message = None
                result = await self._send_inner(
                    queued.get("content"),
                    files=None,
                    commands_authorized=commands_authorized,
                    add_to_context=add_to_context,
                    tools=self.override_tools,
                    **kwargs
                )

            return result
        finally:
            self._chain_idle.set()
            self.sending_message = False
            if self.queued_message is not None:
                await self.drain_queued_message()

    async def _send_inner(self, message: str, files: list = None, commands_authorized=False, add_to_context=True, **kwargs):
        # preprocessing (API connection logic, command processing, user message module hooks, etc)
        processed = await self._send_preprocess(message, files, commands_authorized)
        match processed["type"]:
            case "cmd_response":
                return self.format_message({"role": "assistant", "content": processed["content"]})
            case "blank":
                return
            case "module_intercept":
                return
            case "error":
                return {"role": "assistant", "content": processed["content"]}

        # request the AI response and add it to context
        try:
            response = await self.manager.API.send(processed["context"], use_tools=(not self.force_disable_tools), tools=self.override_tools, **kwargs)
        # handle any errors
        except core.api.APIError as e:
            self.log("api", e)
            return {"role": "assistant", "content": str(e)}

        # make a copy of the response message and edit it
        assistant_message = dict(response)
        assistant_message["role"] = "assistant"

        tool_calls = assistant_message.get("tool_calls")
        if tool_calls:
            # process() does all the toolcalling, but it also returns the raw toolcall stream for our own use
            final_message = None

            async for sub_token in self.tc_manager.process(
                assistant_message,
                chat=self,
                push=True
            ):
                if sub_token.get("type") == "final":
                    final_message = sub_token.get("content")

            if final_message:
                await self._send_postprocess(final_message)
                return self.format_message(final_message)
            return None

        # postprocessing ( mainly assistant message module hooks, but this can be extended later :) )
        await self._send_postprocess(assistant_message, add_to_context=add_to_context)
        return self.format_message(assistant_message)

    async def send_stream(self, message: str, files: list = None, commands_authorized=False, add_to_context=True, **kwargs):
        """sends a message to the AI from within the current channel, streaming version"""

        if self.sending_message:
            # queue the message as a steering message
            await self.queue_steering_message(message, files=files, commands_authorized=commands_authorized)
            return
            
        # reset push defer flag
        self._chain_idle.clear()
        
        # set send flag
        self.sending_message = True
        
        try:
            async for token in self._send_stream_inner(message, files=files, commands_authorized=commands_authorized, add_to_context=add_to_context, use_tools=(not self.force_disable_tools), tools=self.override_tools, **kwargs):
                yield token

            while self.queued_message is not None:
                queued = self.queued_message
                self.queued_message = None

                async for token in self._send_stream_inner(
                    queued.get("content"),
                    files=None,
                    commands_authorized=commands_authorized,
                    add_to_context=add_to_context,
                    emit_user_message=False,
                    steering_descriptor=self._queued_descriptor(queued),
                    **kwargs
                ):
                    yield token
        finally:
            self._chain_idle.set()
            self.sending_message = False
            if self.queued_message is not None:
                await self.drain_queued_message()

    async def _send_stream_inner(self, message: str, files: list = None, commands_authorized=False, add_to_context=True, emit_user_message=True, steering_descriptor=None, **kwargs):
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

        # preprocessing added the merged message to context,
        # so it is now safe for channel UI's to pop it from their
        # steering queue and resync their view of the chat
        if steering_descriptor is not None:
            yield {"type": "queue_flushed", "content": [steering_descriptor], "end_of_chain": True}

        user_message = processed.get("user_message") #alias for readability

        # yield user message as a special token for display in UI's (because user message can be modified by module hooks)
        if emit_user_message:
            yield {"type": "user_message", "content": user_message}
        
        # estimate tokens used for user message
        user_message_token_estimation = 0
        try:
            user_message_token_estimation = await self.context.get_total_tokens()
        except Exception as e:
            self.log_error("Error while trying to estimate token use", e)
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
            stream = self.manager.API.send_stream(processed.get("context"), **kwargs)
        except Exception as e:
            yield await self.throw_stream_error(f"Error while starting stream: {core.detail_error(e)}")
            return

        try:
            async for token in stream:
                token_type = token.get("type")

                # handle any errors
                if token_type == "error":
                    self.log(self.name, f"Error: {token.get('content')}")

                    # add the content that has been accumulated so far, so that we don't lose incomplete messages
                    assistant_message = self._build_final_assistant_message(final_content, final_reasoning)
                    await chat.messages.add(assistant_message)

                    yield await self.throw_stream_error(chat, token.get("content"))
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
                    toolcall_request = await self.tc_manager._build_recursive_request(token, final_content, final_reasoning)

                    # the AI has decided to call a tool, so now we start the recursive toolcall loop (aka agentic loop)
                    # AI calls tool -> gets response -> decides whether it needs to call more tools -> does so if needed -> gets response -> rinse and repeat
                    async for sub_token in self.tc_manager.process(toolcall_request, chat=self):
                        if sub_token.get("type") == "final":
                            # this is the final message in the recursive toolcalling loop, so we add it to context
                            await chat.messages.add(sub_token.get("content"))

                        yield sub_token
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
                            await chat.record_api_usage(token_usage)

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
            yield await self.throw_stream_error(chat, core.detail_error(e))

        if tool_calls_occurred:
            # if tool calls occurred, tc_manager has already added the final
            # message to context, so we can publish and abort early here
            yield {
                "type": "token_usage",
                "content": await chat.context.get_total_tokens(),
                "source": "API" if fetched_token_usage else "estimation",
            }
            return

        assistant_message = self._build_final_assistant_message(final_content, final_reasoning)
        await self._send_postprocess(assistant_message, add_to_context=add_to_context)

        yield {
            "type": "token_usage",
            "content": await chat.context.get_total_tokens(),
            "source": "API" if fetched_token_usage else "estimation",
        }
    # -----------------
