import core
import rich

class NewchatsTest(core.channel.Channel):
    async def run(self):
        while True:
            print("---")
            user_input = input("what do you wanna fuck up today> ")
            async for token in self.send_stream(user_input):
                if token.get("type") in ("content", "reasoning"):
                    print(token.get("content"), end="", flush=True)
                elif token.get("type") == "tool_calls":
                    print(token)
