import core
import asyncio

class ui(core.module.Module):
    """lets your AI call tools that lets it ask you questions and do various other UI-related things. channel-agnostic, each channel can implement its own UI for these tools"""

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
    async def ask(self, question: str, options: list):
        """
        Pops up interactive question prompt to the user. Use to gather user preferences or requirements, clarify ambiguous instructions, get decisions on implementation choices, or offer choices to user about direction to take.

        Args:
            question: question as string
            options: list of strings
        """
        if not hasattr(self.channel, "on_ask"):
            return "This channel does not have an on_ask() method implemented. Ask the user your question manually."

        return await core.async_run_method(self.channel, "on_ask", question=question, options=options)

    @core.module.tool
    async def check_if_user_present(self):
        """Checks if user is present. Use to determine whether user should be prompted, or if not present, continue autonomously."""
        if not hasattr(self.channel, "on_idle_check"):
            return "This channel does not support user presence monitoring. Continue autonomously."


