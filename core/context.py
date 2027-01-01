import core
import json

class Context:
    # special message type (not intended to be added to context) that
    # will cause context.get() to cut off messages before this cutoff point
    SUMMARIZATION_CUTOFF = {"_metadata": {"signal": "SUMMARIZATION_CUTOFF"}}

    def __init__(self, chat):
        self.channel = chat.channel
        self.chat = chat
        self.compressing = False
        self._overflow_warned = False

        # prompt cache invalidation debugging
        self._prompt_cache_state = {}

    async def get(self, system_prompt=True, end_prompt=True, history=True, prevent_recursion=False, trim=True):
        """
        builds the full context window using system prompt + message history + end prompt
        to the API, we send this full context.
        to frontend channels, we send only the message history part of the context (context.chat.messages.get()),
        without the system prompt and without the modifications we do to it such as the endprompt.
        context must ALWAYS follow this strict turn order: system->user->assistant->user->assistant->user->...
        """
        # Configuration
        max_messages = int(core.config.get("api").get("max_messages", 200))
        max_tokens = int(core.config.get("api").get("max_context", 16768))
        system_role = "system" if not self.channel.manager.API.supports_developer_role else "developer"
        dev_role = "developer" if self.channel.manager.API.supports_developer_role else "user"

        # 1. Prepare Components
        system_msg = []
        if system_prompt:
            try:
                content = await self.chat.get_system_prompt()
            except Exception as e:
                self.channel.log_error("Error while getting system prompt", e)

            if content:
                system_msg = [{"role": system_role, "content": content}]

        messages = []
        # set when a summarization cutoff exists so trimming can pin the summary
        summary_ref = None
        if history:
            # Get history from the chat (the full, untrimmed version)
            # create a shallow copy of it by doing a list comprehension
            messages = [dict(msg) for msg in await self.chat.messages.get()]

            # we need to support chat summarization without losing the user-facing end of chat history
            # so that we can cut context without actually losing our logs..

            # so, i'm using a special entry in the messages array that serves as a cutoff point
            # from which to actually return the chat history

            # find the last occurence of it and return only the messages from that point onward
            # keep a reference to the summary message so trimming can never cut past it.
            for i in range(len(messages) - 1, -1, -1):
                if messages[i].get("_metadata", {}).get("signal") == "SUMMARIZATION_CUTOFF":
                    summary_content = messages[i + 1].get("content") if i + 1 < len(messages) else None
                    if isinstance(summary_content, str) and summary_content.strip():
                        summary_ref = {"role": "user", "content": summary_content}
                        messages = [summary_ref] + messages[i + 2:]
                    else:
                        self.channel.log("context", "Broken summarization cutoff detected (summary missing or empty) - ignoring it")
                        messages = messages[i + 2:]
                    break

            # Remove ghost messages and signal messages from history
            messages = [msg for msg in messages if not msg.get("_metadata", {}).get("ghost") and not msg.get("_metadata", {}).get("signal")]

            # Strip invalid assistant messages (those without content or tool calls)
            messages = [
                msg for msg in messages
                if not (msg.get("role") == "assistant" and not msg.get("content") and not msg.get("tool_calls"))
            ]

            # If disabled, remove reasoning from all prior messages
            if not core.config.get("model", "keep_reasoning_in_context"):
                messages = [{k: v for k, v in m.items() if k != "reasoning_content"} for m in messages]

            if core.config.get("model", "only_preserve_reasoning_for_current_agentic_loop"):
                # TODO: i really need to make a more user friendly UI for core settings, that matches the UX of module/channel settings...
                # that name is ridiculous

                # strip reasoning from tool calls prior to the current agentic loop
                loop_idx = self.chat.agentic_loop_start
                messages[:loop_idx] = [
                    {k: v for k, v in m.items() if k != "reasoning_content"}
                    if "tool_calls" in m else m
                    for m in messages[:loop_idx]
                ]

            # Apply max_messages limit to history first
            # prompt-cache optimization: evict in chunks instead of one
            # message per append. 
            EVICT_BLOCK = int(core.config.get("api").get("evict_block", 32))
            if len(messages) > max_messages:
                overflow = len(messages) - max_messages
                drop = ((overflow - 1) // EVICT_BLOCK + 1) * EVICT_BLOCK

                # never cut inside an assistant(tool_calls) -> tool(...) group
                while drop < len(messages) and messages[drop].get("role") == "tool":
                    drop += 1
                if summary_ref is not None:
                    # keep the pinned summary at the front
                    messages = [summary_ref] + messages[drop:]
                else:
                    messages = messages[drop:]

        end_msg = []
        if end_prompt:
            histend = await self.chat.get_end_prompt(prevent_recursion=prevent_recursion)
            if histend:
                end_msg = [{"role": dev_role, "content": histend}]

        # now we inject anything modules want to inject into the user messages
        for message in messages:
            metadata = message.get("_metadata")
            if not metadata:
                continue

            if metadata.get("injection"):
                if message.get("role") == "user":
                    content = message.get("content")
                    if content and isinstance(content, str):
                        message["content"] += f"\n\n{metadata['injection']}"

        # -- AI GENERATED CODE (Qwen4) :: 2027-01-02 harness:openlumara
        # collect image blocks stashed by toolcalls.py on tool messages (the
        # "__image__" convention: tools return {"__image__": {"mime", "base64"}}
        # and get an image_url block, same format as composer uploads). the
        # blocks get attached to the messages below as real image content right
        # after the tool result, so the model actually sees the image instead of
        # a base64 text dump.
        tool_image_blocks = []
        for message in messages:
            metadata = message.get("_metadata")
            if metadata and metadata.get("images"):
                # carry the blocks alongside the message until metadata is
                # stripped, then attach them as real image content.
                # note: messages are shallow copies at this point, so we must
                # not key off object identity - the copies get rebuilt below.
                message["_pending_image_blocks"] = metadata["images"]
        # -- end AI GENERATED CODE

        # remove any non-standard (metadata) fields from the messages
        # so that we can cleanly send it to the API
        # we cant just remove only the _metadata field because old chat history used to use metadata fields
        # straight on the message object itself without containing it into a _metadata array,
        # so we need to be aggressive here
        approved_keys = ["role", "content", "reasoning_content", "tool_calls", "tool_call_id", "function_call", "tool"]
        messages = [{k: v for k, v in msg.items() if k in approved_keys or k == "_pending_image_blocks"} for msg in messages]

        # strip metadata from tool calls
        messages = [
            {
                **msg,
                "tool_calls": [
                    {k: v for k, v in tc.items() if k != "_metadata"} if isinstance(tc, dict) else tc
                    for tc in msg["tool_calls"]
                ]
            }
            if msg.get("tool_calls") else msg
            for msg in messages
        ]

        # remove the content field from a message if its value is None
        cleaned = []
        for msg in messages:
            if msg.get("content") is None:
                if msg.get("role") == "assistant":
                    msg.pop("content", None)
                    cleaned.append(msg)
                else:
                    # user/system/tool messages require the content field according to spec,
                    # but a null value is illegal, so use a blank string instead
                    msg["content"] = ""
                continue
            cleaned.append(msg)
        messages = cleaned

        # -- AI GENERATED CODE (Qwen4) :: 2027-01-02 harness:openlumara
        # attach stashed tool image blocks as real image content. they ride along
        # on the NEXT user-role message after the tool message as extra content
        # blocks (OpenAI-style list content), which every chat completions server
        # accepts for user-role messages. if the tool chain ended without a
        # following user message, append a small user message carrying the
        # images instead - this only happens mid-agentic-loop when the model
        # hasn't responded yet, and the turn-order enforcement below inserts the
        # needed assistant spacer.
        if any("_pending_image_blocks" in msg for msg in messages):
            pending_blocks = None
            pending_index = -1
            for i, msg in enumerate(messages):
                if "_pending_image_blocks" in msg:
                    pending_blocks = msg.pop("_pending_image_blocks")
                    pending_index = i
                    break

            if pending_blocks:
                attached = False
                new_messages = []
                for i, msg in enumerate(messages):
                    new_messages.append(msg)
                    # attach only to a user message that comes AFTER the tool
                    # message carrying the images - never to earlier turns
                    if (
                        pending_blocks is not None
                        and not attached
                        and i > pending_index
                        and msg.get("role") == "user"
                    ):
                        content = msg.get("content")
                        if isinstance(content, str):
                            msg["content"] = [{"type": "text", "text": content}] if content else []
                        elif not isinstance(content, list):
                            msg["content"] = []
                        msg["content"] = list(msg["content"]) + list(pending_blocks)
                        pending_blocks = None
                        attached = True
                if pending_blocks:
                    # tool chain ended with no following user message: the model
                    # will respond to this next, so a user message carrying the
                    # images is valid here (spacer handling is below).
                    new_messages.append({"role": "user", "content": list(pending_blocks)})
                messages = new_messages

        # -- end AI GENERATED CODE

        # enforce correct turn order
        # system -> user -> assistant -> user -> assistant -> ...
        # assistant -> tool -> assistant is VALID (tool use flow)
        # assistant -> assistant is INVALID (needs spacer)
        if messages:
            enforced_messages = []
            for msg in messages:
                if enforced_messages:
                    last_role = enforced_messages[-1].get("role")
                    current_role = msg.get("role")

                    # assistant -> assistant: insert user spacer
                    if last_role == "assistant" and current_role == "assistant":
                        enforced_messages.append({"role": "user", "content": " "})
                    # user -> user: insert assistant spacer
                    elif last_role == "user" and current_role == "user":
                        enforced_messages.append({"role": "assistant", "content": " "})
                    # tool -> user: insert assistant spacer (tool result without assistant response)
                    elif last_role == "tool" and current_role == "user":
                        enforced_messages.append({"role": "assistant", "content": " "})
                    # user -> tool: insert assistant spacer (tool call without tool result)
                    elif last_role == "user" and current_role == "tool":
                        enforced_messages.append({"role": "assistant", "content": " "})

                enforced_messages.append(msg)

            messages = enforced_messages

        # 2. Build and Trim Context
        # We combine them to check the total token count

        # Count tool tokens separately (tools are passed as a separate API parameter, not as messages)
        tool_tokens = 0
        if self.channel.manager.tools:
            tool_tokens = core.tokens.estimate(self.channel.manager.tools)

        # then combine it all
        full_context = system_msg + messages + end_msg
        
        # Calculate current token count (includes tools + context)
        current_tokens = core.tokens.estimate(full_context) + tool_tokens

        # Leave a small buffer (5%) to avoid hitting exact limit
        effective_max_tokens = int(max_tokens * 0.95)
        
        # If we are over the limit, trim the history (the middle part).
        # We don't trim the system prompt or the end prompt as they are essential.
        # Use binary search to find the optimal trim point efficiently.

        # trimming is skipped entirely when trim=False so is_over_threshold() can measure raw fullness.
        if current_tokens > effective_max_tokens and messages and trim:
            keep = [summary_ref] if summary_ref else []
            rest = messages[1:] if summary_ref else messages

            # Binary search: find the minimum number of messages to remove from the front of rest
            lo, hi = 0, len(rest)
            best_trim = len(rest)  # worst case: remove everything after the summary

            while lo <= hi:
                mid = (lo + hi) // 2
                candidate_context = system_msg + keep + rest[mid:] + end_msg
                tokens = tool_tokens + core.tokens.estimate(candidate_context)

                if tokens <= effective_max_tokens:
                    best_trim = mid
                    hi = mid - 1
                else:
                    lo = mid + 1

            messages = keep + rest[best_trim:]
            full_context = system_msg + messages + end_msg
            current_tokens = tool_tokens + core.tokens.estimate(full_context)

        # If we are STILL over the limit even with empty history,
        # the system prompt + end prompt alone exceed the limit, or a single message is too large.
        if trim and current_tokens > max_tokens:
            if not self._overflow_warned:
                self._overflow_warned = True

                await self.chat.push(
                    f"Your system prompt of {current_tokens} tokens somehow exceeds the maximum context size of {max_tokens}! Please set a larger context size. Or disable some modules, disable system prompt insertion across modules, do whatever you can to reduce token size."
                )

            return None

        return full_context

    async def is_over_threshold(self):
        if not core.config.get("model", "automatically_compress_context"):
            return False

        max_tokens = core.config.get("api", "max_context")
        if not max_tokens:
            return False

        threshold = core.config.get("model", "context_compression_threshold")

        used_tokens = await self.get_total_tokens()
        if not used_tokens:
            return False

        used_ratio = used_tokens / max_tokens

        return used_ratio >= threshold

    async def get_latest_summary(self):
        """returns the newest handoff summary in this chat, or None if never compacted"""
        messages = await self.chat.messages.get()
        for i in range(len(messages) - 1, -1, -1):
            if messages[i].get("_metadata", {}).get("signal") == "SUMMARIZATION_CUTOFF":
                if i + 1 < len(messages):
                    return messages[i + 1].get("content")
                return None
        return None

    async def compress(self):
        """compress context using the special summarization cutoff signal (reversible non-destructive compression)"""

        # chat.add() and toolcall_manager.process() both call this function,
        # so this is a guard that prevents compress() from being called recursively
        # where it shouldn't
        if self.compressing:
            return False

        self.compressing = True
        # allow system prompt to be regenerated
        self.chat._cached_system_prompt = None

        # if this chat was compacted before, its summary is merged into rather than re-summarized
        prev_summary = await self.get_latest_summary()

        compress_prompt = """
[SYSTEM INSTRUCTION]
Compress the conversation so far into a handoff summary for a brand-new session with zero other context. A fresh instance reading ONLY this summary must continue seamlessly.

Format (markdown, no preamble, no closing remarks):

1. STATE - 1-3 sentences: what's in flight right now, status, open questions.
2. REQUESTS \u2192 OUTCOMES - one bullet per user request: "request: outcome". Merge similar exchanges into one bullet. Telegraphic style (no full sentences, no articles where droppable).
3. FACTS - only specifics needed to continue: exact quoted values (paths, names, IDs, commands, dates, error strings), decisions, preferences learned THIS session. Omit anything already inferable from the system prompt.
4. TOOLS - only calls whose results still matter for continuing: "tool(args-key): result". Omit routine/obsolete calls entirely.
5. NEXT - explicit remaining actions as imperative bullets. Write "none" if done.

Hard rules:
- Brevity beats completeness EXCEPT for exact values (paths, IDs, names, quotes) - those must be verbatim.
- Target: smallest summary that loses no actionable information. If a detail wouldn't change what you do next, cut it.
- No filler ("the user asked whether...", "it was decided that..."). Use fragments.
- NEVER restate identity, memories, tools, scheduler, or anything from the system prompt.
- Never invent or guess details not present in the history.
- No meta-commentary about summarizing. Output the summary only.
""".strip()

        # merge the previous summary with the new one
        # by repeating the summary in the request,
        # since some models won't be good at seeing the previous summary at
        # the very start of context
        if prev_summary:
            compress_prompt += (
                "\n\nPREVIOUS HANDOFF SUMMARY\n"
                "This conversation was compacted before. Your previous handoff summary is quoted below. Merge it into your output:\n"
                "- Move finished NEXT items into REQUESTS -> OUTCOMES.\n"
                "- Replace STATE with the current status based on the newest messages.\n"
                "- Carry over all FACTS and exact values (paths, IDs, names, quotes) unless a newer message contradicts them.\n"
                "- Delete entries invalidated by newer messages.\n"
                "Output ONE unified summary in the same format - never a diff, never mention this section.\n\n"
                '"""\n' + prev_summary + '\n"""'
            )

        # get the user's latest request and pin it in the compaction request
        active_request = None
        for msg in reversed(await self.chat.messages.get()):
            meta = msg.get("_metadata", {})
            if msg.get("role") == "user" and not meta.get("is_cmd") and not meta.get("signal") and not meta.get("ghost"):
                active_request = self.channel._extract_content(msg)
                break

        if active_request:
            compress_prompt += f'\n\nThe user\'s active request is the message below. Before the numbered sections, output a line "ACTIVE USER REQUEST:" followed by this message quoted verbatim. Do NOT paraphrase it.\n"""\n{active_request}\n"""'

        try:
            compress_context = await self.chat.context.get(end_prompt=False)
            if compress_context is None:
                return False

            # request the stream
            stream = self.channel.manager.API.send_stream(
                compress_context + [{"role": "user", "content": compress_prompt}],
                owner=self.chat
            )

            # send the stream into the current channel
            response = await self.chat.push_stream(stream, use_tools=False)

            # validate the result
            if not response or not isinstance(response.get("content"), str) or not response.get("content").strip():
                # if the AI somehow decided not to output any final content,
                # we first fall back to the reasoning. and if we can't do that...
                # the compaction has basically failed
                reasoning = response.get("reasoning_content")
                if reasoning and reasoning.strip():
                    response["content"] = reasoning
                else:
                    return False

            # add special cutoff message that gets handled by the context manager
            await self.chat.messages.add(self.chat.context.SUMMARIZATION_CUTOFF)

            # add AI's summarization
            await self.chat.messages.add(response)

            # the cached API measurement no longer reflects reality after
            # compression (context shrank), so invalidate it until the next one lands
            self.chat.data["token_usage"] = 0
            self.chat.data["token_usage_mark"] = 0

            return response
        except Exception as e:
            self.channel.log_error("Compression failed", e)
            return False
        finally:
            self.compressing = False

    async def get_total_tokens(self):
        """returns the total amount of tokens taken up by the prompt + the tools array.
        the API's reported count is the single source of truth; estimation is only
        used when no API figure exists, or for messages added after it was measured."""
        api_base = int(self.chat.data.get("token_usage", 0))
        mark = int(self.chat.data.get("token_usage_mark", 0))

        if api_base > 0 and mark > 0:
            messages = await self.chat.messages.get()
            if mark <= len(messages):
                # estimate only what came in after the API measured, on top of the real number
                delta = 0
                if len(messages) > mark:
                    # strip _metadata since it's never sent to the API and would inflate the estimate
                    delta = core.tokens.estimate([{k: v for k, v in m.items() if k != "_metadata"} for m in messages[mark:]])
                return api_base + delta

        # no API data available (fresh chat, or an API that doesn't report usage): estimate
        context = await self.get()
        if not context:
            return 0
        num_tokens = core.tokens.estimate(context)

        # add the total token count of the tools array
        if self.channel.manager.tools:
            num_tokens += core.tokens.estimate(self.channel.manager.tools)

        return num_tokens

    async def get_size(self):
        """basically just a fancy display of current token use, used by the `/status` command, and can optionally be used by other parts of the framework"""
        max_context = int(core.config.get("api", "max_context"))

        full = await self.get()
        if not full:
            full = []

        # determine whether the system prompt and end prompt parts exist within the built context,
        # so we can slice the full context into system + history + end parts
        try:
            system_present = bool(await self.chat.get_system_prompt())
        except Exception:
            system_present = False
        histend = await self.chat.get_end_prompt(prevent_recursion=True)

        sys_msgs = full[:1] if (system_present and full) else []
        end_msgs = full[-1:] if (histend and len(full) > len(sys_msgs)) else []
        hist_msgs = full[len(sys_msgs): len(full) - len(end_msgs)]

        # now we count the tokens for each part of the context
        sysprompt_size_tokens = core.tokens.estimate(sys_msgs)
        sysprompt_size_words = core.tokens.estimate(sys_msgs, count_words=True)
        histend_size_tokens = core.tokens.estimate(end_msgs) if end_msgs else 0
        histend_size_words = core.tokens.estimate(end_msgs, count_words=True) if end_msgs else 0
        tool_array_size_tokens = core.tokens.estimate(self.channel.manager.tools or [])
        tool_array_size_words = core.tokens.estimate(self.channel.manager.tools or [], count_words=True)
        message_hist_size_words = core.tokens.estimate(hist_msgs, count_words=True)

        # get amount of tools active
        tools_amount = len(self.channel.manager.tools or [])

        combined_size_words = tool_array_size_words + sysprompt_size_words + message_hist_size_words + histend_size_words

        api_base = int(self.chat.data.get("token_usage", 0))
        mark = int(self.chat.data.get("token_usage_mark", 0))
        if api_base > 0 and mark > 0:
            token_usage = await self.get_total_tokens()
        else:
            token_usage = core.tokens.estimate(full) + tool_array_size_tokens

        pct_full = round((token_usage / max_context) * 100)

        # count how often this chat has been compacted, based on the number of
        # summarization cutoff markers
        compaction_count = 0
        try:
            for msg in await self.chat.messages.get():
                if msg.get("_metadata", {}).get("signal") == "SUMMARIZATION_CUTOFF":
                    compaction_count += 1
        except Exception:
            pass

        message_hist_size_tokens = max(token_usage - sysprompt_size_tokens - histend_size_tokens - tool_array_size_tokens, 0)

        size = {
            "max_context": max_context,
            "total_tokens": token_usage,
            "percent_full": pct_full,
            "compaction_count": compaction_count,
            "total_words": combined_size_words,
            "system_prompt": {"tokens": sysprompt_size_tokens, "words": sysprompt_size_words},
            "tools": {"active": tools_amount, "tokens": tool_array_size_tokens, "words": tool_array_size_words},
            "message_history": {"tokens": message_hist_size_tokens, "words": message_hist_size_words},
            "end_prompt": {"tokens": histend_size_tokens, "words": histend_size_words}
        }

        return size