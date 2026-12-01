import core
import asyncio
import re

class ui(core.module.Module):
    """Lets your AI call tools that lets it ask you questions and do various other UI-related things. channel-agnostic, each channel can implement its own UI for these tools"""

    # this module marks the moment where i suddenly realized how i could
    # extend channels with new on_whatever() event hooks
    # without having to hardcode them into core/channel.py

    category = "core"

    settings = {
        "enable_questions": {
            "description": "Whether to let your AI ask you questions mid-session using a tool",
            "default": True
        },
        "enable_wizards": {
            "description": "Whether to let your AI pop up wizards (step-by-step setup forms)",
            "default": True
        }
    }

    async def on_ready(self):
        if not self.config.get("enable_questions"):
            self.disabled_tools.append("ask")
        if not self.config.get("enable_wizards"):
            self.disabled_tools.append("wizard")

    @core.module.tool(bypass_timeout=True)
    async def ask(self, question: str, options: list = [], multiple_choice: bool = False):
        """
        Pops up interactive question prompt to the user. If planning to ask many questions, use the wizard instead. Use to gather user preferences or requirements, clarify ambiguous instructions, get decisions on implementation choices, or offer choices to user about direction to take. In addition to choices, will always let the user type a freeform answer.

        Args:
            question: Question as string
            options: List of strings. Can leave blank to offer only freeform input.
            multiple_choice: Determines if allow selecting multiple choices
        """
        if not hasattr(self.channel, "on_ask"):
            return "This channel does not have an on_ask() method implemented. Ask the user your question manually."

        # filter out any empty options
        options = [opt for opt in options if opt.strip()]

        return await core.async_run_method(self.channel, "on_ask", question=question, options=options, multiple_choice=multiple_choice)

    @core.module.tool
    async def check_if_user_present(self):
        """Checks if user is present. Use to determine whether user should be prompted, or if not present, continue autonomously."""
        if not hasattr(self.channel, "on_idle_check"):
            # if the channel doesnt support idle checking, just pretend the user is present
            return True

        return await core.async_run_method(self.channel, "on_idle_check")

    @core.module.tool(bypass_timeout=True)
    async def confirm(self, prompt: str):
        """Asks user for explicit yes/no confirmation. Always use before dangerous or irreversible action."""
        if not hasattr(self.channel, "on_confirm"):
            return "This channel does not have an on_confirm() method implemented. Ask the user for confirmation manually."

        approved = await core.async_run_method(self.channel, "on_confirm", prompt)
        return "approved" if approved else "rejected"

    @core.module.tool(bypass_timeout=True)
    async def wizard(self, title: str, steps: list):
        """
        Pops up multi-step guided flow (wizard) with back/next navigation. Use whenever request naturally breaks into multiple steps that require user input or decisions along the way. Think of it as multi-question form. If user needs make choices, provide values, or confirm things one at a time, wizard is the right tool. Prefer it over asking questions one-by-one in chat or dumping wall of instructions. Example triggers: creating a new application or website, configuring anything, setting anything up, installing anything, help with setup or configuration or installation, help with operating system or computer

        Args:
            title: Heading shown on top of the wizard
            steps: Ordered list of step definitions, each a dict with: title, question, fields (list of dicts). each field in fields is a dict that follows format: {name, label, type: text|textarea|number|select|radio|multiselect|checkbox|date|time|slider, required?, default?, placeholder?, description? (hint under field), options? (for select/radio/multiselect), min/max/step? (for number/slider)}
        """
        if not hasattr(self.channel, "on_wizard"):
            return "This channel does not have an on_wizard() method implemented. Ask the user your questions manually."

        cleaned_steps = []
        for step in steps:
            if isinstance(step, dict) and isinstance(step.get("title"), str):
                cleaned = re.sub(r"^\s*(step\s*)?\d+\s*[.)::\-–]\s*", "", step["title"], flags=re.IGNORECASE).strip()
                step = {**step, "title": cleaned or step["title"]}
            cleaned_steps.append(step)

        return await core.async_run_method(self.channel, "on_wizard", title=title, steps=cleaned_steps)



