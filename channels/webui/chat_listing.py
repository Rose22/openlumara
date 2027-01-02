"""Chat list , search highlighting and day-grouping helpers."""

import re
import calendar
import datetime
import html as html_lib

import core

CHAT_LIST_FIELDS = (
    "id", "title", "category", "tags", "created", "updated",
    "messages_found", "message_snippets",
)

GENERATED_CHAT_ID_RE = re.compile(r"^[0-9A-HJKMNP-TV-Z]{8}$")

def is_custom_chat(chat):
    if (chat.get("metadata") or {}).get("custom_chat"):
        return True
    return not GENERATED_CHAT_ID_RE.match(str(chat.get("id") or ""))

# the backend-owned 'last opened' marker for special (service) chats.
# stored in the chat's own metadata, so it persists with the chat and
# needs no extra state file. the sidebar's 'new activity' dot is derived
# from chat.updated vs this - the frontend never computes it itself.
SEEN_FIELD = "webui_seen"

def chat_seen_at(chat):
    """the backend-recorded moment the user last opened this chat, or None"""
    return (chat.get("metadata") or {}).get(SEEN_FIELD)

def is_special_updated(chat):
    """True when the chat changed after the user last opened it.
    single source of truth for the sidebar's 'new activity' marker"""
    updated = chat.get("updated") or ""
    if not updated:
        return False

    seen = chat_seen_at(chat)
    return not seen or updated > seen

async def mark_chat_seen(chat_obj):
    """records that the user just opened this chat. only custom (service)
    chats carry the marker - regular chats never show one"""
    data = chat_obj.data
    if not is_custom_chat(data):
        return

    metadata = data.get("metadata")
    if metadata is None:
        metadata = {}
        data["metadata"] = metadata

    metadata[SEEN_FIELD] = datetime.datetime.utcnow().isoformat()
    await chat_obj.save()

def project_chat(chat, extra_fields=()):
    projected = {key: chat.get(key) for key in CHAT_LIST_FIELDS if key in chat}
    projected["custom"] = is_custom_chat(chat)
    for key in extra_fields:
        if key in chat:
            projected[key] = chat[key]
    return projected

def compile_highlight_regex(query):
    """the case-insensitive pattern matching a query's words, or None when
    there is nothing to match. compile it once per search, then pass it to
    highlight_query for every title and snippet. it matches RAW text: escaping
    happens per segment in highlight_query, so a query like 'amp' can never
    land inside an entity such as '&amp;'"""
    if not query:
        return None

    candidates = ([str(query).strip()] + core.search.normalize_words(query))[:12]
    pattern = "|".join(dict.fromkeys(
        re.escape(c) for c in candidates if c
    ))
    if not pattern:
        return None
    return re.compile(f"({pattern})", re.IGNORECASE)

def highlight_query(text, query, regex=None):
    """html-escaped text with case-insensitive query matches wrapped in <strong>.
    pass regex from compile_highlight_regex(query) when highlighting many texts"""
    if text is None:
        return None
    text = str(text)

    if regex is None:
        regex = compile_highlight_regex(query)
    if regex is None:
        return html_lib.escape(text, quote=True)

    parts = []
    last = 0
    for match in regex.finditer(text):
        parts.append(html_lib.escape(text[last:match.start()], quote=True))
        parts.append('<strong class="search-highlight">'
                     + html_lib.escape(match.group(1), quote=True)
                     + "</strong>")
        last = match.end()
    parts.append(html_lib.escape(text[last:], quote=True))
    return "".join(parts)

def day_label_from_key(key, tz_offset_min=0):
    """human-readable label for a day/week/month group key (see group_key_for_day)"""
    if not key:
        return "Undated"
    if key.startswith("last-week"):
        return "Last Week"

    parts = key.split("-")
    try:
        year = int(parts[0])
        month = int(parts[1])
        day = int(parts[2]) if len(parts) > 2 else 1
        date = datetime.date(year, month, day)
    except (ValueError, IndexError):
        return "Undated"

    # month group keys are 'YYYY-MM': always show the year, month groups
    # can span years and 'September' alone gets ambiguous
    if len(parts) == 2:
        return f"{calendar.month_name[month]} {year}"

    today = (datetime.datetime.utcnow() - datetime.timedelta(minutes=tz_offset_min)).date()
    diff_days = (today - date).days

    if diff_days == 0:
        return "Today"
    if diff_days == 1:
        return "Yesterday"
    if 1 < diff_days < 7:
        return date.strftime("%A")
    if date.year == today.year:
        return f"{calendar.month_name[month]} {day}"
    return f"{calendar.month_name[month]} {day}, {year}"

def chats_for_category(channel, category, tags=None):
    """get all chats in a category"""
    all_chats = channel.chats.get_all()
    if category:
        all_chats = [c for c in all_chats if c.get("category") == category]

    if tags:
        all_chats = [
            c for c in all_chats
            if all(t in (c.get("tags") or []) for t in tags)
        ]

    return all_chats

def local_day(updated_str, tz_offset_min):
    # naive UTC isoformat -> local date string 'YYYY-MM-DD'
    if not updated_str:
        return ""

    try:
        dt = datetime.datetime.fromisoformat(updated_str)
    except ValueError:
        return ""

    if dt.tzinfo is not None:
        dt = dt.astimezone(datetime.timezone.utc).replace(tzinfo=None)

    dt = dt - datetime.timedelta(minutes=tz_offset_min)
    return dt.date().isoformat()


def local_today(tz_offset_min):
    return (datetime.datetime.utcnow() - datetime.timedelta(minutes=tz_offset_min)).date()


# sidebar grouping tiers:
# - this week (Mon..today): one group per day ('YYYY-MM-DD')
# - last week (Mon..Sun):   one group, key 'last-week-<monday>'
# - older:                  one group per month ('YYYY-MM')
def week_starts(tz_offset_min):
    """(this Monday, last Monday) as 'YYYY-MM-DD'. compute once per request
    and pass them to group_key_for_day for every chat"""
    today = local_today(tz_offset_min)
    this_monday = today - datetime.timedelta(days=today.weekday())
    last_monday = this_monday - datetime.timedelta(days=7)
    return this_monday.isoformat(), last_monday.isoformat()

def group_key_for_day(day, this_monday, last_monday):
    """sidebar group key for a local 'YYYY-MM-DD' day ('' when undated)"""
    if not day:
        return ""
    if day >= this_monday:
        return day
    if day >= last_monday:
        return f"last-week-{last_monday}"
    return day[:7]


def _message_text(message):
    content = message.get("content", "")
    if isinstance(content, list):
        content = " ".join(
            part.get("text", "")
            for part in content
            if isinstance(part, dict) and part.get("type") == "text"
        )
    return content if isinstance(content, str) else ""


def latest_snippet(chat_obj, limit=140):
    """text of the newest non-tool message, for sidebar service previews"""
    try:
        # .data is already loaded by channel.chats.get(); Messages.get() is async and
        # just returns self.data anyway, so reading it directly avoids an un-awaited coroutine
        turns = chat_obj.messages.data
    except Exception:
        return ""

    for turn in reversed(turns):
        for message in reversed(turn.get("messages") or []):
            if message.get("role") == "tool":
                continue
            text = _message_text(message).strip()
            if text:
                return text[:limit] + ("..." if len(text) > limit else "")

    return ""
