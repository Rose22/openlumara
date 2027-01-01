import core
import json
import json_repair
import asyncio
import copy
import inspect

# -- AI GENERATED CODE (Qwen4) :: 2027-01-02 harness:openlumara
# lets tools hand image data to the model instead of dumping base64 as text.
# a tool returns {"__image__": {"mime": ..., "base64": ..., "filename"?: ..., "label"?, "note"?}}
# the image payload is converted into a standard image_url content block (the same
# format core.processors.process_multimodal produces for composer uploads) and
# stashed on the tool message so core.context.Context.get() can splice it into
# the built context right after the tool result. tools can now actually show the
# model what they read, and base64-as-text no longer overflows the context window.
def extract_image_blocks(func_response):
    """pulls image payloads out of a tool result.
    returns (clean_response, image_blocks) where image_blocks is None if the
    tool did not use the __image__ convention."""
    if not isinstance(func_response, dict):
        return func_response, None

    payload = func_response.get("__image__")
    if not isinstance(payload, dict):
        return func_response, None

    mime = payload.get("mime") or "application/octet-stream"
    b64 = payload.get("base64")
    if not isinstance(b64, str) or not b64:
        return func_response, None

    clean = dict(func_response)
    clean.pop("__image__", None)

    label = payload.get("filename") or payload.get("label")
    stub = "image data handed to the model directly"
    if label:
        stub += f" for {label}"
    stub += f" ({mime})."
    note = payload.get("note")
    if note:
        stub += f" {note}"
    clean["content"] = stub

    block = {
        "type": "image_url",
        "image_url": {"url": f"data:{mime};base64,{b64}"},
    }
    return clean, [block]
# -- end AI GENERATED CODE


class ToolcallManager:
    def __init__(self, channel):
        self.channel = channel

    def display_call(self, tool_data):
        """format a toolcalling response into a nice string for display to the user"""

        try:
            if 'function' in tool_data:
                func_name = tool_data['function'].get('name', 'unknown')
                raw_args = tool_data['function'].get('arguments', '{}')
            else:
                return "\U0001f527 Calling tool..."

            if isinstance(raw_args, str):
                try:
                    args_dict = json_repair.loads(raw_args)
                except Exception:
                    args_dict = {}
            elif isinstance(raw_args, dict):
                args_dict = raw_args
            else:
                args_dict = {}

            arg_strs = []
            for key, value in args_dict.items():
                value_str = str(value)
                if len(value_str) > 30:
                    value_str = value_str[:30] + ".."
                value_str = value_str.replace('"', "'")
                arg_strs.append(f'{key}="{value_str}"')

            return f"\U0001f527 {func_name}({', '.join(arg_strs)})"
        except Exception as e:
            self.channel.log("toolcall", f"Error formatting tool call: {e}")
            return "\U0001f527 Calling tool..."

    def _repair_tool_calls(self, tool_calls):
        repaired_tool_calls = []
        for tool_call in tool_calls:
            raw_args = tool_call['function']['arguments']

            if isinstance(raw_args, dict):
                modified_args = raw_args
            elif isinstance(raw_args, str):
                try:
                    modified_args = json_repair.loads(raw_args)
                except Exception as e:
                    self.channel.log("error", f"JSON repair failed: {e}")
                    modified_args = {}
            else:
                self.channel.log("error", f"unexpected arguments type: {type(raw_args)}")
                modified_args = {}

            if not isinstance(modified_args, dict):
                self.channel.log("error", f"Arguments not a dict: {modified_args}")
                modified_args = {}

            tool_call['function']['arguments'] = json.dumps(modified_args)
            repaired_tool_calls.append(tool_call)
        return repaired_tool_calls

    async def _repair_toolcall_token(self, token):
        repaired_tool_calls = []
        tool_calls = token.get("tool_calls")

        if tool_calls:
            repaired_tool_calls = self._repair_tool_calls(copy.deepcopy(tool_calls))
            repaired_token = token.copy()
            repaired_token["tool_calls"] = repaired_tool_calls
            return repaired_token
        else:
            return token

    async def _build_recursive_request(self, token, final_content="", final_reasoning=""):
        repaired_token = await self._repair_toolcall_token(token)

        toolcall_request = {"role": "assistant"}
        if final_content:
            toolcall_request["content"] = "".join(final_content)
        if final_reasoning:
            toolcall_request["reasoning_content"] = "".join(final_reasoning)

        toolcall_request["tool_calls"] = repaired_token.get("tool_calls")

        return toolcall_request

    async def process(self, assistant_message, chat=None, context=None, push=False):
        """
        process tool calls from an API response..
        assistant_content is the "normal" non-toolcall content, the text that the AI wants to say that's not toolcalls
        """

        # this is, once again, a very badly documented thing in openAI's chat completions docs
        # and so i had to use a ton of AI assistance to get this to work well
        # if you ask me, this stuff should be handled in inference servers like llamacpp,
        # NOT by the frontends, because this is just reinventing the wheel..
        # like why do **i** need to repair the json? that should be the server's responsibility...
        # whatever. we deal with it as best we can here

        # fix broken JSON and convert things where needed
        if not assistant_message.get("tool_calls"):
            return

        repaired_tool_calls = self._repair_tool_calls(assistant_message["tool_calls"])

        # target either the channel's context or a custom context array
        if context is None:
            if chat is None:
                raise Exception("what do you think you're doing")

            raw_add = chat.messages.add
        else:
            raw_add = context.append

        async def ctx_add(msg, _fn=raw_add):
            result = _fn(msg)
            if inspect.isawaitable(result):
                await result
            return result

        # add it to context
        await ctx_add(assistant_message)

        # push if needed
        if push:
            # dont defer, so that it shows up mid-toolcall-chain
            await chat.push(assistant_message, defer=False)

        timeout_val = float(core.config.get("core", "tool_timeout", default=10.0))
        tool_loader = self.channel.tool_loader

        # execute each tool and add their responses
        for tool_call_dict in repaired_tool_calls:
            # a cancel that arrives mid-batch must not
            # fire the remaining tools first.
            if self.channel.manager.API.is_cancelled(chat):
                return

            tool_name = tool_call_dict['function']['name']
            tool_args = json_repair.loads(tool_call_dict['function']['arguments'])

            # check for meta tools (like tools_load) if dynamic tool loading is enabled
            dynamic_loading = core.config.get("model", "dynamic_tool_loading", default=True)
            if tool_name in tool_loader.meta_tool_names:
                if chat.override_tools and dynamic_loading:
                    rejected_msg = json.dumps({
                        "content": "Tool loading is unavailable right now: only a fixed set of tools is accessible.",
                        "status": "error"
                    })
                    await ctx_add({
                        "role": "tool",
                        "tool_call_id": tool_call_dict['id'],
                        "content": rejected_msg
                    })
                    yield {"type": "tool", "tool_call_id": tool_call_dict['id'], "content": rejected_msg}
                    continue
                if not dynamic_loading:
                    rejected_msg = json.dumps({
                        "content": "Dynamic tool loading is disabled. The meta tool (tools_load) is not available. You have access to all available tools without needing to load them.",
                        "status": "error"
                    })
                    await ctx_add({
                        "role": "tool",
                        "tool_call_id": tool_call_dict['id'],
                        "content": rejected_msg
                    })
                    yield {"type": "tool", "tool_call_id": tool_call_dict['id'], "content": rejected_msg}
                    continue
                func_callable = tool_loader.get_meta_callable(tool_name)
                make_result = lambda msg, success=False: {"status": "success" if success else "error", "content": msg}
                # fall through to shared execution block
            else:
                # scan each module to see if one of them contains the requested tool
                module_instance = None
                method_name = None

                if tool_name in self.channel.tool_loader.catalog:
                    entry = self.channel.tool_loader.catalog[tool_name]
                    module_instance = self.channel.manager.modules.get(entry["module"])
                    if module_instance is not None:
                        method_name = entry["method"]

                if module_instance is None or method_name is None:
                    # no matching module found
                    self.channel.log("toolcall", f"tried to call tool {tool_name} but couldn't find it")

                    if not dynamic_loading:
                        rejected_msg = json.dumps({
                            "content": f"Tool named {tool_name} does not exist.",
                            "status": "error"
                        })
                    else:
                        rejected_msg = json.dumps({
                            "content": f"No tool named {tool_name} exists. Use tools_load with the module name to load that module's tools.",
                            "status": "error"
                        })

                    await ctx_add({
                        "role": "tool",
                        "tool_call_id": tool_call_dict['id'],
                        "content": rejected_msg
                    })
                    yield {"type": "tool", "tool_call_id": tool_call_dict['id'], "content": rejected_msg}
                    continue

                # check for disabled tools and block calls to them
                if method_name in module_instance.disabled_tools:
                    rejected_msg = json.dumps({"content": "That tool has been disabled by the user.", "status": "error"})
                    await ctx_add({
                        "role": "tool",
                        "tool_call_id": tool_call_dict['id'],
                        "content": rejected_msg
                    })
                    yield {"type": "tool", "tool_call_id": tool_call_dict['id'], "content": rejected_msg}
                    continue

                # check if tool is loaded
                if chat.override_tools:
                    loaded_names = [t["function"]["name"] for t in chat.override_tools]
                else:
                    loaded_names = self.channel.manager.tool_names
                if tool_name not in loaded_names:
                    if not dynamic_loading:
                        rejected_msg = json.dumps({
                            "content": f"Tool {tool_name} is not available. This tool may be disabled or unavailable.",
                            "status": "error"
                        })
                    else:
                        rejected_msg = json.dumps({
                            "content": f"Tool {tool_name} is not loaded. Load it first by calling tools_load with module_names=[\"{tool_name.split('_')[0]}\"], then call it again.",
                            "status": "error"
                        })

                    await ctx_add({
                        "role": "tool",
                        "tool_call_id": tool_call_dict['id'],
                        "content": rejected_msg
                    })

                    yield {"type": "tool", "tool_call_id": tool_call_dict['id'], "content": rejected_msg}
                    continue

                func_callable = getattr(module_instance, method_name)

            # execute the tool function/method
            tool_call_str = self.display_call(tool_call_dict)
            self.channel.log("toolcall", tool_call_str)

            func_response = None
            try:
                if "chat" in inspect.signature(func_callable).parameters:
                    # chat is a reserved param
                    # remove it so that it doesn't get passed to the AI as a parameter to fill in
                    tool_args.pop("chat", None)

                    async def _run_tool():
                        # but pass it on to the tool anyway
                        return await func_callable(chat=chat, **tool_args)
                else:
                    async def _run_tool():
                        return await func_callable(**tool_args)

                tool_task = asyncio.create_task(_run_tool())
                if not getattr(func_callable, "_bypass_timeout", False):
                    func_response = await asyncio.wait_for(tool_task, timeout=timeout_val)
                else:
                    func_response = await tool_task

            except asyncio.TimeoutError as e:
                # actually cancel the running task so it doesn't continue in the background
                tool_task.cancel()
                try:
                    await tool_task
                except asyncio.CancelledError:
                    pass
                err_msg = core.detail_error(e) if core.debug else str(e)

                # For meta tools, we don't have module_instance.result(), so format manually
                if tool_name in tool_loader.meta_tool_names:
                    func_response = {"status": "error", "content": f"Tool timed out after {timeout_val}s"}
                else:
                    func_response = module_instance.result(f"Tool timed out after {timeout_val}s", success=False)

                self.channel.log("toolcall", func_response.get("content"))
            except Exception as e:
                err_msg = core.detail_error(e) if core.debug else str(e)

                if tool_name in tool_loader.meta_tool_names:
                    func_response = {"status": "error", "content": f"Error while executing tool: {err_msg}"}
                else:
                    func_response = module_instance.result(f"Error while executing tool: {err_msg}", success=False)

                self.channel.log("toolcall", func_response.get("content"))

            # -- AI GENERATED CODE (Qwen4) :: 2027-01-02 harness:openlumara
            # tools may return {"__image__": {"mime", "base64"}} to hand image
            # data to the model properly instead of base64-as-text overflow.
            # the payload becomes an image_url block, stashed on the tool
            # message so context.get() can splice it into the built context
            # after the tool result. the tool message itself keeps a short
            # text stub.
            image_blocks = None
            try:
                func_response, image_blocks = extract_image_blocks(func_response)
            except Exception as e:
                self.channel.log("toolcall", f"image extraction failed: {core.detail_error(e)}")

            try:
                func_response_str = None
                if isinstance(func_response, str):
                    func_response_str = func_response
                else:
                    func_response_str = json.dumps(func_response)
            except Exception as e:
                await ctx_add({"role": "tool", "tool_call_id": tool_call_dict['id'], "content": f"Tool failed to execute. Reason: {core.detail_error(e)}"})
                yield {"type": "tool", "tool_call_id": tool_call_dict['id'], "content": f"Tool failed to execute. Reason: {core.detail_error(e)}"}
                continue

            tool_response = {
                "role": "tool",
                "tool_call_id": tool_call_dict['id'],
                "content": func_response_str
            }

            # -- AI GENERATED CODE (Qwen4) :: 2027-01-02 harness:openlumara
            if image_blocks:
                # ride along on the tool message's metadata.
                # context.get() strips _metadata before sending to the API,
                # and attaches the blocks as image content right after this
                # tool message in the built context.
                tool_response["_metadata"] = {"images": image_blocks}

            yield {"type": "tool", "tool_call_id": tool_call_dict['id'], "content": func_response_str}
            await ctx_add(tool_response)

        if self.channel.manager.API.is_cancelled(chat):
            await chat.push("toolcalling chain cancelled", defer=False)
            return

        final_content = []
        final_reasoning = []
        had_recursive_call = False

        reasoning_push_buffer = ""

        # this is the point where it's safe to auto-compact
        if await chat.context.is_over_threshold():
            await chat.context.compress()

        try:
            async for token in self.channel.manager.API.send_stream(
                (context if context else await chat.context.get(system_prompt=True, end_prompt=False)),
                use_tools=(not chat.force_disable_tools),
                # override_tools is None if there are no overrides, which triggers
                # the fallback which just uses the global tools list in manager
                tools=chat.override_tools,
                owner=chat
            ):
                token_type = token.get("type")

                if token_type == "error":
                    yield await chat.throw_stream_error(token.get("content"))
                    return

                if token_type == "content":
                    final_content.append(token.get("content"))
                    yield token
                elif token_type == "reasoning":
                    final_reasoning.append(token.get("content"))
                    yield token
                elif token_type in ["tool_call_delta", "tool", "tool_calls", "prompt_progress", "timings", "model_load_progress"]:
                    yield token
                elif token_type == "token_usage":
                    # report token usage during recursive toolcalls
                    usage = token.get("content")
                    if token.get("source") == "API" and usage > 0:
                        await chat.record_api_usage(usage)
                    yield token

                if token_type == "tool_calls":
                    # re-calculate current token use and yield it
                    yield {"type": "token_usage", "content": await chat.context.get_total_tokens(), "source": "estimation"}

                    had_recursive_call = True
                    toolcall_request = await self._build_recursive_request(token, final_content, final_reasoning)

                    async for sub_token in self.process(
                        toolcall_request,
                        push=push,
                        chat=chat,
                        context=context
                    ):
                        yield sub_token

            # if we're finally out of the recursive call loop (so, this was the last toolcall)
            # we return the final message for the caller (usually the channel) to do stuff with
            if not had_recursive_call and (final_content or final_reasoning):
                final_msg = {"role": "assistant", "content": "".join(final_content)}
                if final_reasoning:
                    final_msg["reasoning_content"] = "".join(final_reasoning)

                yield {"type": "final", "content": final_msg}

        except asyncio.CancelledError:
            # cancellation during recursive toolcalling, so we just take the content/reasoning accumulated so far and add it to context
            if final_content or final_reasoning:
                final_msg = {"role": "assistant", "content": "".join(final_content)}
                if final_reasoning:
                    final_msg["reasoning_content"] = "".join(final_reasoning)

                await ctx_add(final_msg)
        except Exception as e:
            self.channel.log_error(f"Error while handling tool calls", e)
            await chat.push(
                f"Error while handling tool calls: {e}",
                defer=False
            )