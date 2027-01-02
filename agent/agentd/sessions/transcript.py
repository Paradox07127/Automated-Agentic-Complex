"""What was said and done in one of the user's coding sessions, read from the log its own app keeps."""
import glob
from itertools import tee
import json
import os
import re

from infra.platform import open_private_file
from sessions.claude_log import _texts, epoch
from sessions.codex_log import CodexLog, _output, _prompt
from sessions.events import _blocks, command_text
from sessions.logs import _parse, claude_projects, codex_home
from sessions.titles import INTERRUPTED, MACHINE_BLOCK
from sessions.turn_result import last_turn

CHUNK = 1 << 20  # bytes read at a time
# Characters kept of a step, half at each end: a failed run says why at its end.
REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>\s*", re.S)
KEPT = {"user": 4000, "agent": 4000, "tool": 400, "result": 2000}


def find(source, session_id):
    """The path of the session's log, or None."""
    name = glob.escape(session_id)
    if source == "claude":
        patterns = [os.path.join(glob.escape(os.path.expanduser(claude_projects())), "*", name + ".jsonl")]
    else:
        home = glob.escape(os.path.expanduser(codex_home()))
        patterns = [os.path.join(home, folder, "**", f"rollout-*{name}.jsonl") for folder in ("sessions", "archived_sessions")]
    return next((path for pattern in patterns for path in glob.iglob(pattern, recursive=True)), None)


def _call(ident, name, given):
    text = command_text(given) or (given if isinstance(given, str) else json.dumps(given, ensure_ascii=False))
    return {"role": "tool", "text": text, "id": ident, "name": name, "input": given}


def _typed(record, text, pictured=False):
    """Claude Code also writes its notices, a plug-in's prompt and a command's output as the user's."""
    human = (record.get("origin") or {}).get("kind", "human") == "human"
    text = REMINDER.sub("", text)
    return [{"role": "user", "text": text}] if human and (pictured or MACHINE_BLOCK.sub("", text).strip()) else []


def _claude(record):
    if any(record.get(key) is True for key in ("isSidechain", "isMeta", "isCompactSummary")):
        return []
    added = record.get("attachment")
    if isinstance(added, dict) and added.get("type") == "queued_command":  # written while the agent worked
        prompt = added["prompt"]
        said = _typed(added, prompt if isinstance(prompt, str) else _texts(prompt))
        return [{**part, "added": True} for part in said]
    message = record.get("message")
    if record.get("type") not in ("user", "assistant") or not isinstance(message, dict):
        return []
    content, said = message.get("content"), []
    blocks = _blocks(content)
    text = content if isinstance(content, str) else _texts(blocks)
    pictured = any(b.get("type") in ("image", "document") for b in blocks)
    if record["type"] == "user" and (text or pictured) and not any(b.get("type") == "tool_result" for b in blocks):
        if INTERRUPTED.fullmatch(text.strip()):
            return [{"role": "end", "end": "interrupted"}]
        return _typed(record, text, pictured)
    if record["type"] == "assistant" and text:
        said.append({"role": "agent", "text": text})
    for block in blocks:
        kind = block.get("type")
        if kind == "tool_use":
            said.append(_call(block["id"], block["name"], block.get("input")))
        elif kind == "tool_result":
            body = block.get("content")
            result = record.get("toolUseResult")
            said.append({"role": "result", "id": block["tool_use_id"], "ok": not block.get("is_error"),
                         "task_id": (result.get("task") or {}).get("id") if isinstance(result, dict) else None,
                         "text": body if isinstance(body, str) else _texts(body or [])})
    if record.get("isApiErrorMessage"):
        said.append({"role": "end", "end": "failed"})
    elif message.get("stop_reason") == "end_turn":
        said.append({"role": "end", "end": "done"})
    return said


def _codex(record):
    item = record.get("payload")
    if not isinstance(item, dict):
        return []
    kind = item.get("type")
    if record.get("type") == "event_msg":
        if kind == "task_complete":
            return [{"role": "end", "end": "done", "said": item.get("last_agent_message")}]
        if kind == "turn_aborted":
            return [{"role": "end", "end": "interrupted"}]
        if kind == "error":
            return [{"role": "end", "end": "failed"}]
        if kind == "item_completed":
            return _codex_item(item["item"])
    if record.get("type") != "response_item":
        return []
    if kind == "message" and item.get("role") == "user":
        blocks = _blocks(item.get("content"))
        text = _prompt(blocks)
        pictures = bool(blocks) and all(b.get("type") == "input_image" for b in blocks)
        return [{"role": "user", "text": text or ""}] if text or pictures else []
    if kind == "message" and item.get("role") == "assistant":
        return [{"role": "agent", "text": _output(item.get("content"))}]
    if kind == "function_call" and item["name"] == "update_plan":
        return [_call(item["call_id"], item["name"], _parse(item["arguments"])), {"role": "result", "id": item["call_id"], "ok": True}]
    return []


def _codex_item(item):
    """The calls themselves are JavaScript that may run several tools; each tool's end has a record of its own."""
    if item["type"] == "CommandExecution":
        code, argv = item["exit_code"], item["command"]
        line = argv[-1] if argv[-2:-1] and argv[-2].lower() in ("-c", "-lc", "-command", "/c") else argv
        return [_call(item["id"], "exec_command", {"cmd": line}),
                {"role": "result", "id": item["id"], "text": item["aggregated_output"], "ok": code in (0, None), "exit_code": code}]
    if item["type"] == "FileChange":
        paths = list(item["changes"])
        return [{"role": "tool", "text": ", ".join(paths), "id": item["id"], "name": "apply_patch", "input": {"paths": paths}},
                {"role": "result", "id": item["id"], "ok": item["status"] == "completed"}]
    return []


STEPS = {"claude": _claude, "codex": _codex}


def _backwards(stream, end):
    """(offset, line) of each line before the byte end, the last one first."""
    held = b""
    while end:
        start = max(0, end - CHUNK)
        stream.seek(start)
        held = stream.read(end - start) + held
        first, *lines = held.split(b"\n")
        at = start + len(held)
        for line in reversed(lines):
            at -= len(line)
            yield at, line
            at -= 1
        held, end = first, start
    yield 0, held


def _in_folders(lines):
    """(offset, line, record) of a Claude Code log's lines, the last first. A record without a folder gets the last one named before it."""
    bare = []
    for at, line in lines:
        record = _parse(line)
        if record is None:
            continue
        if not record.get("cwd"):
            bare.append((at, line, record))
            continue
        for offset, text, later in bare:
            yield offset, text, {**later, "cwd": record["cwd"]}
        bare = []
        yield at, line, record
    yield from bare


def _ends(text, kept):
    return text if len(text) <= kept else text[:kept // 2] + "…" + text[-kept // 2:]


def _said(part, mask):
    """What a step says. Its tool's name stays out of the mask, which finds a secret by its field only in whole JSON."""
    if part["role"] == "tool":
        return f'{part["name"]}: {mask(command_text(part["input"], mask=mask) or part["text"])}'
    return mask(part["text"])


def records(path, source, spans, excluded=lambda cwd: False):
    """(byte after the line, time, parts) for each shared record, newest first. excluded(cwd): whether nothing done in it is read."""
    if not spans:
        return
    with os.fdopen(open_private_file(path, os.O_RDONLY), "rb") as stream:
        start, folder = 0, None
        if source == "codex":
            log = CodexLog()
            log.feed(_parse(stream.readline()))
            if log.agent_id or log.own:
                return
            # A fork starts with a second session_meta and a copy timestamped as new.
            second = _parse(stream.readline())
            if second and second.get("type") == "session_meta":
                log.feed(second)
                while log.copied:
                    line = stream.readline()
                    if not line:
                        return
                    log.feed(_parse(line))
                start, folder = stream.tell(), log.cwd
        # Steps whose call, or for Codex whose folder too, stands earlier in the log, and {id: the latest time its call can have}.
        held, waits = [], {}
        lines = _backwards(stream, stream.seek(0, os.SEEK_END))
        for at, line, record in _in_folders(lines) if source == "claude" else ((at, line, _parse(line)) for at, line in lines):
            if at < start:
                break
            if source == "codex" and record and record.get("type") in ("session_meta", "turn_context"):
                if not isinstance(cwd := (record.get("payload") or {}).get("cwd"), str):
                    continue
                if not excluded(cwd):
                    yield from held
                held, waits = [], {}
                continue
            when = record and epoch(record.get("timestamp"))
            if when is None:
                continue
            try:
                parts = STEPS[source](record)
                began, called = when, {part["id"] for part in parts if part["role"] == "tool"}
                if source == "codex":
                    item = record["payload"]
                    began = item["started_at_ms"] / 1000 if "started_at_ms" in item else when
                    # A command has another id than the call that ran it: the last one before it began that is no wait for it.
                    called = {ident for ident, latest in waits.items() if when <= latest} \
                        if item["type"] in ("function_call", "custom_tool_call") and item["name"] != "wait" else set()
            except (AttributeError, IndexError, KeyError, TypeError):  # another version of its app wrote it otherwise
                continue
            # Lines are not in the order of their times: a tool's result can carry the time its run began, hours before.
            shared = all(any(first <= time < last for first, last in spans) for time in (when, began)) and not excluded(record.get("cwd"))
            if not shared:  # a result repeats its command
                held = [(end, time, [part for part in said if part.get("id") not in called]) for end, time, said in held]
            waits = {ident: latest for ident, latest in waits.items() if ident not in called}
            if shared and parts:
                held.append((at + len(line), when, parts))
                if source == "claude" or item["type"] == "item_completed":
                    waits |= {part["id"]: began for part in parts if part["role"] == "result"}
            if source == "claude" and not waits:
                yield from held
                held = []
        if not excluded(folder):
            yield from held


def read(path, source, spans, *, cwd, excluded, before=None, query="", room, mask):
    """The last turn, a page of steps oldest first, and the byte before which the next page starts."""
    latest, page = tee(records(path, source, spans, excluded))
    turn = last_turn(latest, cwd, mask)
    del latest
    steps, query = [], query.casefold()
    for offset, when, parts in page:
        if before is not None and offset > before:
            continue
        # Only words that are shown are found: a hit on a masked one would tell what it hides.
        said = [{"at": when, "role": part["role"], "text": _ends(text, KEPT[part["role"]])}
                for part in parts if part.get("text") and query in (text := _said(part, mask)).casefold()]
        room -= sum(len(step["text"]) for step in said)
        if said and steps and room < 0:
            return turn, steps[::-1], offset
        steps += reversed(said)
    return turn, steps[::-1], None
