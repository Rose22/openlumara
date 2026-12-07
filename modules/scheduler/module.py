import datetime
import asyncio
import core
import channels.webui.api as webui
import ulid
import re


class Scheduler(core.module.Module):
    """Lets your AI perform actions on your behalf at specified times! Supports recurring actions."""

    category = "core"

    settings = {
        "notification_channel": {
            "type": "select",
            "default": "webui",
            "description": "Which channel to send notifications to by default",
            "options": {name: f"Send notifications via {name}" for name in core.config.get('channels', 'enabled')}
        },
        "insert_system_prompt": {
            "description": "Whether to insert a list of all currently scheduled jobs in the system prompt. This will make your AI aware of upcoming scheduled jobs at all times!",
            "default": True
        },
        "prompt_strategy": {
            "type": "select",
            "default": "system prompt + instruction",
            "options": {
                "system prompt + instruction": "Sends the system prompt and the scheduled instruction, without chat history. Token-efficient, but may induce prompt reprocessing due to context switching. Also the safest option security-wise: a scheduled job can never react based on prompt-injected content from your chat history.",
                "full context": "Sends the entire context window + the scheduled instruction. This makes many API's use the prompt cache to prevent reprocessing, but it will also send your entire history along with the scheduled instructions, which is a lot of tokens. Security note: anything injected into your chat history (hostile webpages, documents, etc.) travels along into every scheduled job and could influence it - please prefer 'system prompt + instruction' unless you really need the history.",
                "instruction only": "The most token-efficient option. sends only the scheduled instruction. Drastically reduces token use and cost, but may induce prompt reprocessing due to context switching."
            }
        },
        "allow_recurring_jobs": True
    }

    async def on_ready(self, *args, **kwargs):
        """Initialize storage, start dispatcher, and schedule existing jobs."""
        self.schedule = core.storage.StorageList("schedule", type="json")

        # Event used to signal the dispatcher that the schedule has changed
        self._reschedule_event = asyncio.Event()

        # The single dispatcher task
        self._dispatcher_task = asyncio.create_task(self._dispatcher_loop())

        if self.config.get("insert_system_prompt"):
           self.disabled_tools.append("list_jobs") 

    async def on_unload(self, *args, **kwargs):
        """Clean up the dispatcher task on module unload."""
        if hasattr(self, '_dispatcher_task') and self._dispatcher_task:
            self._dispatcher_task.cancel()
            try:
                await self._dispatcher_task
            except asyncio.CancelledError:
                pass

    # ---------------------------------------------------------
    # Dispatcher (Single Task Architecture)
    # ---------------------------------------------------------

    async def _dispatcher_loop(self):
        """Single loop that sleeps until the next job is due, then executes it."""
        while True:
            try:
                next_job, delay = self._get_next_due_job()

                if next_job is None:
                    # No jobs scheduled; wait for a signal that the schedule changed
                    self._reschedule_event.clear()
                    await self._reschedule_event.wait()
                    self._reschedule_event.clear()
                    continue

                if delay <= 0:
                    # Job is overdue — handle it
                    job_id = next_job.get("id")
                    idx = self._get_index(job_id)
                    if idx == -1:
                        continue

                    job = self.schedule[idx]

                    if job.get("recurring"):
                        # Advance recurring job to future without executing missed instances
                        self._advance_recurring_to_future(job)
                        self.log("scheduler", f"advanced missed recurring job {job_id} to next future time")
                    else:
                        # Overdue one-time job: execute immediately
                        await self._job_wrapper(job)
                    continue

                # Wait until the job is due or until the schedule changes
                self._reschedule_event.clear()
                try:
                    await asyncio.wait_for(
                        self._reschedule_event.wait(),
                        timeout=delay
                    )
                    # Event was set — schedule changed, restart loop
                    self._reschedule_event.clear()
                    continue
                except asyncio.TimeoutError:
                    # Timer expired — time to execute the job
                    pass

                # Re-fetch job from storage (might have been edited/removed)
                job_id = next_job.get("id")
                idx = self._get_index(job_id)
                if idx == -1:
                    continue

                job = self.schedule[idx]
                await self._job_wrapper(job)

            except asyncio.CancelledError:
                raise
            except Exception as e:
                self.log_error("[SCHEDULER] error in dispatcher loop", e)
                # Brief sleep to avoid tight error loops
                await asyncio.sleep(5)

    def _get_next_due_job(self):
        """
        Returns (job_dict, delay_seconds) for the job with the earliest trigger_time.
        Returns (None, None) if no jobs are scheduled.
        """
        now = datetime.datetime.now()
        earliest_job = None
        earliest_delay = None

        for job in self.schedule:
            try:
                trigger_time = datetime.datetime.fromisoformat(job.get("trigger_time", ""))
            except (ValueError, TypeError):
                continue

            delay = (trigger_time - now).total_seconds()

            if earliest_delay is None or delay < earliest_delay:
                earliest_delay = delay
                earliest_job = job

        return earliest_job, earliest_delay

    def _signal_reschedule(self):
        """Signal the dispatcher to re-evaluate the schedule."""
        self._reschedule_event.set()

    # ---------------------------------------------------------
    # Job Execution
    # ---------------------------------------------------------

    async def _job_wrapper(self, job: dict) -> None:
        """Executes the job and handles cleanup or recurrence."""
        job_id = job.get("id")
        if not job_id:
            return

        try:
            await self._execute_job(job)

            # Check if the job still exists in storage (might have been removed during execution)
            idx = self._get_index(job_id)
            if idx == -1:
                return

            if job.get("recurring"):
                # Refresh job data from storage to catch any edits made during execution
                idx = self._get_index(job_id)
                if idx >= 0:
                    current_job = self.schedule[idx]
                    self._reschedule_recurring_job(current_job)
            else:
                # One-time job: remove from storage
                self._remove_job_from_storage(job_id)

        except Exception as e:
            self.log_error(f"[SCHEDULER] error executing job {job_id}", e)

    def _reschedule_recurring_job(self, job: dict) -> None:
        """Updates a recurring job's trigger_time to the next future occurrence."""
        recur = job.get("recurs_in", {})

        # Calculate next time based on the current trigger_time (not now)
        # This preserves cadence
        try:
            current_trigger = datetime.datetime.fromisoformat(job.get("trigger_time", ""))
        except (ValueError, TypeError):
            current_trigger = datetime.datetime.now()

        next_time = self._calculate_next_from(current_trigger, recur)

        if next_time is None:
            self.log("scheduler", f"could not reschedule recurring job {job.get('id')}: invalid interval")
            return

        # If next_time is still in the past, advance until it's in the future
        now = datetime.datetime.now()
        max_iterations = 10000
        iteration = 0
        while next_time <= now and iteration < max_iterations:
            next_time = self._calculate_next_from(next_time, recur)
            if next_time is None:
                self.log("scheduler", f"could not reschedule recurring job {job.get('id')}: invalid interval")
                return
            iteration += 1

        if next_time <= now:
            self.log("scheduler", f"could not advance job {job.get('id')} to future after {max_iterations} iterations")
            return

        # Update the trigger time in storage
        idx = self._get_index(job.get("id"))
        if idx >= 0:
            self.schedule[idx]["trigger_time"] = next_time.isoformat()
            self.schedule.save()

        # Signal dispatcher to pick up the new time
        self._signal_reschedule()

    def _advance_recurring_to_future(self, job: dict) -> None:
        """Advance a recurring job's trigger_time until it's in the future (without executing)."""
        recur = job.get("recurs_in", {})

        try:
            current_trigger = datetime.datetime.fromisoformat(job.get("trigger_time", ""))
        except (ValueError, TypeError):
            current_trigger = datetime.datetime.now()

        now = datetime.datetime.now()
        next_time = current_trigger
        max_iterations = 10000
        iteration = 0

        while next_time <= now and iteration < max_iterations:
            candidate = self._calculate_next_from(next_time, recur)
            if candidate is None:
                self.log("scheduler", f"could not advance job {job.get('id')}: invalid interval")
                return
            next_time = candidate
            iteration += 1

        if next_time <= now:
            self.log("scheduler", f"could not advance job {job.get('id')} to future after {max_iterations} iterations")
            return

        # Update in storage
        idx = self._get_index(job.get("id"))
        if idx >= 0:
            self.schedule[idx]["trigger_time"] = next_time.isoformat()
            self.schedule.save()

        # Signal dispatcher
        self._signal_reschedule()

    def _remove_job_from_storage(self, job_id: str) -> None:
        """Removes a job from storage list."""
        idx = self._get_index(job_id)
        if idx >= 0:
            self.schedule.pop(idx)
            self.schedule.save()
        self._signal_reschedule()

    # ---------------------------------------------------------
    # Execution
    # ---------------------------------------------------------

    async def _execute_job(self, job: dict) -> None:
        """Performs the actual action of the job using a private context copy."""
        job_id = job.get("id")

        # get associated chat
        chat = await self.channel.chats.get(job.get("chat_id"))
        if chat is None:
            self.log(self.name, f"failed to find job {job_id}'s associated chat")
            return False

        # Filter out scheduler tools to prevent circular scheduling
        tools = [
            t for t in self.manager.tools
            if not t.get("function", {}).get("name", "").startswith("scheduler_")
        ]

        action = job.get("action")
        instr_str = f"""
[AUTOMATED SYSTEM INSTRUCTION]
Please follow these instructions:

{action}
Use tools if needed. For simple reminders, do not use tools.
        """.strip()

        instr_role = "developer" if self.manager.API.supports_developer_role else "user"
        instruction_message = {
            "role": instr_role,
            "content": instr_str
        }

        instruction_message_pure = {
            "role": "system",
            "content": action
        }

        # Retry loop
        base_delay = 5  # seconds
        max_delay = 300  # 5 minutes cap
        response = None


        while True:
            try:
                final_messages = []
                match self.config.get("prompt_strategy"):
                    case "instruction only":
                        final_messages = [instruction_message_pure]
                    case "system prompt + instruction":
                        sysprompt = await chat.context.get(system_prompt=True, end_prompt=False, history=False)
                        final_messages = sysprompt+[instruction_message]
                    case "full context":
                        # Build a fresh private copy each attempt (context may have changed)
                        base_messages = await chat.context.get(end_prompt=False)
                        final_messages = list(base_messages) + [instruction_message]

                stream = self.manager.API.send_stream(
                    final_messages,
                    use_tools=True,
                    tools=tools,
                    owner=chat
                )

                if stream:
                    response = await chat.push_stream(stream, use_tools=True)
                    await chat.messages.add(response)
                    break  # Success
                else:
                    self.log("scheduler", f"job {job_id}: empty response, retrying in {base_delay}s")

            except Exception as e:
                self.log("scheduler", f"job {job_id}: failed: {e}, retrying in {base_delay}s")

            await asyncio.sleep(base_delay)

        # Process response
        # final_content = response.get("content", "")
        # tool_calls = response.get("tool_calls")

        # if tool_calls:
        #     tool_content_list = []
        #     async for token in chat.channel.tc_manager.process(response, push=True, chat=chat):
        #         if token.get("type") == "content":
        #             tool_content_list.append(token.get("content", ""))
        #     tool_content = "".join(tool_content_list)
        #     if tool_content:
        #         final_content = f"{final_content}\n{tool_content}".strip()

        # if final_content:
        #     try:
        #         await chat.push(final_content)
        #     except Exception as e:
        #         self.log_error(f"[SCHEDULER] error announcing job {job_id} result", e)

    # ---------------------------------------------------------
    # Time Calculations
    # ---------------------------------------------------------

    def _calculate_next_trigger(self, recur: dict) -> datetime.datetime:
        """Calculates the next trigger datetime from now based on recurrence dict."""
        return self._calculate_next_from(datetime.datetime.now(), recur)

    def _calculate_next_from(self, base: datetime.datetime, recur: dict) -> datetime.datetime:
        """
        Calculate the next trigger time strictly after `base`.
        Supports two modes:
          1. Specific clock time (target_hour set)
          2. Relative delta (weeks/days/hours/minutes/seconds)
        """
        if recur is None:
            return None

        # MODE 1: Specific Clock Time
        if recur.get("target_hour") is not None:
            target_hour = recur["target_hour"]
            target_minute = recur.get("target_minute", 0)
            target_second = recur.get("target_second", 0)

            candidate = base.replace(
                hour=target_hour,
                minute=target_minute,
                second=target_second,
                microsecond=0
            )

            if recur.get("target_weekday") is not None:
                target_weekday = recur["target_weekday"]
                days_until = (target_weekday - candidate.weekday()) % 7
                if days_until == 0 and candidate <= base:
                    days_until = 7
                candidate += datetime.timedelta(days=days_until)

            elif recur.get("weekdays_only"):
                if candidate <= base:
                    candidate += datetime.timedelta(days=1)
                while candidate.weekday() >= 5:
                    candidate += datetime.timedelta(days=1)

            else:
                interval_days = recur.get("days", 0) or 1
                if candidate <= base:
                    candidate += datetime.timedelta(days=interval_days)

            return candidate

        # MODE 2: Relative Delta
        delta = datetime.timedelta(
            weeks=recur.get("weeks", 0),
            days=recur.get("days", 0),
            hours=recur.get("hours", 0),
            minutes=recur.get("minutes", 0),
            seconds=recur.get("seconds", 0)
        )

        if delta.total_seconds() == 0:
            return None

        return base + delta

    # ---------------------------------------------------------
    # Helpers
    # ---------------------------------------------------------

    def _get_index(self, job_id: str) -> int:
        """Finds the index of a job by ID. Returns -1 if not found."""
        if job_id is None:
            return -1
        for index, job in enumerate(self.schedule):
            if str(job.get("id", "")) == str(job_id):
                return index
        return -1

    def __str__(self) -> str:
        """Displays schedule as a human-readable list."""
        result = []
        for job in self.schedule:
            job_id = job.get("id", "unknown")
            action = job.get("action", "")
            chan_str = job.get("channel", "unknown channel")
            time_str = self._format_job_time(job)
            result.append(f"{job_id}: {time_str} on {chan_str}: {action}")
        return "\n".join(result)

    def _format_job_time(self, job: dict) -> str:
        """Formats a job's time for display."""
        if job.get("recurring"):
            return self._format_recurring_time(job.get("recurs_in", {}))
        return self._format_one_time_job(job)

    def _format_recurring_time(self, recur: dict) -> str:
        if recur.get("target_hour") is not None:
            hour = recur["target_hour"]
            minute = recur.get("target_minute", 0)
            period = "AM" if hour < 12 else "PM"
            h = hour if hour <= 12 else hour - 12
            if hour == 0:
                h = 12
            time_str = f"{h}:{minute:02d} {period}"

            if recur.get("target_weekday") is not None:
                return f"every {self._weekday_name(recur['target_weekday'])} at {time_str}"
            elif recur.get("weekdays_only"):
                return f"every weekday at {time_str}"
            else:
                return f"every day at {time_str}"

        parts = []
        for k in ["weeks", "days", "hours", "minutes", "seconds"]:
            if recur.get(k):
                parts.append(f"{recur[k]} {k}")
        return "every " + ", ".join(parts) if parts else "invalid schedule"

    def _format_one_time_job(self, job: dict) -> str:
        try:
            trigger_dt = datetime.datetime.fromisoformat(job.get("trigger_time", ""))
            # don't do relative time here because it causes the system prompt to change every second.. oopsies
            return f"one-time, due {trigger_dt.strftime('%Y-%m-%d %H:%M')}"
        except (ValueError, TypeError):
            return "one-time, invalid time"

    def _weekday_name(self, weekday: int) -> str:
        days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
        return days[weekday] if 0 <= weekday < 7 else "Unknown"

    async def on_system_prompt(self) -> str:
        if not self.config.get("insert_system_prompt", True):
            return None

        if self.schedule:
            return f"Your scheduler system will trigger these events at the specified times:\n{self}"
        return None

    # ---------------------------------------------------------
    # Tools (LLM Interface)
    # ---------------------------------------------------------

    @core.module.tool
    async def list_jobs(self):
        return self.result(str(self))

    @core.module.tool
    async def add_job(
        self,
        action: str,
        channel: str = None,
        custom_chat_id: str = None,
        relative_duration: str = None,
        target_time: str = None,
        target_weekday: int = None,
        weekdays_only: bool = False,
        recurring: bool = False,
        chat=None
    ):
        """Adds scheduled job. MODE 1 - RELATIVE TIME: Use relative_duration (e.g., '2d 4h 30m'). MODE 2 - SPECIFIC CLOCK TIME: Use target_time (e.g., '14:30'). Optionally set target_weekday (0=Monday) or weekdays_only=True. Action is what action should be performed at the scheduled time. Action is instruction/prompt for AI to follow, so write it in second person form. Use word 'user' to refer to user. Channel optional, set only if user requests - defaults to user's preferred channel. Can optionally provide custom_chat_id to make job results show up in special chat, recommended for recurring jobs. Chats with custom_chat_id created if not exist."""
        if recurring and not self.config.get("allow_recurring_jobs"):
            return self.result(
                "Error: Recurring scheduler jobs are disabled by security policy. Please inform the user.",
                success=False
            )

        weeks = days = hours = minutes = seconds = 0
        target_hour = target_minute = target_second = None

        # Parse relative_duration (e.g., "2d 4h")
        if relative_duration:
            pattern = r'(\d+)\s*([wdhms])'
            matches = re.findall(pattern, relative_duration)
            for val, unit in matches:
                val = int(val)
                if unit == 'w':
                    weeks = val
                elif unit == 'd':
                    days = val
                elif unit == 'h':
                    hours = val
                elif unit == 'm':
                    minutes = val
                elif unit == 's':
                    seconds = val

        # Parse target_time (e.g., "14:30:00")
        if target_time:
            parts = target_time.split(':')
            if len(parts) >= 2:
                try:
                    target_hour = int(parts[0])
                    target_minute = int(parts[1])
                    if len(parts) == 3:
                        target_second = int(parts[2])

                    if not (0 <= target_hour <= 23):
                        return self.result("error: hour must be between 0 and 23", False)
                    if not (0 <= target_minute <= 59):
                        return self.result("error: minute must be between 0 and 59", False)
                    if target_second is not None and not (0 <= target_second <= 59):
                        return self.result("error: second must be between 0 and 59", False)
                except ValueError:
                    return self.result("error: invalid time format, use HH:MM or HH:MM:SS", False)
            else:
                return self.result("error: invalid time format, use HH:MM or HH:MM:SS", False)

        # Validate target_weekday
        if target_weekday is not None and not (0 <= target_weekday <= 6):
            return self.result("error: target_weekday must be between 0 (Monday) and 6 (Sunday)", False)

        try:
            # Build recurrence dict
            recur = {
                "weeks": weeks,
                "days": days,
                "hours": hours,
                "minutes": minutes,
                "seconds": seconds,
                "target_weekday": target_weekday,
                "weekdays_only": weekdays_only
            }
            if target_hour is not None:
                recur["target_hour"] = target_hour
                recur["target_minute"] = target_minute or 0
                if target_second is not None:
                    recur["target_second"] = target_second

            trigger_time = self._calculate_next_trigger(recur)
            if trigger_time is None:
                return self.result("error: invalid schedule parameters (zero interval)", False)

            # -- AI GENERATED CODE (Qwen3.8 Flash Next) :: 2026-10-13
            # an explicit channel should win over the configured default
            # (the tool docstring promises "defaults to your preferred
            # channel" only when none is given). previously the config
            # default (always set) made the parameter unreachable.
            resolved_channel_name = channel or self.config.get("notification_channel") or (self.channel.name if self.channel else None)
            resolved_channel = self.manager.channels.get(resolved_channel_name)
            if not resolved_channel:
                return self.result("error: no channel context available", False)

            # support custom chat id's to separate recurring jobs into seperate chats
            if custom_chat_id:
                chat = await resolved_channel.chats.custom_chat(custom_chat_id, title=custom_chat_id)
            chat_id = chat.get("id")

            job_id = str(ulid.ULID())
            job = {
                "id": job_id,
                "chat_id": chat_id,
                "action": action,
                "channel": str(resolved_channel_name).lower().strip(),
                "trigger_time": trigger_time.isoformat(),
                "recurring": recurring,
                "recurs_in": recur if recurring else None
            }

            self.schedule.append(job)
            self.schedule.save()

            # Signal dispatcher to pick up the new job
            self._signal_reschedule()

            return self.result(f"job added. ID: {job_id}")

        except Exception as e:
            return self.result(f"error: {e}", False)

    @core.module.tool
    async def edit_job(
        self,
        id: str,
        action: str = None,
        channel: str = None,
        custom_chat_id: str = None,
        relative_duration: str = None,
        target_time: str = None,
        target_weekday: int = None,
        weekdays_only: bool = None,
        recurring: bool = None,
        chat=None
    ):
        """Edits an existing scheduled job. Only provided parameters will be changed. Use None/omit parameters to keep existing values."""
        index = self._get_index(id)
        if index == -1:
            return self.result("id does not exist", False)

        existing = self.schedule[index]
        existing_recur = existing.get("recurs_in") or {}

        # Resolve recurring flag
        final_recurring = recurring if recurring is not None else existing.get("recurring", False)

        if final_recurring and not self.config.get("allow_recurring_jobs"):
            return self.result(
                "Error: Recurring scheduler jobs are disabled by security policy. Please inform the user.",
                success=False
            )

        try:
            weeks = days = hours = minutes = seconds = None
            target_hour = target_minute = target_second = None

            # Parse relative_duration if provided
            if relative_duration is not None:
                pattern = r'(\d+)\s*([wdhms])'
                matches = re.findall(pattern, relative_duration)
                weeks = days = hours = minutes = seconds = 0
                for val, unit in matches:
                    val = int(val)
                    if unit == 'w':
                        weeks = val
                    elif unit == 'd':
                        days = val
                    elif unit == 'h':
                        hours = val
                    elif unit == 'm':
                        minutes = val
                    elif unit == 's':
                        seconds = val

            # Parse target_time if provided
            if target_time is not None:
                parts = target_time.split(':')
                if len(parts) >= 2:
                    try:
                        target_hour = int(parts[0])
                        target_minute = int(parts[1])
                        if len(parts) == 3:
                            target_second = int(parts[2])

                        if not (0 <= target_hour <= 23):
                            return self.result("error: hour must be between 0 and 23", False)
                        if not (0 <= target_minute <= 59):
                            return self.result("error: minute must be between 0 and 59", False)
                        if target_second is not None and not (0 <= target_second <= 59):
                            return self.result("error: second must be between 0 and 59", False)
                    except ValueError:
                        return self.result("error: invalid time format, use HH:MM or HH:MM:SS", False)
                else:
                    return self.result("error: invalid time format, use HH:MM or HH:MM:SS", False)

            # Validate target_weekday if provided
            if target_weekday is not None and not (0 <= target_weekday <= 6):
                return self.result("error: target_weekday must be between 0 (Monday) and 6 (Sunday)", False)

            # Build recurrence dict using provided values or existing ones
            final_weekdays_only = weekdays_only if weekdays_only is not None else existing_recur.get("weekdays_only", False)

            recur = {
                "weeks": weeks if weeks is not None else existing_recur.get("weeks", 0),
                "days": days if days is not None else existing_recur.get("days", 0),
                "hours": hours if hours is not None else existing_recur.get("hours", 0),
                "minutes": minutes if minutes is not None else existing_recur.get("minutes", 0),
                "seconds": seconds if seconds is not None else existing_recur.get("seconds", 0),
                "target_weekday": target_weekday if target_weekday is not None else existing_recur.get("target_weekday"),
                "weekdays_only": final_weekdays_only
            }

            # Handle time fields
            if target_hour is not None:
                recur["target_hour"] = target_hour
                recur["target_minute"] = target_minute or 0
                if target_second is not None:
                    recur["target_second"] = target_second
            elif "target_hour" in existing_recur:
                recur["target_hour"] = existing_recur["target_hour"]
                recur["target_minute"] = existing_recur.get("target_minute", 0)
                if "target_second" in existing_recur:
                    recur["target_second"] = existing_recur["target_second"]

            # Determine if we need to recalculate trigger_time
            time_params_changed = (
                relative_duration is not None or
                target_time is not None or
                target_weekday is not None or
                weekdays_only is not None
            )

            if time_params_changed:
                new_trigger_time = self._calculate_next_trigger(recur)
                if new_trigger_time is None:
                    return self.result("error: invalid schedule parameters (zero interval)", False)
                trigger_time_str = new_trigger_time.isoformat()
            else:
                trigger_time_str = existing.get("trigger_time")

            if custom_chat_id:
                chat = await self.channel.chats.custom_chat(custom_chat_id, title=custom_chat_id)

            # Build updated job
            updated_job = {
                "id": id,
                "chat_id": custom_chat_id or existing.get("chat_id") or chat.get("id"),
                "action": action if action is not None else existing.get("action"),
                "channel": channel if channel is not None else existing.get("channel"),
                "trigger_time": trigger_time_str,
                "recurring": final_recurring,
                "recurs_in": recur if final_recurring else None
            }

            self.schedule[index] = updated_job
            self.schedule.save()

            # Signal dispatcher to pick up changes
            self._signal_reschedule()

            return self.result("job edited")

        except Exception as e:
            return self.result(f"error: {e}", False)

    @core.module.tool
    async def remove_job(self, id: str):
        """Removes a scheduled job by ID."""
        index = self._get_index(id)
        if index == -1:
            return self.result("id does not exist", False)

        self.schedule.pop(index)
        self.schedule.save()

        # Signal dispatcher to re-evaluate
        self._signal_reschedule()

        return self.result("job deleted")

    # -- AI GENERATED CODE (Qwen3.8 Flash Next) :: 2026-10-13
    # webui extension routes for the jobs sidebar panel and job modal.
    # private methods are ignored by the tool loader; @webui.route exposes
    # them under /api/ext/scheduler/<path>.

    def _ui_build_recur(self, mode: str, duration: str, time_str: str, weekday):
        """builds a recurrence dict from the modal's form fields.
        returns (recur, error) - exactly one of them is None."""
        recur = {
            "weeks": 0, "days": 0, "hours": 0, "minutes": 0, "seconds": 0,
            "target_weekday": None, "weekdays_only": False,
        }

        if mode == "relative":
            pattern = r'(\d+)\s*([wdhms])'
            matches = re.findall(pattern, (duration or "").strip())
            if not matches:
                return None, "invalid duration. use something like '2d 4h 30m'"

            for val, unit in matches:
                val = int(val)
                if unit == "w":
                    recur["weeks"] = val
                elif unit == "d":
                    recur["days"] = val
                elif unit == "h":
                    recur["hours"] = val
                elif unit == "m":
                    recur["minutes"] = val
                elif unit == "s":
                    recur["seconds"] = val
            return recur, None

        # clock mode: specific time of day
        parts = (time_str or "").split(":")
        if len(parts) < 2:
            return None, "invalid time format, use HH:MM"

        try:
            recur["target_hour"] = int(parts[0])
            recur["target_minute"] = int(parts[1])
            if len(parts) == 3:
                recur["target_second"] = int(parts[2])
        except ValueError:
            return None, "invalid time format, use HH:MM"

        if not (0 <= recur["target_hour"] <= 23 and 0 <= recur["target_minute"] <= 59):
            return None, "time out of range"

        if weekday == "weekdays":
            recur["weekdays_only"] = True
        elif weekday is not None and str(weekday) != "":
            try:
                wd = int(weekday)
            except ValueError:
                return None, "invalid weekday"
            if not (0 <= wd <= 6):
                return None, "weekday must be between 0 (Monday) and 6 (Sunday)"
            recur["target_weekday"] = wd

        return recur, None

    @webui.route("list")
    async def _route_list(self, body=None, query=None):
        """all jobs with a human-readable schedule, soonest first"""
        self.schedule.load()

        items = []
        for job in self.schedule:
            items.append({
                "id": job.get("id"),
                "action": job.get("action", ""),
                "channel": job.get("channel", ""),
                "trigger_time": job.get("trigger_time", ""),
                "recurring": bool(job.get("recurring")),
                "recurs_in": job.get("recurs_in"),
                "display": self._format_job_time(job),
            })

        items.sort(key=lambda j: j.get("trigger_time") or "9999")
        return items

    @webui.route("channels")
    async def _route_channels(self, body=None, query=None):
        """available channels for the job form"""
        return core.channel.get_available_channels()

    @webui.route("create", method="POST", admin_only=True)
    async def _route_create(self, body=None, query=None, chat=None):
        body = body or {}

        action = str(body.get("action", "")).strip()
        if not action:
            return self.result("job action cannot be empty", success=False)

        recur, error = self._ui_build_recur(
            mode=body.get("mode", "relative"),
            duration=body.get("duration", ""),
            time_str=body.get("time", ""),
            weekday=body.get("weekday"),
        )
        if error:
            return self.result(error, success=False)

        if body.get("recurring") and not self.config.get("allow_recurring_jobs"):
            return self.result("recurring jobs are disabled in the scheduler settings", success=False)

        trigger_time = self._calculate_next_trigger(recur)
        if trigger_time is None:
            return self.result("invalid schedule parameters (zero interval)", success=False)

        resolved_channel = body.get("channel") or self.config.get("notification_channel") or (self.channel.name if self.channel else None)
        if not resolved_channel:
            return self.result("no channel available", success=False)

        job_id = str(ulid.ULID())
        self.schedule.append({
            "id": job_id,
            "chat_id": chat.get("id"),
            "action": action,
            "channel": str(resolved_channel).lower().strip(),
            "trigger_time": trigger_time.isoformat(),
            "recurring": bool(body.get("recurring")),
            "recurs_in": recur if body.get("recurring") else None,
        })
        self.schedule.save()
        self._signal_reschedule()

        return self.result(f"job added. ID: {job_id}")

    @webui.route("update", method="POST", admin_only=True)
    async def _route_update(self, body=None, query=None):
        """full rebuild of a job from the modal's form fields. rebuilds
        instead of forwarding to edit_job because edit_job merges old and
        new recurrence fields, which breaks switching between relative
        and clock modes."""
        body = body or {}
        job_id = body.get("id")
        if not job_id:
            return self.result("no job id given", success=False)

        self.schedule.load()
        index = self._get_index(job_id)
        if index == -1:
            return self.result("job does not exist", success=False)

        action = str(body.get("action", "")).strip()
        if not action:
            return self.result("job action cannot be empty", success=False)

        recur, error = self._ui_build_recur(
            mode=body.get("mode", "relative"),
            duration=body.get("duration", ""),
            time_str=body.get("time", ""),
            weekday=body.get("weekday"),
        )
        if error:
            return self.result(error, success=False)

        if body.get("recurring") and not self.config.get("allow_recurring_jobs"):
            return self.result("recurring jobs are disabled in the scheduler settings", success=False)

        trigger_time = self._calculate_next_trigger(recur)
        if trigger_time is None:
            return self.result("invalid schedule parameters (zero interval)", success=False)

        existing = self.schedule[index]
        resolved_channel = body.get("channel") or existing.get("channel") or self.config.get("notification_channel")
        if not resolved_channel:
            return self.result("no channel available", success=False)

        self.schedule[index] = {
            "id": job_id,
            "chat_id": existing.get("chat_id"),
            "action": action,
            "channel": str(resolved_channel).lower().strip(),
            "trigger_time": trigger_time.isoformat(),
            "recurring": bool(body.get("recurring")),
            "recurs_in": recur if body.get("recurring") else None,
        }
        self.schedule.save()
        self._signal_reschedule()

        return self.result("job edited")

    @webui.route("delete", method="POST", admin_only=True)
    async def _route_delete(self, body=None, query=None):
        job_id = (body or {}).get("id")
        if not job_id:
            return self.result("no job id given", success=False)

        self.schedule.load()
        return await self.remove_job(job_id)

    # -- AI GENERATED CODE (qwen3.8-flash-next) :: (2026-10-25) harness:openlumara
    # one-line RESULT hint for the webui tool header (port of the old JS
    # summary callback): echo when the job fires. private by naming
    # convention (the loader only registers @core.module.tool methods).
    # called by turns.TurnCollector.on_result_summary once a response exists;
    # crashes are swallowed by the caller and output is flattened/capped there.
    def on_tool_summary(self, name, args, response):
        match name:
            case "scheduler_add_job":
                # mirrors the JS ?? chain: fall through only on absent/null
                when = args.get("relative_duration")
                if when is None:
                    when = args.get("target_time")
                if when is None:
                    return ""
                return str(when)
        return ""
