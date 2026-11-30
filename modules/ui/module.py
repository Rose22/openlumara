import core
import asyncio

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
        }
    }

    @core.module.tool(bypass_timeout=True)
    async def ask(self, question: str, options: list = [], multiple_choice: bool = False):
        """
        Pops up interactive question prompt to the user. Use to gather user preferences or requirements, clarify ambiguous instructions, get decisions on implementation choices, or offer choices to user about direction to take. In addition to choices, will always let the user type a freeform answer.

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
            return "This channel does not support user presence monitoring. Continue autonomously."

        return await core.async_run_method(self.channel, "on_idle_check")


