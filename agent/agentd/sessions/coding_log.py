"""One short entry for each step of the user's coding sessions, from their hooks and logs."""
import json
import re
import time

from observation.blacklist import judges
from sessions.check_result import COUNT, TEST_CMD
from sessions.events import command_text, tool_category

TEXT_KEEP_S = 24 * 3600
KEEP_S = 50 * 3600  # the work record cuts yesterday's sessions from their first entry on, as it cut them then
FIELDS = ("prompt", "tool_input", "tool_response", "tool_output", "result", "last_assistant_message")
OUTPUTS = ("tool_response", "tool_output", "result")
OUTPUT_EDGE = 2048  # characters kept of each end of a tool's output before it is read
PROMPT_HEAD, PROMPT_TAIL = 1500, 500
AGENT_TEXT = 1500
COMMAND_TEXT = 160
LINE_TEXT = 300
COUNT_TEXT = 200
VERDICT = '{"risk_level":'  # what Codex's own reviewer answers on a command: no step of the work
EXIT = re.compile(r"(?:Error: )?Exit code:? (\d+)")
CD = re.compile(r"(?:cd (?:'[^']*'|\"[^\"]*\"|[^\s;&|]+)\s*(?:&&|;|\n)\s*)+")  # the folder a command goes to says less than the command
CD_FAILED = re.compile(r"^(?:\S+: )?(?:line \d+: )?\S*\bcd:(?:\d+:)? ", re.M)
PATCH_FILE = re.compile(r"^\*\*\* (?:Add|Update|Delete) File: (.+)$", re.M)
COLUMNS = ("id", "at", "agent", "session", "role", "tool", "cwd", "title", "bundle_id", "tag", "text")


class CodingLog:
    def __init__(self, db, blacklist, clock=time.time, titles=lambda agent, session: ()):
        """db: the activity store's connection. blacklist() -> the user's exclusions, None while none can be read.
        titles(agent, session) -> those the session has now."""
        self.db, self.lock, self.blacklist, self.clock, self.titles = db, db.lock, blacklist, clock, titles
        self.floor = float("-inf")  # clock time of the last delete; nothing from before it is stored
        self.revision = 0  # +1 at each change

    def add(self, character, event, body, *, title, bundle_id, mask, current):
        """The id of the entry, or None for a step that says nothing. current(): False once it must not be stored."""
        content = {key: clip(body[key]) if key in OUTPUTS else body[key] for key in FIELDS if body.get(key) is not None}
        if not content:
            return None
        # Whole, as a field's name can say that it holds a secret, and before anything is cut, so no half of one stays.
        content = json.loads(mask(json.dumps(content, ensure_ascii=False)))
        tag, text = line(event.kind, event.tool_name, content) or (None, _short(event.tool_name, content))
        row = (character, event.ts, event.source, event.session_id, event.kind, event.tool_name,
               *(value and mask(value) for value in (event.cwd, title)), bundle_id, tag, text)
        with self.lock:
            if event.ts <= self.floor or not current() \
                    or _hidden(self._hides(), {"agent": event.source, "bundle_id": bundle_id, "cwd": event.cwd}, (title,)):
                return None
            with self.db:
                ident = self.db.execute(f"INSERT INTO coding_entries (character_id, {', '.join(COLUMNS[1:])})"
                                        f" VALUES ({', '.join('?' * len(row))})", row).lastrowid
            self.revision += 1
        return ident

    def entries(self, character, since):
        """Oldest first."""
        return self._read("character_id = ? AND at >= ? ORDER BY at, id", (character, since))

    def prompts(self, since):
        return self._read("tag = 'user' AND at >= ? ORDER BY at, id", (since,))

    def get(self, character, ident):
        return next(iter(self._read("character_id = ? AND id = ?", (character, ident))), None)

    def search(self, character, query, since, before, limit):
        """[(id, at)] of the entries whose text holds query, older than before (at, "hook-<id>"), newest first."""
        with self.lock:
            return self.db.execute("SELECT id, at FROM coding_entries WHERE character_id = ? AND at >= ?"
                                   " AND (at, 'hook-' || id) < (?, ?) AND (?5 = '' OR instr(lower(text), lower(?5)))"
                                   " ORDER BY at DESC, 'hook-' || id DESC LIMIT ?6",
                                   (character, since, *before, query, limit)).fetchall()

    def _hides(self):
        lists = self.blacklist()
        return (lambda window: True) if lists is None else judges(lists)[0]

    def _read(self, where, args):
        with self.lock:
            rows = self.db.execute(f"SELECT {', '.join(COLUMNS)} FROM coding_entries WHERE {where}", args).fetchall()
        return self._judged(self._hides(), rows)[1]

    def _judged(self, hides, rows):
        """(the hidden ones, the others) of the entries in rows: each goes by every title its session has had, its "titles"."""
        if not rows:
            return [], []
        entries = [dict(zip(COLUMNS, row)) for row in rows]
        keys = {(entry["agent"], entry["session"]) for entry in entries}
        # A search checks a candidate at a time. Read all titles of its session, including those
        # outside the search window, without re-reading unrelated sessions for each hit.
        where, args = (" WHERE agent=? AND session=?", next(iter(keys))) if len(keys) == 1 else ("", ())
        with self.lock:
            stored = self.db.execute("SELECT DISTINCT agent, session, title FROM coding_entries" + where, args).fetchall()
        titles, parts = {}, ([], [])
        for agent, session, title in stored:
            titles.setdefault((agent, session), {None}).add(title)
        for key in keys:
            titles.setdefault(key, {None}).update(self.titles(*key))
        for entry in entries:
            entry["titles"] = titles[entry["agent"], entry["session"]]
            parts[not _hidden(hides, entry, entry["titles"])].append(entry)
        return parts

    def expire(self, now):
        with self.lock, self.db:
            self.db.execute("UPDATE coding_entries SET text = '', tag = NULL WHERE text != '' AND at < ?", (now - TEXT_KEEP_S,))
            self.db.execute("DELETE FROM coding_entries WHERE at < ?", (now - KEEP_S,))

    def clear(self, since=None, dry=False):
        if dry:
            with self.lock:
                return self.db.execute("SELECT COUNT(*) FROM coding_entries").fetchone()[0]
        return self._forget("at >= ?", (float("-inf") if since is None else since,))

    def delete_hidden(self, hides):
        with self.lock:
            rows = self.db.execute(f"SELECT {', '.join(COLUMNS)} FROM coding_entries").fetchall()
        gone = [entry["id"] for entry in self._judged(hides, rows)[0]]
        self._forget("id IN (SELECT value FROM json_each(?))", (json.dumps(gone),), floor=False)

    def _forget(self, where, args, floor=True):
        with self.lock:
            self.revision += 1
            if floor:
                self.floor = self.clock()
            with self.db:
                gone = self.db.execute(f"DELETE FROM coding_entries WHERE {where}", args).rowcount
            self.db.truncate_wal()
        return gone


def _hidden(hides, entry, titles):
    """A text rule also names the folder a session works in."""
    window = {"app": entry["agent"], "bundle_id": entry["bundle_id"], "url_host": None}
    return any(hides({**window, "title": text}) for text in (*titles, entry["cwd"]))


def clip(value):
    """The two ends of each long string in a tool's output; a second pass changes nothing."""
    if isinstance(value, str):
        return value if len(value) <= 2 * OUTPUT_EDGE else value[:OUTPUT_EDGE] + "…" + value[-OUTPUT_EDGE:]
    if isinstance(value, list):
        return [clip(v) for v in value]
    if isinstance(value, dict):
        return {k: clip(v) for k, v in value.items()}
    return value


def _output(value):
    if isinstance(value, str):
        return value
    if isinstance(value, dict) and any(isinstance(value.get(k), str) for k in ("stdout", "stderr")):
        return "\n".join(value[k] for k in ("stdout", "stderr") if isinstance(value.get(k), str))
    return "" if value is None else json.dumps(value, ensure_ascii=False)


def _paths(inputs, command):
    if isinstance(inputs, dict):
        path = next((inputs[k] for k in ("file_path", "notebook_path", "path") if isinstance(inputs.get(k), str)), None)
        if path:
            return [path]
        inputs = inputs.get("input") if isinstance(inputs.get("input"), str) else command or ""
    return PATCH_FILE.findall(inputs) if isinstance(inputs, str) else []


def _short(tool, content):
    """The text of a step the work record has no line for."""
    paths = _paths(content.get("tool_input"), None)
    return ": ".join(part for part in (tool, ", ".join(paths)) if part)[:LINE_TEXT]


def line(role, tool, content):
    """(tag, text) of one step in the work record, or None."""
    if role == "prompt_submit" and isinstance(content.get("prompt"), str):
        prompt = content["prompt"]
        return "user", prompt if len(prompt) <= PROMPT_HEAD + PROMPT_TAIL else (
            prompt[:PROMPT_HEAD] + "…" + prompt[-PROMPT_TAIL:])
    if role in ("stop", "subagent_stop"):
        message = content.get("last_assistant_message") or content.get("result")
        if role == "subagent_stop" and isinstance(message, str) and message.startswith(VERDICT):
            return None
        return ("agent", message[:AGENT_TEXT]) if isinstance(message, str) and message else None
    if not tool:
        return None
    inputs = content.get("tool_input")
    command = command_text(inputs)
    output = _output(content.get("tool_response", content.get("tool_output")))
    if command and (cd := CD.match(command)) and not CD_FAILED.search(output):
        command = command[cd.end():]
    code = EXIT.match(output.lstrip())
    failed = code is not None and code[1] != "0" or (
        isinstance(content.get("tool_response"), dict) and content["tool_response"].get("is_error") is True)
    if command and TEST_CMD.search(command):
        counts = [text.strip()[:COUNT_TEXT] for text in output.splitlines() if COUNT.search(text.strip())][-3:]
        outcome = " | ".join(counts) if counts else f"exit {code[1]}" if code else "failed" if failed else ""
        return "check", (command[:COMMAND_TEXT] + (" → " + outcome if outcome else ""))[:LINE_TEXT]
    if failed:
        target = command or ", ".join(_paths(inputs, None)) or tool
        return "fail", f"{tool}: {target[:COMMAND_TEXT]} → {output.strip()[-COMMAND_TEXT:]}"[:LINE_TEXT]
    paths = _paths(inputs, command) if tool_category(tool) == "write" or command and PATCH_FILE.search(command) else []
    if paths:
        return "edit", ", ".join(paths)[:LINE_TEXT]
    return ("cmd", command[:COMMAND_TEXT]) if command else None
