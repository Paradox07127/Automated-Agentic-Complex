"""The approval cards of what she does in a turn or a job. A card waits until the user answers it or its work is over."""
import json
import os
import re
import time
from typing import NamedTuple

from personal.history import is_conversation_id
from sessions.danger import COMMAND_TOOLS, FILE_TOOLS, grave_command, grave_name, private, reads, secret
from tool_gateway.policy import POLICY, UNTIL_ANSWERED
from tool_gateway.registry import tool_error

SHOWN = 8000  # characters of a call's arguments a card shows; one cut short says so
TOLD = 200  # characters of them her model reads
ERRORS = {"denied": "user_declined", "cancelled": "run_cancelled"}
NAMED = re.compile(r"([\w.\-]+)(?:: .*)?", re.DOTALL)  # "Bash: ls": the engine names the tool, then what it acts on

# Programs whose first word says what they do, so a yes to one use of it can hold for the next.
SUBCOMMANDS = {"brew", "bun", "cargo", "docker", "dotnet", "gh", "git", "go", "npm", "pip", "pip3", "pnpm", "swift", "uv", "yarn"}
SCRIPTS = {"bun", "npm", "pnpm", "yarn"}  # `run` names a script of the project
_WORD = re.compile(r"[a-z][a-z0-9:_-]*")
READS = ("read", "search", "fetch", "think")  # ACP kinds that change nothing


def refusal(outcome, reason=None):
    """What a tool whose card was not allowed gives the model; reason: the user's own words."""
    return tool_error(ERRORS[outcome], **({"user_said": reason} if reason else {}))


def arguments_text(raw):
    if not isinstance(raw, dict):
        return "" if raw is None else str(raw)
    command = raw.get("command")
    if isinstance(command, str):
        return command
    if isinstance(command, list) and command and all(isinstance(part, str) for part in command):
        return " ".join(command)
    return "\n".join(f"{key}: {value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)}"
                     for key, value in raw.items())


def harness_call(request):
    """(tool, title, summary) of an engine's masked permission request. title None: the tool's name says it."""
    title = request["title"] if isinstance(request.get("title"), str) else ""
    kind, raw = request.get("kind") or "other", request.get("raw_input")
    text, named = arguments_text(raw), NAMED.fullmatch(title)
    places = [place for place in request.get("locations") or () if isinstance(place, str) and place not in text]
    summary = "\n".join(filter(None, (text, *places)))
    if title and title != text and named:
        return named[1][:128], None, summary
    return kind, title if title and title != text else None, summary


class Call(NamedTuple):
    """A call of an engine's own tool, as its unmasked permission request tells it."""
    kind: str | None  # execute, read, edit, delete, move, tool (a named tool of an MCP server) or None
    text: str  # the command or the tool's name
    paths: tuple
    whole: bool  # False: what it was called with is cut short

    @classmethod
    def of(cls, request):
        kind, raw, title = request.get("kind"), request.get("raw_input"), str(request.get("title") or "")
        raw = raw if isinstance(raw, dict) else {}
        name = title.split(":", 1)[0]
        if kind is None:  # Claude Code sends none; its title names the tool
            kind = "execute" if name in COMMAND_TOOLS else "edit" if name in FILE_TOOLS else "read" if name == "Read" else None
        if kind == "execute" or kind in READS and "command" in raw:
            kind, text = "execute", arguments_text(raw) if "command" in raw else title
        elif kind in (None, "other") and raw.get("serverName") and raw.get("tool_name"):
            kind, text = "tool", f"{raw['serverName']} {raw['tool_name']}"
        elif kind in (None, "other") and name.startswith("mcp__"):
            kind, text = "tool", name
        else:
            text = title
        return cls(kind, text, tuple(p for p in request.get("locations") or () if isinstance(p, str)), not raw.get("truncated"))

    def danger(self):
        """(dangerous, rule)"""
        if self.kind == "execute":
            return POLICY.danger("Bash", (self.text,))
        return POLICY.danger("Write", self.paths) if self.kind in ("edit", "delete", "move") else (False, None)

    def grave(self):
        """Whether it may do what cannot be taken back, reach others or show a secret."""
        if not self.whole or self.danger()[0] or self.kind in ("delete", "move") or any(map(private, self.paths)):
            return True
        if self.kind in READS:
            return secret(self.text)
        return self.kind != "edit" and (grave_command if self.kind == "execute" else grave_name)(self.text)

    def unsure(self):
        """Whether automatic mode looks for it in the user's words: a tool of an MCP server says what it does only by its name."""
        return self.grave() or self.kind == "tool" and not reads(self.text)

    def grant(self):
        """(key, what the card says of it) of the calls a yes for the whole conversation covers; None: it is asked every time."""
        if self.grave():
            return None
        if self.kind == "execute":
            if re.search(r"[;&|<>$`(){}\\\n]", self.text) or not (words := self.text.split()):
                return None
            length = 3 if words[0] in SCRIPTS and words[1:2] == ["run"] else 2
            if words[0] in SUBCOMMANDS and len(words) >= length and all(map(_WORD.fullmatch, words[1:length])) \
                    and (length == 3 or words[1] not in ("run", "exec", "x")):
                shown = " ".join(words[:length])
                return ("command", shown), shown + " …"
            return ("exactly", self.text), self.text
        if self.kind in ("read", "edit") and self.paths:
            [folder, *others] = {path if os.path.isdir(path) else os.path.dirname(path) for path in self.paths}
            return None if others or not os.path.isabs(folder) else ((self.kind, folder), folder)
        return (("tool", self.text), self.text) if self.kind == "tool" else None


class WorkApprovals:
    def __init__(self, broker, store, egress, job_of, changed=lambda run_id=None: None, asked=lambda card: None):
        """egress(): masks what a card shows. job_of(run_id): the id of the job a run belongs to, or None. changed(run_id) is called
        after a card of the run opened and after it closed, changed() after several did; asked(request) once a card waits."""
        self.broker, self.store, self.egress, self.job_of = broker, store, egress, job_of
        self.changed, self.asked = changed, asked
        self.granted = set()  # (place(), engine, key of Call.grant): what the user allowed for a whole conversation

    def place(self, run):
        """Where an allow for the whole conversation holds: the conversation of the run, or the job of one without. None: nowhere,
        as the store gives all runs without a conversation the same id."""
        return run["conversation_id"] if is_conversation_id(run["conversation_id"]) else self.job_of(run["run_id"])

    def ask(self, run_id, tool, summary, *, valid, title=None, source="agentd", agent=None, danger=(False, None), grant=None):
        """('allowed', 'denied' or 'cancelled', why the user refused or None), once the user answered or valid() is False. grant:
        Call.grant, what the card offers to allow for the whole conversation; None offers nothing."""
        run, mask = self.store.get(run_id), self.egress().without_keys
        if run is None or not valid():
            return "cancelled", None
        shown = mask(summary)
        request = self.broker.open(
            source, run_id, tool, window=UNTIL_ANSWERED, title=title and mask(title), tool_summary=shown[:SHOWN],
            summary_truncated=len(shown) > SHOWN, summary_length=len(shown), danger=danger, display="role:" + run_id,
            session_scope={"kind": "rule", "detail": mask(grant[1])} if grant and self.place(run) else None,
            work={"run_id": run_id, "conversation_id": run["conversation_id"], "character_id": run["character_id"],
                  "job_id": self.job_of(run_id), "agent": agent})
        self.changed(run_id)
        self.asked(request)
        try:
            decision = self.broker.wait(request.request_id, valid=valid)
        finally:
            self.changed(run_id)
        if decision is None or not valid():
            return "cancelled", None
        if decision == "allow_session":
            self.granted.add((self.place(run), source, grant[0]))
        return ("allowed", None) if decision != "deny" else ("denied", request.message)

    def pending(self, character_id=None):
        """What waits, as her model reads it: title is one line, never a whole file or script."""
        now = time.time()
        return [{"run_id": card["work"]["run_id"], "title": card["title"] or ": ".join(filter(None, (
                     card["tool_name"], card["tool_summary"].partition("\n")[0][:TOLD]))), "waited_s": int(now - card["created_at"])}
                for card in self.broker.pending() if card["work"] and character_id in (None, card["work"]["character_id"])]

    def waiting(self, conversation_id):
        """The ids of this conversation's runs that wait for the user's yes."""
        return {card["work"]["run_id"] for card in self.broker.pending()
                if card["work"] and card["work"]["conversation_id"] == conversation_id}

    def cancel(self, run_ids=None):
        if self.broker.cancel_work(run_ids):
            self.changed()
