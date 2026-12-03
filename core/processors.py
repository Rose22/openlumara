"""functions that help process different types of content"""

import core

def sniff_mime(data: bytes) -> str:
    """Guess mime type from magic bytes"""
    if not data:
        return "application/octet-stream"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    if data[:4] in (b"II*\x00", b"MM\x00*"):
        return "image/tiff"
    if data.startswith(b"%PDF-"):
        return "application/pdf"
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio/wav"
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "audio/webm"  # matroska/webm EBML header
    if data[4:8] == b"ftyp":
        brand = data[8:12]
        if brand in (b"M4A ", b"M4B ", b"M4P ", b"mp42", b"isom", b"iso2"):
            return "audio/mp4"
    if data[0] == 0xFF and len(data) > 1 and (data[1] & 0xF6) == 0xF0:
        return "audio/aac"  # ADTS frame sync
    if data.startswith(b"OggS"):
        return "audio/ogg"  # opus/vorbis/speex all share this container
    if data.startswith(b"fLaC"):
        return "audio/flac"
    if data[4:8] == b"ID3\x0a" or (len(data) > 1 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return "audio/mpeg"
    return "application/octet-stream"

async def process_multimodal(channel, message: str = None, files: list = None) -> list:
    """
    Converts a list of file handler objects into an openAI API multimodal message object,
    allowing the AI to process images, audio, etc.

    For sending through chat.send() and chat.send_stream()

    Structure is:
    {
        "my_file.png": (file handler object),
        "my_audio.mp3": (file handler object),
        and so on
    }
    """
    content_blocks = []

    # if the message was a list... this was already multimodal, so dont modify
    if isinstance(message, list):
        return {"role": "user", "content": message}

    if not message and not files:
        # wtf why would you do that
        return None

    # if no files were provided, just return the content unmodified
    if not files:
        return {"role": "user", "content": message}

    filenames = []

    # otherwise add the text message as a text block
    if message:
        content_blocks.append({"type": "text", "text": message})
        filenames.append("") # so that indexes match

    format_map = {
        "audio/wav": "wav", "audio/mp3": "mp3", "audio/mpeg": "mp3",
        "audio/ogg": "ogg", "audio/flac": "flac",
        "audio/webm": "webm", "audio/mp4": "mp4", "audio/aac": "mp4",
    }

    message_dict = {"role": "user"}

    for filename, file_data in files.items():
        if not file_data:
            continue

        # let module hooks process files in their own way
        blocks = await module_process_upload(filename, file_data)
        if blocks:
            for module_name, block in blocks:
                content_blocks.append(block)
                filenames.append(f"{filename} (processed by {module_name})")
            continue

        mime_type = sniff_mime(file_data)

        if mime_type.startswith("image/"):
            b64 = base64.b64encode(file_data).decode("utf-8")
            content_blocks.append({
                "type": "image_url",
                "image_url": {"url": f"data:{mime_type};base64,{b64}"}
            })

        elif mime_type.startswith("audio/"):
            b64 = base64.b64encode(file_data).decode("utf-8")
            content_blocks.append({
                "type": "input_audio",
                "input_audio": {
                    "data": b64,
                    "format": format_map.get(mime_type, "wav")
                }
            })

        elif mime_type == "application/pdf":
            try:
                from pypdf import PdfReader
                reader = PdfReader(io.BytesIO(file_data))
                text_parts = []
                for page in reader.pages:
                    page_text = page.extract_text()
                    if page_text:
                        text_parts.append(page_text)
                combined = "\n\n".join(text_parts)
                content_blocks.append({
                    "type": "text",
                    "text": f"File: {filename}\n\n```pdf\n{combined}\n```"
                })
            except Exception as e:
                content_blocks.append({
                    "type": "text",
                    "text": f"[Error extracting PDF '{filename}': {e}]"
                })

        else:
            try:
                content_blocks.append({
                    "type": "text",
                    "text": f"File: {filename}\n\n```{file_data.decode('utf-8')}```"
                })
            except UnicodeDecodeError:
                content_blocks.append({
                    "type": "text",
                    "text": f"[Binary file: {filename}]"
                })

        filenames.append(filename)

    if content_blocks:
        message_dict["content"] = content_blocks
        message_dict["_metadata"] = {"filenames": filenames}
        return message_dict

    return {"role": "user", "content": message}

async def module_process_upload(channel, filename: str, file_data: bytes):
    """let modules replace multimodal content blocks with their own processed versions"""
    block_mods = []

    for module_name, module in channel.manager.modules.items():
        try:
            if asyncio.iscoroutinefunction(module.on_upload):
                block = await module.on_upload(filename, file_data)
                if block:
                    block_mods.append((module_name, block))
            else:
                block = module.on_upload(filename, file_data)
                if block:
                    block_mods.append((module_name, block))
        except Exception as e:
            channel.log("module error", f"{module_name}: in on_upload(): {core.detail_error(e)}")
            continue

    return block_mods

async def _render_tool_token(self, name: str, args_str: str) -> str:
    # 1. Handle tool switch
    if name != self._tool_state["name"]:
        self._tool_state["name"] = name
        self._tool_state["raw_args"] = ""
        self._tool_state["keys_state"] = {}
        return f"\n**Calling tool: {name}**"

    # 2. Parse partial JSON - handles incomplete/malformed streams
    delta = ""
    try:
        data = partial_json_parser.loads(args_str, allow_partial=partial_json_parser.Allow.ALL)
        if not isinstance(data, dict):
            data = {}
    except Exception as e:
        data = {}

    # 3. Delta comparison
    for key, value in data.items():
        val_str = json.dumps(value) if isinstance(value, (dict, list)) else str(value)
        prev_val = self._tool_state["keys_state"].get(key)

        if prev_val is None:
            delta += f"\n**{key}**: "
            if val_str:
                delta += val_str
            self._tool_state["keys_state"][key] = val_str
        elif val_str != prev_val:
            delta += val_str[len(prev_val):] if val_str.startswith(prev_val) else val_str
            self._tool_state["keys_state"][key] = val_str

    self._tool_state["raw_args"] = args_str
    return delta
