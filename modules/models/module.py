import core

class Models(core.module.Module):
    """Lets you or the AI switch between AI models"""

    category = "core"

    settings = {
        "insert_current_model_into_system_prompt": {
            "description" :"Whether to make the AI aware of what model it's currently running on. Can help it stay grounded!",
            "default": True
        },
        "insert_available_models_into_system_prompt": {
            "description": "Whether to make the AI aware of what models are available for it to switch to. Allows you to simply ask the AI to switch to whatever model you want (example: `switch to Qwen3.5-9B`) and it'll just do it ",
            "default": False
        },
        "allow_ai_to_switch": {
            "description": "Whether to allow the AI to switch its model",
            "default": True
        }
    }

    async def on_ready(self):
        self.models = None

        if self.config.get("insert_available_models_into_system_prompt") or not self.config.get("allow_ai_to_switch"):
            self.disabled_tools.append("get_available")

        if not self.config.get("allow_ai_to_switch"):
            self.disabled_tools.append("switch")

    async def on_system_prompt(self):
        output = ""

        if self.config.get("insert_current_model_into_system_prompt"):
            current_model = self.manager.API.get_model()
            output += f"Current model: {current_model}"

        if self.config.get("insert_available_models_into_system_prompt"):
            if not self.models:
                try:
                    models = await self.manager.API.list_models()
                except core.api.APIError:
                    return output if output else None
                if not models:
                    return output if output else None
                self.models = models

            if len(self.models) > 1:
                output += f"\n\nModels you can switch to using the models_switch() toolcall: "
                output += ", ".join(self.models)

        return output or None

    async def _load_models(self):
        if not self.models:
            try:
                models = await self.manager.API.list_models()
            except core.api.APIError:
                return None
            if not models:
                return None
            self.models = models

    @core.module.tool
    async def get_available(self):
        """Returns a list of AI/LLM models available to switch to"""
        await self._load_models()

        if not self.models:
            return self.result("could not load the model list - is the API reachable?", success=False)

        output = []

        for model in self.models:
            output.append(str(model))

        return self.result(output)

    @core.module.command("model")
    async def model(self, args: list):
         """Switches to model <name>.
         Args:
             args: the model name or empty to show current model
         """
         if not args:
            return f"Current model: {self.manager.API.get_model()}"

         result = await self.switch(" ".join(args).strip())
         return result.get("content")
    @core.module.command("models")
    async def models(self, args: list):
        """Lists available models."""
        await self._load_models()
        if not self.models:
            return "could not load the model list - is the API reachable?"

        return "\n".join(self.models)+"\n\nUse `/model <name>` to switch to your model of choice"

    @core.module.tool
    async def switch(self, name: str):
        """Switches you to a different AI model"""
        await self._load_models()
        if not self.models:
            return self.result("could not load the model list - is the API reachable?", success=False)

        found = False
        found_id = None
        for model_id in self.models:
            if model_id.strip().lower() == name.strip().lower():
                found = True
                found_id = model_id

        if not found:
            if "get_available" in self.disabled_tools:
                return self.result("model does not exist. check the model list in your system prompt", success=False)
            return self.result("model does not exist. use models_get_available() first", success=False)

        core.config.config["model"]["name"] = found_id
        core.config.config.save()

        self.manager.API.set_model(found_id)

        return self.result(f"model has been switched to {found_id}", success=True)

