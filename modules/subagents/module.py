import core
import asyncio
import time


class Subagents(core.module.Module):
    """Lets your AI spin up subagents: temporary in-memory chats with their own context, which carry out a request and report back"""

    category = "core"

    settings = {
        "run_in_background": {
            "description": "Run subagents in the background, instead of having the main session wait for the subagent to finish. Only works well if you have support for concurrent requests configured in your chosen AI inference server.",
            "default": False
        },
        "max_background_subagents": {
            "type": "number",
            "description": "Maximum amount of subagents that are allowed to run at once",
            "default": 2,
            "depends": "run_in_background"
        },
        "inherit_tools": {
            "description": "Subagents inherit the spawning chat's tool restrictions (character mode). Turn off to always give subagents the full tool set",
            "default": True
        },
        "stream_output": {
            "description": "Stream the subagent's reply into the channel as it works (foreground subagents only). Turn off to only show the final result",
            "default": True
        }
    }

    async def on_ready(self):
        self.subagent_jobs = {}
        self._job_counter = 0

        if not self.config.get("run_in_background"):
            self.disabled_tools.extend(["check", "stop", "message"])

    async def on_shutdown(self):
        for job in self.subagent_jobs.values():
            task = job.get("task")
            if task and not task.done():
                task.cancel()

        self.subagent_jobs.clear()

    async def _spawn_chat(self, title, parent_chat):
        chat = await self.channel.chats.new(title=title, temporary=True)

        if self.config.get("inherit_tools"):
            chat.force_disable_tools = parent_chat.force_disable_tools
            chat.override_tools = parent_chat.override_tools

        return chat

    def _last_assistant_content(self, messages):
        for index in range(len(messages) - 1, -1, -1):
            if messages[index].get("role") == "assistant":
                return messages[index].get("content") or ""
        return ""

    async def _run_job(self, job_id, title, prompt, parent_chat):
        job = self.subagent_jobs[job_id]

        try:
            chat = await self._spawn_chat(title, parent_chat)
            job["chat"] = chat

            try:
                await chat.send(prompt)
            except asyncio.CancelledError:
                if job.get("stopped") or not job.get("pending_messages"):
                    raise
                while job.get("pending_messages") or chat.sending_message:
                    await asyncio.sleep(0.1)

            result = self._last_assistant_content(await chat.messages.get())

            if job.get("stopped"):
                job["error"] = f"Subagent {job_id} was stopped."
            else:
                job["result"] = result

            job["done"] = True
            job["finished_at"] = time.monotonic()

            if job["error"]:
                await parent_chat.push(
                    {"role": "assistant", "content": job["error"]},
                    defer=True
                )
            else:
                await parent_chat.push(
                    {"role": "assistant", "content": result or f"Subagent {job_id} found no results!"},
                    defer=True
                )
        except asyncio.CancelledError:
            job["done"] = True
            job["error"] = f"Subagent {job_id} was stopped."
            job["finished_at"] = time.monotonic()

            await parent_chat.push(
                {"role": "assistant", "content": job["error"]},
                defer=True
            )
            raise
        except Exception as e:
            job["done"] = True
            job["error"] = core.detail_error(e)
            job["finished_at"] = time.monotonic()

            await self.channel.push(
                {"role": "assistant", "content": f"Subagent {job_id} errored: {job['error']}"},
                chat=parent_chat,
                defer=True
            )

    def _prune_finished_jobs(self):
        now = time.monotonic()
        for job_id in list(self.subagent_jobs):
            job = self.subagent_jobs[job_id]
            if job.get("done") and now - job.get("finished_at", now) > 600:
                del self.subagent_jobs[job_id]

    @core.module.tool(bypass_timeout=True)
    async def spawn(self, title: str, prompt: str, chat=None):
        """
        Spins up a subagent: a separate temporary chat session with its own context,
        which works on the given prompt (including its own tool calls) and reports back.

        Args:
            title: A short name for the task
            prompt: The full instructions for the subagent. It starts with zero context, so make it self-contained.
        """
        if self.config.get("run_in_background"):
            running = sum(1 for job in self.subagent_jobs.values() if not job.get("done"))
            if running >= self.config.get("max_background_subagents"):
                return self.result(f"cannot start subagent: {running} are already running (max: {self.config.get('max_background_subagents')})", success=False)

            self._prune_finished_jobs()

            self._job_counter += 1
            job_id = f"subagent-{self._job_counter}"
            job = {
                "task": None,
                "title": title,
                "chat": None,
                "done": False,
                "result": None,
                "error": None,
                "pending_messages": 0
            }
            self.subagent_jobs[job_id] = job
            job["task"] = asyncio.create_task(self._run_job(job_id, title, prompt, chat))

            return self.result({
                "job_id": job_id,
                "status": "running",
                "note": "subagent running in background. its results get pushed into the chat it was spawned from when done. use check with this job_id to retrieve its results at any time."
            })

        try:
            sub = await self._spawn_chat(title, chat)

            if self.config.get("stream_output"):
                await sub.push_stream(sub.send_stream(prompt))
            else:
                await sub.send(prompt)

            result = self._last_assistant_content(await sub.messages.get())

            if not result:
                return self.result(f"subagent for task '{title}' returned a blank response", success=False)

            return self.result({"status": "done", "results": result})
        except Exception as e:
            return self.result(core.detail_error(e), success=False)

    @core.module.tool
    async def check(self, job_id: str):
        """check the status or retrieve the results of a backgrounded subagent job"""
        job = self.subagent_jobs.get(job_id)
        if job is None:
            return self.result(f"no subagent job with id {job_id}", success=False)

        if not job["done"]:
            latest_content = ""
            chat = job.get("chat")
            if chat is not None:
                latest_content = self._last_assistant_content(await chat.messages.get())

            return self.result({"title": job["title"], "status": "still running", "current_last_message": latest_content})

        if job["error"]:
            del self.subagent_jobs[job_id]
            return self.result(job["error"], success=False)

        del self.subagent_jobs[job_id]

        return self.result({"title": job["title"], "status": "done", "result": job["result"]})

    @core.module.tool(bypass_timeout=True)
    async def message(self, job_id: str, message: str):
        """Send a message into a backgrounded subagent's chat, interrupting its current request if it is working"""
        job = self.subagent_jobs.get(job_id)
        if job is None:
            return self.result(f"no subagent job with id {job_id}", success=False)

        if job.get("done"):
            return self.result(f"subagent job {job_id} already finished", success=False)

        chat = job.get("chat")
        if chat is None:
            return self.result(f"subagent job {job_id} has no chat yet", success=False)

        job["pending_messages"] += 1
        try:
            await chat.send(message, interrupt=True)
        finally:
            job["pending_messages"] -= 1
        return self.result({"job_id": job_id, "title": job["title"], "status": "message sent"})

    @core.module.tool
    async def stop(self, job_id: str):
        """stop a backgrounded subagent by cancelling its request"""
        job = self.subagent_jobs.get(job_id)
        if job is None:
            return self.result(f"no subagent job with id {job_id}", success=False)

        task = job.get("task")
        if task is None or task.done():
            return self.result(f"subagent job {job_id} already finished", success=False)

        job["stopped"] = True
        chat = job.get("chat")
        drained = False
        if chat is not None:
            try:
                drained = await chat.abort()
            except Exception:
                drained = False
        if not drained:
            task.cancel()
        return self.result({"job_id": job_id, "title": job["title"], "status": "stopping"})

