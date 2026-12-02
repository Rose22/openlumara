def _fingerprint_context(self, context):
    # per-message snapshots + sha256 fingerprints of the exact dicts sent to the API.
    # snapshots are immutable JSON strings on purpose: the message dicts share nested
    # structures (tool_calls lists etc.) with the chat storage via shallow copies, so
    # holding dict references lets post-build mutations rewrite the "previous" state
    # in-place and hide the real diff.
    import hashlib

    snaps = []
    for msg in context:
        snaps.append(json.dumps(msg, sort_keys=True, ensure_ascii=False, default=str))
    hashes = [hashlib.sha256(s.encode("utf-8")).hexdigest() for s in snaps]
    return hashes, snaps

def _diff_text(self, a, b):
    """describe how two strings differ: lengths + first divergence + snippets"""
    n = min(len(a), len(b))
    i = 0
    while i < n and a[i] == b[i]:
        i += 1
    if i == n and len(a) != len(b):
        longer = b if len(b) > len(a) else a
        action = "grew" if len(b) > len(a) else "shrank"
        return f"{len(a)} -> {len(b)} chars ({action} by {abs(len(b) - len(a))}, common prefix intact) :: tail {longer[i:i+160]!r}"
    return f"{len(a)} -> {len(b)} chars, first diff at {i} :: was {a[i:i+160]!r} | now {b[i:i+160]!r}"

def _diff_message_snaps(self, prev_snap, cur_snap):
    """field-by-field diff between two immutable message snapshots.
    logs each changed field and returns (changed_fields, reason)."""
    try:
        p = json.loads(prev_snap)
        c = json.loads(cur_snap)
    except Exception:
        return [], "snapshot diff failed"

    changed_fields = []
    for key in sorted(set(p.keys()) | set(c.keys())):
        pv, cv = p.get(key), c.get(key)
        if pv == cv:
            continue
        changed_fields.append(key)
        if isinstance(pv, str) and isinstance(cv, str):
            self.channel.log("prompt-cache", f"    field {key!r}: {self._diff_text(pv, cv)}")
        else:
            ps = json.dumps(pv, ensure_ascii=False, default=str)
            cs = json.dumps(cv, ensure_ascii=False, default=str)
            if len(ps) > 200 or len(cs) > 200:
                self.channel.log("prompt-cache", f"    field {key!r}: {self._diff_text(ps, cs)}")
            else:
                self.channel.log("prompt-cache", f"    field {key!r}: was {ps} | now {cs}")

    reason = "message content mutated"
    if changed_fields == ["reasoning_content"]:
        reason = "reasoning_content text changed on a past message"
    elif changed_fields and set(changed_fields) <= {"tool_calls"}:
        reason = "tool_calls mutated in-place on a past message (shared nested reference!)"
    elif changed_fields == ["content"]:
        reason = "content text changed on a past message"

    return changed_fields, reason

def _diff_system_prompt(self, prev_snap, cur_snap):
    """line-level diff of two system prompt snapshots, so we can see exactly
    what changed rather than a character offset into a huge string"""
    import difflib

    try:
        p = json.loads(prev_snap).get("content") or ""
        c = json.loads(cur_snap).get("content") or ""
    except Exception:
        return

    if p == c:
        return

    # n=0: only the changed lines, no context padding
    diff_lines = [l for l in difflib.unified_diff(p.splitlines(), c.splitlines(), lineterm="", n=0)][2:]

    # collapse the @@ -x,y +a,b @@ hunk headers into the changed lines only
    changed = [l for l in diff_lines if not l.startswith("@@")]
    if not changed:
        return

    max_lines = 30
    self.channel.log("prompt-cache", f"  system prompt diff ({len(changed)} changed lines):")
    for line in changed[:max_lines]:
        self.channel.log("prompt-cache", f"    | {line[:300]}")
    if len(changed) > max_lines:
        self.channel.log("prompt-cache", f"    | .. {len(changed) - max_lines} more changed lines not shown")

async def _debug_prompt_cache_check(self, context, flags):
    """check if the context has changed in any way"""
    if not core.debug:
        return
    
    hashes, snaps = self._fingerprint_context(context)

    # the end prompt sits at the very end and legitimately changes every turn,
    # so it is excluded from the prefix comparison
    if flags[2]:  # end_prompt
        core_hashes = hashes[:-1]
        core_snaps = snaps[:-1]
    else:
        core_hashes = hashes
        core_snaps = snaps

    prev = self._prompt_cache_state.get(flags)

    if flags not in self._prompt_cache_state and len(self._prompt_cache_state) >= 8:
        self._prompt_cache_state.pop(next(iter(self._prompt_cache_state)))
    self._prompt_cache_state[flags] = {"hashes": hashes, "core": core_hashes, "snaps": core_snaps}

    if prev is None:
        return

    first_diff = None
    for i in range(min(len(prev["core"]), len(core_hashes))):
        if prev["core"][i] != core_hashes[i]:
            first_diff = i
            break

    if first_diff is None and len(core_hashes) >= len(prev["core"]):
        # pure append: prompt cache intact
        return

    reason = None
    expected = False

    if len(core_hashes) < len(prev["core"]) and core_hashes == prev["core"][len(prev["core"]) - len(core_hashes):]:
        reason = f"history trimmed from the front ({len(prev['core']) - len(core_hashes)} messages dropped)"
    elif len(core_hashes) < len(prev["core"]):
        # context shrank without a clean front-trim: almost certainly compression
        reason = "context compressed (history rewritten into a summary)"
        expected = True

    if reason is None and first_diff is not None:
        try:
            p_role = json.loads(prev["snaps"][first_diff]).get("role")
        except Exception:
            p_role = None
        if first_diff == 0 and p_role in ("system", "developer"):
            reason = "system prompt changed"
            expected = True
            self._diff_system_prompt(prev["snaps"][0], core_snaps[0])

    tag = "expected" if expected else "UNEXPECTED"

    if reason is not None:
        self.channel.log("prompt-cache", f"[{tag}] prompt cache invalidated :: {reason}")
        self.channel.log("prompt-cache", f"  first divergence at message index {first_diff} (core messages: {len(prev['core'])} -> {len(core_hashes)})")
        return

    # a previously-sent message changed. diff it field by field from the
    # immutable snapshots (immune to in-place mutation of the live dicts).
    changed_fields, reason = [], "unknown"
    if first_diff is not None and first_diff < len(prev["snaps"]) and first_diff < len(core_snaps):
        changed_fields, reason = self._diff_message_snaps(prev["snaps"][first_diff], core_snaps[first_diff])

    self.channel.log("prompt-cache", f"[UNEXPECTED] prompt cache invalidated :: {reason}")
    self.channel.log("prompt-cache", f"  first divergence at message index {first_diff} (core messages: {len(prev['core'])} -> {len(core_hashes)})")
    if changed_fields:
        self.channel.log("prompt-cache", f"  changed fields: {', '.join(changed_fields)}")
