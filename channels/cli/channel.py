import os
import regex as re
import sys
import json
import time

# readline does not exist on windows
if sys.platform != "win32":
    import readline

import asyncio
import random
import concurrent.futures

# prompt toolkit for better input, async prompting, command history, and so on
import pygments.lexers

import prompt_toolkit
import prompt_toolkit.patch_stdout
import prompt_toolkit.history
import prompt_toolkit.formatted_text
import prompt_toolkit.styles
import prompt_toolkit.auto_suggest
import prompt_toolkit.shortcuts

# rich for pretty output and progress indicators
import rich
import rich.console
import rich.text
import rich.cells
import rich.status
import rich.box
import rich.panel
import rich.padding
import rich.progress
import rich.markdown
import rich.live
import rich.syntax
import rich.traceback

# openlumara core
import core

def plaintext(text):
    """helper that makes the Rich library not auto-color text"""

    return rich.text.Text(text)


# step-based live view, powered by core/turns.py step events.
STATUS_ICONS = {
    "thinking": ("◐", "dim"),
    "running": ("⚙", "dim"),
    "done": ("✓", "green"),
    "failed": ("✗", "red"),
    "thoughts": ("·", "dim"),
}

# braille frames of rich's "dots" spinner
SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

# tools whose code arguments deserve highlighting, and which of their
# arguments are code (create streams one new blob, edit a before/after pair)
CODE_ARGS_BY_TOOL = {
    "coder_file_create": ("content",),
    "coder_file_edit": ("original_code", "replacement_code"),
}

# file extension -> lexer name, mirroring the coder webui's READ_LANG_BY_EXT
# map (modules/coder/webui/assets/js/custom_tool_views/shared.js)
LEXER_BY_EXT = {
    "py": "python", "js": "javascript", "mjs": "javascript", "ts": "typescript",
    "json": "json", "html": "html", "xml": "xml", "css": "css", "scss": "scss",
    "yml": "yaml", "yaml": "yaml", "md": "markdown", "rs": "rust", "go": "go",
    "c": "c", "h": "c", "cpp": "cpp", "hpp": "cpp", "sh": "bash", "bash": "bash",
    "toml": "ini", "ini": "ini", "sql": "sql", "java": "java", "rb": "ruby",
    "php": "php", "txt": "text",
}

def tail_lines(text, max_lines):
    """last max_lines lines of text, with a .. marker when lines were
    dropped. max_lines of 0 means show everything."""
    if not text:
        return ""

    lines = text.rstrip().splitlines()
    if max_lines and len(lines) > max_lines:
        return ".." + "\n" + "\n".join(lines[-max_lines:])

    return "\n".join(lines)

def crop_line(ln, max_cells):
    """hard-crop a line to max_cells terminal cells (never wraps it),
    keeping the TAIL: in a stream the freshest content is at the end of
    the last line, so the window slides instead of pinning the start.
    A .. prefix marks where the line was cut"""
    if not max_cells or rich.cells.cell_len(ln) <= max_cells:
        return ln

    if max_cells <= 2:
        return rich.cells.split_text(ln, rich.cells.cell_len(ln) - max_cells)[1]

    # split_text keeps graphemes whole (a wide glyph caught by the cut
    # becomes spaces, never half a character)
    tail = rich.cells.split_text(ln, rich.cells.cell_len(ln) - (max_cells - 2))[1]
    return ".." + tail.lstrip()

def window_text(text, max_lines, max_line_cells=0):
    """last max_lines lines (fixed height once filled, .. marked), with
    every line hard-cropped to max_line_cells cells so nothing wraps.
    discord's streaming preview: lines govern height, cells govern width"""
    if not text:
        return ""

    lines = text.rstrip().splitlines()
    if max_lines and len(lines) > max_lines:
        lines = [".."] + lines[-max_lines:]

    if max_line_cells:
        lines = [crop_line(ln, max_line_cells) for ln in lines]

    return "\n".join(lines)

SENTENCE_SPLIT = re.compile(r"(?<=[.!?\u2026])\s+")

def thought_snippet(text, limit=80):
    """one-line summary of a step's reasoning"""
    t = re.sub(r"\s+", " ", text or "").strip()
    if not t:
        return ""

    parts = SENTENCE_SPLIT.split(t)
    s = parts[-1].strip()
    if len(s) <= limit:
        return s

    win = s[:limit]
    # greedy: matches up through the LAST sentence end inside the window
    term = re.match(r"^[\s\S]*[.!?\u2026](?=\s|$)", win)
    if term and len(term.group(0)) >= 12:
        return term.group(0).strip()

    sp = win.rfind(" ")
    head = win[:sp] if sp > 20 else win[:limit - 1]
    return head.rstrip() + "\u2026"

class StepTreeView:
    # live previews keep a FIXED line count once filled (stable height),
    # with lines cropped so they never wrap and add height anyway -
    # same trick as the discord channel's reasoning stream
    LIVE_REASONING_LINES = 5
    LIVE_CONTENT_LINES = 5
    LIVE_ARG_LINES = 6
    LIVE_LINE_MIN_CELLS = 120
    # final answers are trimmed by line count, scaled to the viewport
    LIVE_FINAL_MIN_LINES = 6
    LIVE_FINAL_VIEWPORT_FRACTION = 0.5

    def __init__(self, channel):
        self.channel = channel
        self.steps = {}
        self.order = []
        self.final_messages = []
        self.progress = None
        self.progress_task = None
        self.show_progress = False
        # the live area repaints far faster than tokens arrive, so only
        # re-parse a region when its text actually changed
        self.md_cache = {}
        # same trick for highlighted code, keyed per tool call
        self.syntax_cache = {}
        # fitted-live-render memo
        self.dirty = 0
        self.render_cache = None

    def _md(self, key, source):
        cached = self.md_cache.get(key)
        if cached is not None and cached[0] == source:
            return cached[1]
        
        rendered = rich.markdown.Markdown(source)
        self.md_cache[key] = (source, rendered)
        return rendered

    def _get_progress(self):
        if self.progress is None:
            self.progress = rich.progress.Progress(expand=False, auto_refresh=False)
            self.progress_task = None
            
        return self.progress

    def set_progress(self, desc, percent):
        progress = self._get_progress()
        accent = self.channel._get_accent_color()
        desc = f"[{accent}]{desc}[/]"

        # total=1 with a fraction, exactly like the classic handler
        if self.progress_task is None:
            if percent is None:
                self.progress_task = progress.add_task(desc, total=None)
            else:
                self.progress_task = progress.add_task(desc, completed=percent / 100, total=1)
        elif percent is None:
            progress.update(self.progress_task, description=desc, completed=None, total=None)
        else:
            progress.update(self.progress_task, description=desc, completed=percent / 100, total=1)
            
        self.show_progress = True
        self.dirty += 1

    def update_step(self, step):
        num = step.get("step") or 0
        if num not in self.steps:
            self.order.append(num)
        self.steps[num] = step
        
        # real content arrived: any progress bar is obsolete now
        self.show_progress = False
        self.dirty += 1

    def set_final(self, messages):
        self.final_messages = messages or []
        self.dirty += 1

    def _tool_line(self, tool):
        meta = tool.get("_metadata") or {}
        name = meta.get("display_name") or (tool.get("function") or {}).get("name") or "unknown"
        done = meta.get("response") is not None
        failed = meta.get("failed")

        line = rich.text.Text("  🔧 ")
        line.append(name, style="bold red" if failed else "bold")

        # never show the summary while the call is still streaming
        if done:
            summary = meta.get("summary") or ""
            if summary:
                line.append(summary, style="dim")

        result = meta.get("result_summary") or ""
        if result:
            line.append("  → " + result, style="red" if failed else "dim green")
        elif not done:
            line.append(" ..", style=self.channel._get_accent_color())

        # the header must never wrap past the terminal edge
        line.truncate(max(self.channel.console.width - 1, 8), overflow="ellipsis")
        return line

    def _syntax(self, tool_id, path, code):
        """syntax highlighting"""
        cached = self.syntax_cache.get(tool_id)
        if cached is not None and cached[0] == code:
            return cached[1]

        name = ""
        if path and "." in path:
            name = LEXER_BY_EXT.get(path.rsplit(".", 1)[-1].lower(), "")

        # validate the name resolves in this pygments version (typescript
        # etc. may be missing on older installs) before handing it to rich
        if name:
            try:
                pygments.lexers.get_lexer_by_name(name)
            except Exception:
                name = ""
        if not name:
            try:
                name = pygments.lexers.guess_lexer_for_filename(path or "x.py").name
            except Exception:
                name = "text"

        # background_color=default: the border does the framing, so the
        # theme's solid block background is off
        rendered = rich.syntax.Syntax(code, name, word_wrap=False, background_color="default")
        self.syntax_cache[tool_id] = (code, rendered)
        return rendered

    def _arg_lines(self, tool):
        """parses streaming toolcalls"""
        meta = tool.get("_metadata") or {}
        args = meta.get("args_parsed") or {}

        tool_name = meta.get("display_name") or (tool.get("function") or {}).get("name")
        code_args = CODE_ARGS_BY_TOOL.get(tool_name) or ()

        lines = []
        for key, value in args.items():
            if key == "_raw":
                continue
            if isinstance(value, (dict, list)):
                text = json.dumps(value, indent=2)
            elif value is None:
                text = "null"
            elif isinstance(value, bool):
                text = "true" if value else "false"
            else:
                text = str(value)

            shown = window_text(text, self.LIVE_ARG_LINES, self._line_cells(14))

            # code args get their own highlighted block under the label,
            # framed in a rounded border in the accent color
            if key in code_args:
                lines.append(rich.text.Text(f"      {key}:", style="dim"))
                # cache per call AND arg: an edit streams two blocks with
                # the same tool call id
                syntax = self._syntax(f"{tool.get('id') or tool_name}:{key}", args.get("path") or "", shown)
                accent = self.channel._get_accent_color()
                panel = rich.panel.Panel(syntax, box=rich.box.ROUNDED, border_style=accent, padding=(0, 1))
                lines.append(rich.padding.Padding(panel, (0, 0, 0, 4)))
                continue

            first = True
            for ln in shown.splitlines():
                arg = rich.text.Text()
                if first:
                    arg.append(f"      {key}: ", style="dim")
                    first = False
                else:
                    arg.append("            ")
                arg.append(ln)
                lines.append(arg)
        return lines

    def _modules_text(self, step):
        # module chips: "Coder: file edit x2, Shell: run"
        groups = []
        for group in step.get("modules") or []:
            actions = []
            for action in group.get("actions") or []:
                name = (action.get("name") or "").replace("_", " ")
                if not name:
                    continue
                    
                count = action.get("count") or 1
                if count > 1:
                    name += f" x{count}"
                    
                actions.append(name)
                
            if actions:
                groups.append(f"{group.get('module')}: {', '.join(actions)}")
                
        return ", ".join(groups)

    def _header_segments(self, step):
        reasoning = (step.get("reasoning_content") or "").strip()
        mods = self._modules_text(step)

        segments = []
        if reasoning:
            if step.get("reasoning_live"):
                segments.append(("Thinking..", "italic"))
            else:
                segments.append((thought_snippet(reasoning), ""))
            return segments, mods

        if not mods:
            if step.get("reasoning_live"):
                segments.append(("Thinking..", "italic"))
            else:
                segments.append(("writing", "dim"))

        tool_calls = step.get("tool_calls") or []
        if len(tool_calls) == 1:
            meta = tool_calls[0].get("_metadata") or {}

            # like the tool line: no summary while the call is still streaming
            if meta.get("response") is not None:
                summary = meta.get("summary") or ""
                if summary:
                    segments.append((" " + summary, "dim"))

            result = meta.get("result_summary") or ""
            if result:
                segments.append(("  \u2192 " + result, "dim green"))
        return segments, mods

    def _line_cells(self, reserve):
        # cells available per line after a renderable's horizontal reserve.
        # floored, so a narrow terminal still shows usable content
        return max(self.channel.console.width - reserve, self.LIVE_LINE_MIN_CELLS)

    def _reasoning_block(self, text):
        # the indent lives in Padding, not in the text, so blank lines keep
        # the same styled left gutter as content lines
        body = rich.text.Text(text.rstrip(), style="dim italic", overflow="crop")
        return rich.padding.Padding(body, (0, 0, 0, 5))

    def _step_lines(self, step, live, collapsed=False):
        accent = self.channel._get_accent_color()
        show_reasoning = self.channel.config.get("show_reasoning")
        is_tail = bool(step.get("is_tail"))

        status = step.get("status") or "thinking"
        if status == "thinking":
            # animated spinner while the model reasons
            icon = SPINNER_FRAMES[int(time.monotonic() * 8) % len(SPINNER_FRAMES)]
            icon_style = accent
        else:
            icon, icon_style = STATUS_ICONS.get(status, ("·", "dim"))

        segments, mods = self._header_segments(step)

        header = rich.text.Text()
        header.append(f" {icon} ", style=icon_style)
        for i, (text, style) in enumerate(segments):
            if i == 0 and is_tail:
                style = (style + " " if style else "") + accent
            header.append(text, style=style)

        # the header must never wrap past the terminal edge. module chips
        # are pinned to the right; the left part is ellipsis-truncated
        # (and padded) to make room for them
        if mods:
            right_len = len(mods) + 1
            avail = self.channel.console.width - right_len
            header.truncate(max(avail, 8), overflow="ellipsis", pad=True)
            header.append(" " + mods, style="dim")
        else:
            header.truncate(max(self.channel.console.width - 1, 8), overflow="ellipsis")

        reasoning = step.get("reasoning_content") or ""
        content = step.get("content") or ""

        # the step's content renders ABOVE the step itself, so it stays
        # visible even when the step is collapsed
        content_lines = []
        if content.strip():
            if live and is_tail:
                preview = window_text(content, self.LIVE_CONTENT_LINES, self._line_cells(4))
            else:
                preview = content.rstrip()
            md = self._md(("step", step.get("step")), preview)
            content_lines.append(rich.padding.Padding(md, (0, 0, 0, 4)))

        lines = content_lines + [header]

        if collapsed:
            return lines

        tool_lines = [self._tool_line(t) for t in step.get("tool_calls") or []]

        if live:
            # only the open (tail) step stays expanded
            if is_tail:
                # reasoning collapses the moment the model commits to a
                # tool call: the thinking is over, the args are the story now
                has_toolcalls = bool(step.get("tool_calls"))
                if show_reasoning and reasoning.strip() and not has_toolcalls:
                    preview = window_text(reasoning, self.LIVE_REASONING_LINES, self._line_cells(5))
                    lines.append(self._reasoning_block(preview))

                for tool, tool_line in zip(step.get("tool_calls") or [], tool_lines):
                    lines.append(tool_line)
                    # stream the args of calls still being written
                    streaming = (tool.get("_metadata") or {}).get("response") is None
                    if streaming and self.channel.config.get("stream_tool_calls"):
                        lines.extend(self._arg_lines(tool))
            return lines

        if show_reasoning and reasoning.strip():
            lines.append(self._reasoning_block(reasoning))
        if step.get("status") == "failed":
            lines.extend(tool_lines)
        return lines

    def final_line_budget(self):
        # the final answer preview keeps this many lines, measured from the
        # viewport height. the settled step tree above it takes the rest;
        # _fit_viewport has the final say on what's actually visible
        height = self.channel.console.height or 24
        return max(int(height * self.LIVE_FINAL_VIEWPORT_FRACTION), self.LIVE_FINAL_MIN_LINES)

    def render(self, live=True, collapsed=False):
        cache_key = None
        if live:
            cache_key = (self.dirty, int(time.monotonic() * 8), self.channel.console.height)
            if self.render_cache is not None and self.render_cache[0] == cache_key:
                return self.render_cache[1]

        lines = []

        for num in self.order:
            lines.extend(self._step_lines(self.steps[num], live, collapsed))

        # progress bar under the step list
        if self.show_progress and self.progress is not None:
            lines.append(self.progress)

        if live:
            for i, message in enumerate(self.final_messages):
                content = message.get("content") or ""
                if not content.strip():
                    continue
                budget = self.final_line_budget()
                if message.get("is_cmd"):
                    for ln in tail_lines(content, budget).splitlines():
                        lines.append(rich.text.Text(ln))
                else:
                    lines.append(self._md(("final", i), tail_lines(content, budget)))

        if not lines:
            return rich.text.Text("")
        
        if live:
            lines = self._fit_viewport(lines)
            group = rich.console.Group(*lines)
            self.render_cache = (cache_key, group)
            return group
        
        return rich.console.Group(*lines)

    def final_answer_messages(self):
        return [m for m in self.final_messages if (m.get("content") or "").strip()]

    def _height(self, renderables):
        total = 0
        for renderable in renderables:
            total += len(self.channel.console.render_lines(renderable))
        return total

    def _fit_viewport(self, lines):
        heights = [self._height([ln]) for ln in lines]
        budget = self.channel.console.height - 1

        total = sum(heights)
        dropped = 0
        if total > budget:
            # the ".. N lines above" marker itself costs a line
            while total + 1 > budget and len(lines) > 1:
                total -= heights.pop(0)
                lines.pop(0)
                dropped += 1
            lines.insert(0, rich.text.Text(f"  .. {dropped} lines above", style="dim"))
        return lines

class Cli(core.channel.Channel):
    """A CLI channel for openlumara"""

    running = True

    settings = {
        "show_reasoning": {
            "description": "Whether to show the model's internal reasoning process within sent messages. Works in both streaming mode and non-streaming mode",
            "default": False
        },
        "stream_tool_calls": {
            "description": "Whether to stream tool call arguments as they are written by the AI. Extremely useful when using toolcalls with long content, such as when using the Coder to write code",
            "default": True
        },
        "show_steps": {
            "description": "Show the AI's process as a live-updating list of steps instead of a flat text stream",
            "default": True
        },
        "accent_color": {
            "description": "Accent color (as hex code) to use for various UI elements",
            "default": "#E0B0FF"
        },
        "prompt": {
            "description": "The prompt text you would like to appear when the CLI asks you for input",
            "default": "user>"
        },
        "show_status_bar": {
            "description": "Whether to show a bar at the bottom of the CLI, with stuff like current token use, current model, etc",
            "default": True
        },
        "show_chat_title": {
            "description": "Whether to show the chat title in the bottom bar",
            "default": True,
            "depends": "show_status_bar"
        },
        "show_model_name": {
            "description": "Whether to show the model name in the bottom bar",
            "default": True,
            "depends": "show_status_bar"
        },
        "show_token_usage": {
            "description": "Whether to show the current token usage in the bottom bar",
            "default": True,
            "depends": "show_status_bar"
        },
        "show_api_url": {
            "description": "Whether to show the configured API URL in the bottom bar",
            "default": False,
            "depends": "show_status_bar"
        },
    }

    blurbs = [
        "making AI agents easy for everyday people since 2026",
        "the AI framework that puts local AI first",
        "because AI agents should be for more than just coding",
        "what are we doing today?",
        "Rose22 says: i liek stawrbery",
        "Rose22 says: remember to drink water!",
        "the \"open\" stands for open source",
        "where local AI is the #1 priority",
        "your sanctuary in a sea of vibecoded noise",
        "cats have claws too, not just lobsters. meow! :3",
        "fast, lightweight, and modular",
        "the AI agent that literally can't wreck your computer",
        "remember to hydrate!",
        "em dashes are annoying — don't be an em dash.",
        "press A to jump",
        "press B to crouch",
        "press START to play",
        "insert theme song here",
        "initializing artificial intelligence",
        "now you're thinking with portals",
        "pairs well with Qwen or Gemma!",
        "because the average person doesn't have datacenter amounts of VRAM",
        "fully local, fully private",
        "your data stays where it belongs - on your hardware",
        "fully open source, fully local, fully private"
    ]

    dependencies = ["prompt_toolkit", "rich"]

    async def on_ready(self):
        if not sys.stdout.isatty():
            return

        self.chat = None
        accent_color = self.config.get("accent_color") or "white"

        self.console = rich.console.Console()
        self.console.print(plaintext("-"*40))

        self.console.print(f"[{accent_color}]Welcome to OpenLumara[/]")
        self.console.print(f"[italic]{random.choice(self.blurbs)}[/]")
        self.console.print()

        if core.firstrun:
            self.console.print("-"*40)
            self.console.print("[bold]First start detected![/bold]")
            self.console.print("Welcome to OpenLumara! Here is a quick guide on how to get started:")
            if "webui" in self.manager.channels:
                webui_chan = self.manager.channels["webui"]
                self.console.print(f"1. Open the WebUI at the link indicated below")
                self.console.print("2. Click the gear icon inside the webUI (in the header above the chat) to open the Settings Panel")
                self.console.print("3. Navigate to the API tab, then get your API url from your preferred local AI server (such as llamacpp, lemonade, koboldcpp) or your cloud API")
                self.console.print("4. Verify the connection is good, then navigate to the Models tab and select your model")
                self.console.print("5. You're done. Enjoy!")
            self.console.print("-"*40)

        cmd_prefix = core.config.get("core", "cmd_prefix")

        self.console.print(f"Type {cmd_prefix}new to start a new session, {cmd_prefix}help for help, {cmd_prefix}chats to see your chats")
        self.console.print(f"Type {cmd_prefix}quit or {cmd_prefix}exit to quit")
        self.console.print(plaintext("-"*40))

        # install rich's traceback handler
        rich.traceback.install(show_locals=True)

        chat = await self.chats.get_focused()
        self._token_usage = await chat.context.get_total_tokens()

    async def on_system_prompt(self):
        return "This channel does not support markdown."

    def _ask(self, question: str, options: list):
        options_list = [(option, option) for option in options]
        options_list.append(("custom_answer", "Or type an answer.."))

        answer = prompt_toolkit.choice(
            message=question,
            options=options_list,
        )

        if answer is None:
            return None

        if answer.strip() == "custom_answer":
            session = prompt_toolkit.PromptSession()
            answer = None
            while not answer:
                try:
                    answer = session.prompt("What is your answer?> ")
                except KeyboardInterrupt:
                    return None

        return answer

    def _ask_multiple(self, question: str, options: list):
        self.console.print(question)

        for i, option in enumerate(options, start=1):
            self.console.print(f"  [cyan]{i}.[/cyan] {option}")

        hint = "select with comma-separated numbers" if options else "type your answer"
        self.console.print(f"  [dim]({hint}, and/or type extra text to add it as its own answer; empty to cancel)[/dim]")

        session = prompt_toolkit.PromptSession()
        try:
            raw = session.prompt("Answer> ").strip()
        except KeyboardInterrupt:
            return None

        if not raw:
            return None

        # numeric tokens map to options, anything else rides along as a custom answer part
        parts = [part.strip() for part in re.split(r"[,;]", raw) if part.strip()]
        picked = []
        for part in parts:
            if part.isdigit() and 1 <= int(part) <= len(options):
                option = options[int(part) - 1]
                if option not in picked:
                    picked.append(option)
            else:
                picked.append(part)

        return ", ".join(picked)

    async def on_ask(self, question: str, options: list, multiple_choice: bool = False):
        """
        this hook is defined in the `ui` module.
        it gets triggered by the `ui_ask` tool that the AI can call if that module is enabled
        """
        loop = asyncio.get_running_loop()

        live = getattr(self, "_ask_live", None)
        paused = live is not None and live.is_started
        if paused:
            live.stop()

        ask_fn = self._ask_multiple if multiple_choice else self._ask

        try:
            with prompt_toolkit.patch_stdout.patch_stdout(raw=True):
                answer = await loop.run_in_executor(None, ask_fn, question, options)
        finally:
            if paused:
                live.start()

        return answer

    async def on_confirm(self, message: str):
        """this hook is called by some modules, such as the host_shell module"""
        loop = asyncio.get_running_loop()
        live = getattr(self, "_ask_live", None)
        paused = live is not None and live.is_started
        if paused:
            live.stop()

        def _confirm(msg: str):
            answer = prompt_toolkit.prompt(f"{msg} (y/N)> ")
            if answer.strip().lower() in ('y', 'yes'):
                return True
            else:
                return False

        try:
            with prompt_toolkit.patch_stdout.patch_stdout(raw=True):
                answer = await loop.run_in_executor(None, _confirm, message)
        finally:
            if paused:
                live.start()

        return answer

    def _wizard_step_name(self, step, idx):
        return step.get("title") or f"Step {idx + 1}"

    def _wizard_text(self, question, field):
        parts = [question, field.get("label") or field.get("name") or ""]
        hint = field.get("description") or field.get("placeholder") or ""
        if field.get("type") in ("number", "slider"):
            bounds = ", ".join(f"{k}: {field[k]}" for k in ("min", "max", "step") if field.get(k) is not None)
            if bounds:
                hint = f"{hint} ({bounds})".strip()
        if hint:
            parts.append(hint)
        return "\n\n".join(p for p in parts if p)

    def _wizard_missing(self, field, value):
        if not field.get("required"):
            return False

        ftype = field.get("type") or "text"
        if ftype == "checkbox":
            return not value
        if ftype == "multiselect":
            return not (isinstance(value, list) and len(value) > 0)

        return value is None or value == ""

    def _wizard_custom_input(self, title, text):
        return prompt_toolkit.shortcuts.input_dialog(title=title, text=text, default="").run()

    def _wizard_choice(self, title, text, opts, current, multi=False):
        custom = object()
        selected = current if isinstance(current, list) else ([] if not current else [current])
        values = [(o, o) for o in list(opts) + [v for v in selected if v not in opts]]
        values.append((custom, "Or type an answer.."))

        if multi:
            picked = prompt_toolkit.shortcuts.checkboxlist_dialog(
                title=title, text=text, values=values,
                default_values=selected).run()
            if picked is None or custom not in picked:
                return picked

            own = self._wizard_custom_input(title, text)
            if own is None:
                return None
            return list(dict.fromkeys([v for v in picked if v is not custom] + ([own] if own else [])))

        keys = [v for v, _ in values]
        sel = prompt_toolkit.shortcuts.radiolist_dialog(
            title=title, text=text, values=values,
            default=current if current in keys else None).run()
        if sel is custom:
            return self._wizard_custom_input(title, text)

        return sel

    def _wizard_field(self, step_name, question, field, current):
        ftype = (field.get("type") or "text").lower()
        opts = [str(o) for o in (field.get("options") or [])]
        text = self._wizard_text(question, field)

        if ftype in ("select", "radio") and opts:
            return self._wizard_choice(step_name, text, opts, current)

        if ftype == "multiselect" and opts:
            return self._wizard_choice(step_name, text, opts, current, multi=True)

        if ftype == "checkbox":
            return prompt_toolkit.shortcuts.yes_no_dialog(title=step_name, text=text).run()

        # shortcut: all remaining types (incl. textarea, date, time) are single-line prompts, upgrade to a TextArea dialog if multiline answers become needed
        return prompt_toolkit.shortcuts.input_dialog(
            title=step_name, text=text,
            default="" if current is None else str(current)).run()

    def _wizard_walk_step(self, idx, steps, answer):
        step = steps[idx]
        step_name = self._wizard_step_name(step, idx)
        if len(steps) > 1:
            step_name = f"{idx + 1}/{len(steps)} - {step_name}"

        question = step.get("question") or ""

        opts = [str(o) for o in (step.get("options") or [])]
        if opts:
            choice = self._wizard_choice(step_name, question, opts, answer["choice"])
            if choice is None:
                return False
            answer["choice"] = choice

        for field in step.get("fields") or []:
            if not isinstance(field, dict) or not field.get("name"):
                continue

            while True:
                value = self._wizard_field(step_name, question, field, answer["values"].get(field["name"]))
                if value is None:
                    return False
                if not self._wizard_missing(field, value):
                    answer["values"][field["name"]] = value
                    break

        return True

    def _wizard_summary(self, step, answer):
        parts = []
        opts = step.get("options") or []
        if answer.get("choice") is not None and opts:
            parts.append(str(answer["choice"]))

        for field in step.get("fields") or []:
            name = field.get("name") if isinstance(field, dict) else None
            if not name or name not in answer["values"]:
                continue

            value = answer["values"][name]
            label = field.get("label") or name
            if field.get("type") == "checkbox":
                if value:
                    parts.append(label)
            elif isinstance(value, list):
                if value:
                    parts.append(f"{label}: {', '.join(str(v) for v in value)}")
            elif value is not None and value != "":
                parts.append(f"{label}: {value}")

        return " - ".join(parts) if parts else "(no answer)"

    def _wizard_review(self, title, steps, answers):
        values = [(i, f"{self._wizard_step_name(step, i)}: {self._wizard_summary(step, answer)}") for i, (step, answer) in enumerate(zip(steps, answers))]
        values.append((len(steps), "Finish"))

        return prompt_toolkit.shortcuts.radiolist_dialog(
            title=title, text="Pick a step to go back and edit, or finish.", values=values).run()

    def _wizard_coerce(self, field, value):
        ftype = (field.get("type") or "text").lower()

        if ftype in ("number", "slider"):
            if value is None or value == "":
                return field.get("min", 0) if ftype == "slider" else None
            try:
                n = float(value)
            except (TypeError, ValueError):
                return value
            if ftype == "slider":
                if field.get("min") is not None:
                    n = max(float(field["min"]), n)
                if field.get("max") is not None:
                    n = min(float(field["max"]), n)
            return int(n) if n.is_integer() else n

        if ftype == "multiselect":
            return value if isinstance(value, list) else ([value] if value else [])
        if ftype == "checkbox":
            return bool(value)

        return "" if value is None else value

    def _wizard_result(self, steps, answers):
        def step_result(step, answer):
            entry = {}
            opts = step.get("options") or []
            if answer.get("choice") is not None and opts:
                entry["choice"] = answer["choice"]
            for field in step.get("fields") or []:
                if isinstance(field, dict) and field.get("name"):
                    entry[field["name"]] = self._wizard_coerce(field, answer["values"].get(field["name"]))
            return entry

        if len(steps) == 1:
            return step_result(steps[0], answers[0])

        return {self._wizard_step_name(step, i): step_result(step, answer) for i, (step, answer) in enumerate(zip(steps, answers))}

    def _run_wizard(self, title, steps):
        steps = [s for s in (steps or []) if isinstance(s, dict)]
        answers = [{"choice": None, "values": {}} for _ in steps]

        try:
            for i in range(len(steps)):
                if not self._wizard_walk_step(i, steps, answers[i]):
                    return {"cancelled": True}

            if len(steps) > 1:
                while True:
                    pick = self._wizard_review(title, steps, answers)
                    if pick == len(steps):
                        break
                    if pick is None:
                        return {"cancelled": True}
                    if not self._wizard_walk_step(pick, steps, answers[pick]):
                        return {"cancelled": True}
        except KeyboardInterrupt:
            return {"cancelled": True}

        return self._wizard_result(steps, answers)

    async def on_wizard(self, title: str, steps: list):
        """
        this hook is defined in the `ui` module.
        it gets triggered by the `ui_wizard` tool that the AI can call if that module is enabled
        """
        loop = asyncio.get_running_loop()

        live = getattr(self, "_ask_live", None)
        paused = live is not None and live.is_started
        if paused:
            live.stop()

        try:
            with prompt_toolkit.patch_stdout.patch_stdout(raw=True):
                answer = await loop.run_in_executor(None, self._run_wizard, title, steps)
        finally:
            if paused:
                live.start()

        return answer

    async def _get_input(self):
        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(None, input, "user> ")

    def _get_accent_color(self):
        return self.config.get("accent_color") or "white"

    def _setup_history(self):
        history_file = os.path.join(core.get_data_path(), "cli_history")
        self.history = prompt_toolkit.history.FileHistory(str(history_file))

    def _token_bar(self, pct, width=10):
        pct = max(0, min(1, pct))  # clamp 0-1
        filled = int(pct * width)
        empty = width - filled

        accent_color = self._get_accent_color()
        return f"<style bg=\"{accent_color}\">" + ("▓" * filled) + "</style>" + ("░" * empty)

    def bottom_bar(self):
        if not self.config.get("show_status_bar"):
            return None

        chat_title = "New chat"
        if self.chat:
            chat_title = self.chat.get('title') or "New chat"

        model = self.manager.API.get_model() or "model not set"
        max_tokens = core.config.get('api', 'max_context')
        api_url = core.config.get('api', 'url')

        # apparently this is vulnerable to HTML injection
        # so we need to escape it
        chat_title = prompt_toolkit.formatted_text.html.html_escape(chat_title)
        model = prompt_toolkit.formatted_text.html.html_escape(model)
        api_url = prompt_toolkit.formatted_text.html.html_escape(api_url)

        tokens_percent = self._token_usage / max_tokens
        token_bar = self._token_bar(tokens_percent, width=20)

        title_str = chat_title[:25] + (".." if len(chat_title)>25 else "") if self.config.get("show_chat_title") else ""
        model_str = f"▣ {model}" if self.config.get("show_model_name") else ""
        token_bar_str = f"◉ Tokens: {token_bar} {self._token_usage}/{max_tokens}" if self.config.get("show_token_usage") else ""
        api_url_str = f"⇄ {api_url}" if self.config.get("show_api_url") else ""

        total_bar = [s for s in (title_str, model_str, token_bar_str, api_url_str) if s]
        total_bar_str = " | ".join(total_bar)
        return prompt_toolkit.formatted_text.HTML(total_bar_str)

    async def on_stream(self, chat, stream):
        if self.config.get("show_steps"):
            return await self._on_stream_steps(stream)
        return await self._on_stream_classic(stream)

    # step-based streaming via core/turns.py, rendered live with rich.live.
    async def _on_stream_steps(self, stream):
        accent_color = self._get_accent_color()
        view = StepTreeView(self)

        live = None
        self._ask_live = None
        def repaint():
            nonlocal live
            if live is None:
                live = rich.live.Live(
                    view.render(live=True),
                    console=self.console,
                    refresh_per_second=60,
                    transient=True,
                    vertical_overflow="ellipsis",
                )
                live.start()
                self._ask_live = live
            else:
                live.update(view.render(live=True))

        cancelled = False
        error_text = None

        try:
            async for event in self.turncollector.group_stream(stream):
                event_type = event.get("type")

                if event_type == "step":
                    view.update_step(event.get("content"))
                    repaint()
                elif event_type == "final":
                    view.set_final(event.get("content") or [])
                    repaint()
                elif event_type in ("step_delta", "final_delta"):
                    # since we already have the latest content due to
                    # python passing objects as references,
                    # we can just repaint and the new content shows up
                    if event_type == "step_delta" and (event.get("content") or {}).get("step") not in view.steps:
                        continue
                    if event_type == "final_delta" and not view.final_messages:
                        continue
                    
                    view.dirty += 1
                    repaint()
                else:
                    token = event.get("content") or {}
                    token_type = token.get("type")

                    if token_type == "prompt_progress":
                        progress = token.get("content") or {}
                        view.set_progress("Processing..", progress.get("percent"))
                        repaint()
                    elif token_type == "model_load_progress":
                        content = token.get("content") or {}
                        model_name = (content.get("model") or "").split("/")[-1]
                        labels = {"queued": "Queued", "downloading": "Downloading"}
                        label = labels.get(content.get("status"), "Loading")
                        desc = f"{label} {model_name}" if model_name else f"{label} model"
                        view.set_progress(desc, content.get("percent"))
                        repaint()
                    elif token_type == "error":
                        error_text = token.get("content")
                        break
                    # user_message / token_usage / timings: nothing to render
        except asyncio.CancelledError:
            cancelled = True
        except KeyboardInterrupt:
            cancelled = True
        finally:
            if live is not None:
                live.stop()
            self._ask_live = None
            self._token_usage = await self.chat.context.get_total_tokens()

        # permanent reprint: the settled step tree first,
        # then the answer itself
        if view.order:
            self.console.print(view.render(live=False, collapsed=True))
            self.console.print()

        if error_text is not None:
            self.console.print(f"[red][bold]ERROR:[/bold] {error_text}[/red]")
            return
        if cancelled:
            self.console.print(f"[{accent_color}]cancelled.[/]")
            return

        printed_any = False
        for message in view.final_answer_messages():
            content = message.get("content") or ""
            if message.get("is_cmd"):
                self.console.print(plaintext(content))
            else:
                self.console.print(rich.markdown.Markdown(content))
            printed_any = True

        if printed_any:
            self.console.print()

    async def _on_stream_classic(self, stream):
        accent_color = self._get_accent_color()

        processing_prompt = False
        first_processing_prompt = True
        progress = rich.progress.Progress(expand=False, transient=False)
        progress_task = None

        # tracks whether we're tracking llamacpp router model loading progress,
        # or prompt processing progress
        bar_mode = None

        def show_bar(mode, description):
            nonlocal processing_prompt, progress_task, first_processing_prompt, bar_mode

            if not processing_prompt:
                if not first_processing_prompt:
                    # create a newline so that the progress bar doesnt replace the content
                    self.console.print()
                first_processing_prompt = False

                progress.start()
                progress_task = progress.add_task(f"[{accent_color}]{description}", total=1)
                processing_prompt = True
            elif bar_mode != mode:
                progress.update(progress_task, description=f"[{accent_color}]{description}")

            bar_mode = mode

        def hide_bar():
            nonlocal processing_prompt, progress_task, bar_mode

            if processing_prompt:
                # remove the progress bar upon receival of the first non-progress token
                progress.remove_task(progress_task)
                progress.stop()
                processing_prompt = False
                bar_mode = None

        # sending_prompt = True
        # sending = rich.status.Status("Sending", console=self.console)
        # sending.start()

        show_reasoning = self.config.get("show_reasoning")

        strings = {
            "thinking_header": "Thinking:",
            "thinking_newline": "\n-> ",
            "conclusion_header": "",
            "separator": "-"*8 if show_reasoning else "",
            "tool_call_header": "🔧 calling tool {tool_name}"
        }

        if not show_reasoning:
            reasoning_indicator = rich.status.Status("Thinking..", console=self.console)
        reasoning_indicator_started = False

        final_reasoning = []
        final_content = []

        try:
            async for token in self.format_stream_for_text(
                stream,
                use_markdown=False,
                strings=strings,
                show_indicators=False
            ):
                token_type = token.get("type")
                token_content = token.get("content")

                if token_type == "error":
                    self.console.print(f"[red][bold]ERROR:[/bold] {token_content}[/red]")
                    continue
                elif token_type in ("user_message", "token_usage"):
                    continue

                # if sending_prompt:
                #     sending.stop()
                #     sending_prompt = False

                if token_type == "prompt_progress":
                    show_bar("prompt", "Processing..")

                    cache = token_content.get("cache") or 0
                    processed = (token_content.get("processed") or 0) - cache
                    total = (token_content.get("total") or 0) - cache

                    progress.update(progress_task, completed=(processed / total) if total > 0 else 0, refresh=True)
                elif token_type == "model_load_progress":
                    model_name = (token_content.get("model") or "").split("/")[-1]

                    labels = {
                        "queued": "Queued",
                        "downloading": "Downloading",
                    }
                    label = labels.get(token_content.get("status"), "Loading")

                    desc = f"{label} {model_name}" if model_name else f"{label} model"

                    # stage = token_content.get("stage") or ""
                    # if stage:
                    #     desc += f" · {stage.replace('_', ' ')}"

                    show_bar("model_load", desc)

                    percent = token_content.get("percent")
                    progress.update(progress_task, completed=(percent / 100) if percent is not None else 0, refresh=True)
                elif processing_prompt:
                    hide_bar()

                if token_type == "reasoning":
                    final_reasoning.append(token_content)
                elif token_type == "content":
                    final_content.append(token_content)

                if token_type == "reasoning" and not show_reasoning:
                    if not reasoning_indicator_started:
                        reasoning_indicator.start()
                        reasoning_indicator_started = True
                elif token_type == "formatted":
                    if reasoning_indicator_started:
                        reasoning_indicator.stop()
                        reasoning_indicator_started = False

                    self.console.print(token_content, end="")
        except asyncio.CancelledError:
            self.console.print(f"\n[{accent_color}]cancelled.[/]")
            return
        except KeyboardInterrupt:
            self.console.print(f"\n[{accent_color}]cancelled.[/]")
            return
        finally:
            progress.stop()
            # sending.stop()

            if not show_reasoning:
                reasoning_indicator.stop()

            self._token_usage = await self.chat.context.get_total_tokens()

        self.console.print()

        msg = {"role": "assistant"}
        if final_reasoning:
            msg["reasoning_content"] = "".join(final_reasoning)
        if final_content:
            msg["content"] = "".join(final_content)

        return msg

    async def run(self):
        # auto disable when not run from a terminal
        if not sys.stdout.isatty():
            return False

        self._setup_history()

        prompt_session = prompt_toolkit.PromptSession(
            history=self.history,
            multiline=False,
            mouse_support=False,
            enable_system_prompt=True,
            enable_suspend=True,
            search_ignore_case=True,
            auto_suggest=prompt_toolkit.auto_suggest.AutoSuggestFromHistory(),
            style=prompt_toolkit.styles.Style.from_dict({
                "bottom-toolbar": "#0A0A0A bg:#777777"
            })
        )

        while self.running:
            try:
                optional_args = {}
                if self.config.get("show_status_bar"):
                    optional_args["bottom_toolbar"] = self.bottom_bar

                accent_color = self._get_accent_color()
                prompt_text = self.config.get("prompt")
                with prompt_toolkit.patch_stdout.patch_stdout(raw=True):
                    user_input = await prompt_session.prompt_async(
                        prompt_toolkit.formatted_text.HTML(f"<style fg=\"{accent_color}\">{prompt_text}</style> "),
                        set_exception_handler=False,
                        **optional_args
                    )
            except (KeyboardInterrupt, EOFError):
                self.console.print()
                await self.manager.shutdown()
                break

            if not user_input:
                continue

            # CLI channel just uses the chat focusing system
            # since we only have one chat active at a time
            chat = await self.chats.get_focused()
            self.chat = chat

            _, cmd, _ = await self.commands._extract_cmd(user_input)
            if cmd in ("quit", "exit"):
                await self.manager.shutdown()
                break

            await chat.push_stream(
                chat.send_stream(user_input, commands_authorized=True)
            )

    async def on_shutdown(self):
        # stop the input loop so that run() exits cleanly
        self.running = False

    async def on_push(self, chat, message: dict):
        accent_color = self._get_accent_color()
        self.console.print("-"*40)
        self.console.print(f"[{accent_color} bold]{message.get('content')}")
        self.console.print("-"*40)

        self._token_usage = await self.chat.context.get_total_tokens()

    def on_log(self, category: str, message: str):
        if category == "toolcall":
            # SKIP
            return

        if not hasattr(self, 'console'):
            return

        cat_str = rf"\[{category.upper()}] " if category else ""

        accent_color = self._get_accent_color()
        self.console.print(f"[bold {accent_color}]{cat_str}[/]{message}")
