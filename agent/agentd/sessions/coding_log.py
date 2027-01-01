"""One short entry for each step of the user's coding sessions, from their hooks and logs."""
import json
import re
import time

from observation.attention import CLOCK_TICK
from observation.blacklist import judges
from sessions.check_result import COUNT, TEST_CMD
from sessions.events import command_output, command_text, tool_category
from sessions.titles import clean

TEXT_KEEP_S = 24 * 3600
KEEP_S = 50 * 3600  # the work record cuts yesterday's sessions from their first entry on, as it cut them then
OUTPUTS = ("tool_response", "tool_output", "result")
FIELDS = ("prompt", "tool_input", *OUTPUTS, "last_assistant_message")
OUTPUT_EDGE = 2048  # characters kept of each end of a tool's output before it is read
HEAD, TAIL = 1500, 500  # characters kept of each end of what the user or the agent said
SESSION_TITLE = 256  # characters kept of a name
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
        # Clock time of the last delete: nothing from before it is stored, and the log of a branched session copies old lines.
        # min: the clock may have been ahead at that delete and set right since.
        row = db.execute("SELECT at FROM coding_floor").fetchone()
        self.floor = float("-inf") if row is None else min(row[0], clock())
        self.revision = 0  # +1 at each change
        self._span = None  # only this process's open row can reach past its last heartbeat
        self._ended = None  # when that row ended, until this is stored
        self.on_forget = self.on_hide = None

    def follow(self, running, until=float("inf")):
        """until: the time up to which what was said may be read, when it is before now."""
        with self.lock:
            now = self.clock()
            if self._span is not None and not running and self._ended is None:
                self._ended = min(now, until)
            if self._ended is not None or self._span is not None and now - self._through >= 60:
                with self.db:
                    self.db.execute("UPDATE coding_spans SET through = ? WHERE rowid = ?",
                                    (now if self._ended is None else self._ended, self._span))
                self._through = now
                if self._ended is not None:
                    self._span = self._ended = None
            if running and self._span is None:
                with self.db:
                    self._start_span(now)

    def _start_span(self, now):
        self._span = self.db.execute("INSERT INTO coding_spans VALUES (?, ?)", (now + CLOCK_TICK, now)).lastrowid
        self._through = now

    def spans(self, since):
        """Half-open spans in epoch seconds. Include now, to the microsecond of a log's times, but exclude the instant of a pause or deletion."""
        with self.lock:
            now = self.clock()
            return self.db.execute("SELECT max(started, ?1), CASE WHEN rowid = ?2 THEN ?3 ELSE through END"
                                   " FROM coding_spans WHERE through >= ?1 OR rowid = ?2 ORDER BY started",
                                   (max(since, now - KEEP_S), self._span, now + 1e-6 if self._ended is None else self._ended)).fetchall()

    def has_prompt(self, key):
        with self.lock:
            return self.db.execute("SELECT 1 FROM coding_entries WHERE agent = ? AND session = ? AND role = 'prompt_submit'",
                                   key).fetchone() is not None

    def add(self, character, event, body, *, title, bundle_id, mask, current):
        """The id of the entry, or None for a step that says nothing. current(): False once it must not be stored."""
        content = {key: body[key] for key in FIELDS if body.get(key) is not None}
        if not content:
            return None
        if command := command_text(content.get("tool_input"), mask=mask):
            content["tool_input"] = {**content["tool_input"], "command": command}
        # Whole, as a field's name can say that it holds a secret, and before anything is cut, so no half of one stays.
        content = json.loads(mask(json.dumps(content, ensure_ascii=False)))
        for key in OUTPUTS:
            if key in content:
                content[key] = clip(content[key])
        tag, text = line(event.kind, event.tool_name, content) or (None, _short(event.tool_name, content))
        row = (character, event.ts, event.source, event.session_id, event.kind, event.tool_name,
               event.cwd and mask(event.cwd), title and mask(title)[:SESSION_TITLE], bundle_id, tag, text)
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

    def sessions(self, character):
        """Kept sessions and the ids excluded even if still live. since, at: first and last kept entry."""
        with self.lock:
            rows = self.db.execute(f"SELECT {', '.join(COLUMNS)} FROM coding_entries WHERE character_id = ? ORDER BY at, id", (character,)).fetchall()
        hidden, shown = self._judged(self._hides(), rows)
        excluded = {f"{entry['agent']}:{entry['session']}" for entry in hidden}
        found = {}
        for entry in shown:
            ident = f"{entry['agent']}:{entry['session']}"
            row = found.setdefault(ident, {"since": entry["at"], "title": None})
            row.update(at=entry["at"], cwd=entry["cwd"] or row.get("cwd"), title=entry["title"] or row["title"])
            if entry["role"] == "prompt_submit" and "asked" not in row:
                row["asked"] = clean(entry["text"])
        for row in found.values():
            row["title"] = clean(row["title"]) or row.get("asked")
        return found, excluded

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
        """(the hidden ones, the others) of the entries in rows: each goes by every title its session has had, its "titles", and by
        the first words written in it, "asked"."""
        if not rows:
            return [], []
        entries = [dict(zip(COLUMNS, row)) for row in rows]
        keys = {(entry["agent"], entry["session"]) for entry in entries}
        # A search checks a candidate at a time. Read all titles of its session, including those
        # outside the search window, without re-reading unrelated sessions for each hit.
        where, args = (" WHERE agent=? AND session=?", next(iter(keys))) if len(keys) == 1 else ("", ())
        with self.lock:
            stored = self.db.execute("SELECT DISTINCT agent, session, title FROM coding_entries" + where, args).fetchall()
            first = {(agent, session): clean(text) for agent, session, text, _ in self.db.execute(
                "SELECT agent, session, text, min(at) FROM coding_entries" + (where + " AND" if where else " WHERE")
                + " role = 'prompt_submit' GROUP BY agent, session", args)}
        titles, parts = {}, ([], [])
        for agent, session, title in stored:
            titles.setdefault((agent, session), {None}).add(title)
        for key in keys:
            titles.setdefault(key, {None}).update(self.titles(*key))
        for entry in entries:
            key = entry["agent"], entry["session"]
            entry.update(titles=titles[key], asked=first.get(key))
            parts[not _hidden(hides, entry, (*entry["titles"], entry["asked"]))].append(entry)
        return parts

    def expire(self, now):
        with self.lock, self.db:
            self.db.execute("UPDATE coding_entries SET text = '', tag = NULL WHERE text != '' AND at < ?", (now - TEXT_KEEP_S,))
            gone = self.db.execute("DELETE FROM coding_entries WHERE at < ? RETURNING agent, session", (now - KEEP_S,)).fetchall()
            self.db.execute("DELETE FROM coding_spans WHERE through < ? AND rowid IS NOT ?", (now - KEEP_S, self._span))
        self._forgotten(gone)

    def _forgotten(self, rows, hide=frozenset()):
        for key in set(rows):
            if notify := self.on_hide if key in hide else self.on_forget:
                notify(key)

    def clear(self, since=None, dry=False):
        if dry:
            with self.lock:
                return self.db.execute("SELECT COUNT(*) FROM coding_entries").fetchone()[0]
        return self._forget("at >= ?", (float("-inf") if since is None else since,))

    def delete_hidden(self, hides):
        with self.lock:
            rows = self.db.execute(f"SELECT {', '.join(COLUMNS)} FROM coding_entries").fetchall()
        gone = self._judged(hides, rows)[0]
        # A rule on its folder or app can judge a session again; its words are kept nowhere then.
        words = {(entry["agent"], entry["session"]) for entry in gone
                 if any(hides({"app": None, "bundle_id": None, "url_host": None, "title": text}) for text in (*entry["titles"], entry["asked"]))}
        self._forget("id IN (SELECT value FROM json_each(?))", (json.dumps([entry["id"] for entry in gone]),), floor=False, hide=words)

    def _forget(self, where, args, floor=True, hide=frozenset()):
        with self.lock:
            self.revision += 1
            with self.db:
                gone = self.db.execute(f"DELETE FROM coding_entries WHERE {where} RETURNING agent, session", args).fetchall()
                if floor:
                    self.floor = self.clock()
                    self.db.execute("DELETE FROM coding_floor")
                    self.db.execute("INSERT INTO coding_floor VALUES (?)", (self.floor,))
                    self.db.execute("DELETE FROM coding_spans WHERE started >= ?", args)
                    self.db.execute("UPDATE coding_spans SET through = ?1 WHERE through > ?1 OR rowid = ?2", (*args, self._span))
                    if self._span is not None:
                        self._start_span(self.floor)
            self.db.truncate_wal()
        self._forgotten(gone, hide)
        return len(gone)


def _hidden(hides, entry, titles):
    """A text rule also names the folder a session works in."""
    window = {"app": entry["agent"], "bundle_id": entry["bundle_id"], "url_host": None}
    return any(hides({**window, "title": text}) for text in (*titles, entry["cwd"]))


def clip(value):
    """The two ends of each long string in a tool's masked output."""
    if isinstance(value, str):
        return value if len(value) <= 2 * OUTPUT_EDGE else value[:OUTPUT_EDGE] + "…" + value[-OUTPUT_EDGE:]
    if isinstance(value, list):
        return [clip(v) for v in value]
    if isinstance(value, dict):
        return {k: clip(v) for k, v in value.items()}
    return value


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


def _ends(text):
    return text if len(text) <= HEAD + TAIL else text[:HEAD] + "…" + text[-TAIL:]


def line(role, tool, content):
    """(tag, text) of one step in the work record, or None."""
    if role == "prompt_submit" and isinstance(content.get("prompt"), str):
        return "user", _ends(content["prompt"])
    if role in ("stop", "subagent_stop"):
        message = content.get("last_assistant_message") or content.get("result")
        if role == "subagent_stop" and isinstance(message, str) and message.startswith(VERDICT):
            return None
        return ("agent", _ends(message)) if isinstance(message, str) and message else None
    if not tool:
        return None
    inputs = content.get("tool_input")
    command = command_text(inputs)
    value = content.get("tool_response", content.get("tool_output"))
    output = command_output(value) if isinstance(value, dict) else value
    if not isinstance(output, str):
        output = "" if value is None else json.dumps(value, ensure_ascii=False)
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
