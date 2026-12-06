import core
import json

def estimate(data, count_words=False):
    """the function called all over the framework to count the token usage of any data. counts the tokens in a string or an entire chat completions messages object"""
    if isinstance(data, core.api.APIError):
        return 0

    try:
        if isinstance(data, str):
            if count_words:
                return len(data.split())
            else:
                # 1 token is roughly 4 characters for most English text
                return len(data) // 4
        elif isinstance(data, list):
            # thats a list of chat completions messages
            cleaned_messages = [
                {**msg, "content": [item for item in (msg.get("content") or []) if isinstance(item, dict) and item.get("type") == "text"]}
                if isinstance(msg, dict) and isinstance(msg.get("content"), list)
                else msg
                for msg in data
            ]
            data_str = json.dumps(cleaned_messages)
            if count_words:
                return len(data_str.split())
            else:
                return len(data_str)//4
        else:
            data_str = json.dumps(data)
            if count_words:
                return len(data_str.split())
            else:
                return len(data_str)//4
    except Exception as e:
        raise Exception(f"Error while counting tokens: {core.detail_error(e)}")

    return 0
