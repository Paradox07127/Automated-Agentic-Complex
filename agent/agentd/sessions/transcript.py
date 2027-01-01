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


def _typed(record, text):
    """Claude Code also writes its notices, a plug-in's prompt and a command's output as the user's."""
    human = (record.get("origin") or {}).get("kind", "human") == "human"
    text = REMINDER.sub("", text)
    return [{"role": "user", "text": text}] if human and MACHINE_BLOCK.sub("", text).strip() else []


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
    if record["type"] == "user" and text and not any(b.get("type") == "tool_result" for b in blocks):
        if INTERRUPTED.fullmatch(text.strip()):
            return [{"role": "end", "end": "interrupted"}]
        return _typed(record, text)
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
        text = _prompt(_blocks(item.get("content")))
        return [{"role": "user", "text": text}] if text else []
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
        turn = []  # of Codex, whose folder stands in the log before what was done in it
        for at, line in _backwards(stream, stream.seek(0, os.SEEK_END)):
            if at < start:
                break
            record = _parse(line)
            if source == "codex" and record and record.get("type") in ("session_meta", "turn_context"):
                if not isinstance(cwd := (record.get("payload") or {}).get("cwd"), str):
                    continue
                if not excluded(cwd):
                    yield from turn
                turn = []
                continue
            when = record and epoch(record.get("timestamp"))
            if when is None:
                continue
            # Lines are not in the order of their times: a tool's result can carry the time its run began, hours before.
            if not any(first <= when < last for first, last in spans) or excluded(record.get("cwd")):
                continue
            try:
                parts = STEPS[source](record)
            except (AttributeError, IndexError, KeyError, TypeError):  # another version of its app wrote it otherwise
                continue
            if parts and source == "codex":
                turn.append((at + len(line), when, parts))
            elif parts:
                yield at + len(line), when, parts
        if not excluded(folder):
            yield from turn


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
