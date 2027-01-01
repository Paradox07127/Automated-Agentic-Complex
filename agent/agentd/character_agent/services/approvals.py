"""The approval cards of what she does in a turn or a job. A card waits until the user answers it or its work is over."""
from contextlib import nullcontext
import json
import os
import re
import shlex
import time
from typing import NamedTuple

from infra.platform import CODEX_SHELL_POSIX, name_alias
from personal.history import is_conversation_id
from sessions.danger import COMMAND_TOOLS, FILE_TOOLS, grave_command, grave_name, private, secret
from tool_gateway.policy import POLICY, UNTIL_ANSWERED
from tool_gateway.registry import tool_error

SHOWN = 8000  # characters of a call's arguments a card shows; one cut short says so
TOLD = 200  # characters of them her model reads
ERRORS = {"denied": "user_declined", "cancelled": "run_cancelled"}
INTO = re.compile(r"""cd ("[^"$`]+"|'[^']+'|[^\s;&|"'$`]+) && (\S.*)""", re.DOTALL)  # a command that first goes to its folder
NAMED = re.compile(r"([\w.\-]+)(?:: .*)?", re.DOTALL)  # "Bash: ls": the engine names the tool, then what it acts on

# Commands that delete nothing and reach nobody whatever plain words follow.
HARMLESS = {f"{program} {command}" for program, commands in {
    "bun": "test", "cargo": "build check clippy fmt test", "docker": "images logs ps",
    "git": "add blame commit diff log status", "go": "build test vet", "npm": "test", "pnpm": "test", "swift": "build test", "yarn": "test",
}.items() for command in commands.split()}
WORDED = {"-m", "-am", "--filter", "--"}  # what only words follow in these commands
READS = ("read", "search", "fetch", "think")  # ACP kinds that change nothing
# The names in pi_runner.mjs's SECRET_BASENAMES that sessions.danger.private does not take for a secret.
PI_SECRETS = {"known_hosts", ".htpasswd", "ui-runtime.json", "hook.token", "events.token", "integration.token", "chatgpt-auth.json",
              "model-settings.json", "tts-token", "live-key", "auth.json"}
COMPOUND = re.compile(r"[;&|<>$`(){}\\\n\0]")  # more than one command of plain words


def refusal(outcome, reason=None):
    """What a tool whose card was not allowed gives the model; reason: the user's own words."""
    return tool_error(ERRORS[outcome], **({"user_said": reason} if reason else {}))


def arguments_text(raw, tool=""):
    """The command, else every argument. An outside tool's command says only part of its call."""
    if not isinstance(raw, dict):
        return "" if raw is None else str(raw)
    command = None if tool.startswith("mcp__") else raw.get("command")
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
    text, named = arguments_text(raw, title), NAMED.fullmatch(title)
    into = INTO.fullmatch(text)
    told = (into[2], into[1].strip("\"'")) if into else (text,)
    folder = raw.get("cwd") if kind == "execute" and isinstance(raw, dict) else None
    # A command may hold its folder's path as a part of another one, which does not say where it runs.
    places = [place for place in request.get("locations") or () if isinstance(place, str) and place not in (told[1:] if place == folder else text)]
    summary = "\n".join(filter(None, (*told, *places)))
    if title and title != text and named:
        purpose = raw.get("description") if isinstance(raw, dict) and "command" in raw else None
        return named[1][:128], purpose if isinstance(purpose, str) and purpose else None, summary
    return kind, title if title and title != text else None, summary


# The tool named on the card of what an MCP server asks the user, which no approval mode answers for them.
QUESTION = "elicitation"


class Call(NamedTuple):
    """A call of an engine's own tool, as its unmasked permission request tells it."""
    kind: str | None  # execute, read, edit, delete, move, tool (a named tool of an MCP server) or None
    text: str  # the command or the tool's name
    paths: tuple
    whole: bool  # False: what it was called with is cut short
    sh: bool  # whether sh or a shell like it parts the words of the command

    @classmethod
    def of(cls, request):
        kind, raw, title = request.get("kind"), request.get("raw_input"), str(request.get("title") or "")
        raw = raw if isinstance(raw, dict) else {}
        name = title.split(":", 1)[0]
        sh = name == "Bash" and kind is None or CODEX_SHELL_POSIX and name != "PowerShell"
        if kind is None:  # Claude Code sends none; its title names the tool
            kind = "execute" if name in COMMAND_TOOLS else "edit" if name in FILE_TOOLS else "read" if name == "Read" else None
        if kind == "execute" or kind in READS and "command" in raw:
            kind, text = "execute", arguments_text(raw) if "command" in raw else title
        elif kind in (None, "other") and name.startswith("mcp__"):
            kind, text = "tool", name
        elif kind in (None, "other") and raw.get("serverName") and raw.get("tool_name"):
            kind, text = "tool", f"{raw['serverName']} {raw['tool_name']}"
        else:
            text = title
        return cls(kind, text, tuple(p for p in request.get("locations") or () if isinstance(p, str)), not raw.get("truncated"), sh)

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
        """Whether automatic mode looks for it in the user's words: the short table of dangers, a secret, or a tool whose name says
        that it sends, pays or deletes, as a command's text would."""
        if self.danger()[0] or any(map(private, self.paths)) or self.kind == "execute" and not self.whole:
            return True
        if self.kind in ("edit", "delete", "move"):
            return False
        return (secret if self.kind == "execute" or self.kind in READS else grave_name)(self.text)

    def looks_at(self):
        """The files it only reads or the folders it only lists; none when it may do more or does not name them. The text of a call of
        kind execute must be its command."""
        if self.kind == "read":
            return self.paths
        if self.kind != "execute" or not self.whole or not self.sh or COMPOUND.search(self.text.replace("\\", "")):
            return ()
        try:
            program, *words = shlex.split(self.text)  # takes a backslash as sh does
        except ValueError:  # an open quote, or no word
            return ()
        return tuple(word for word in words if not word.startswith("-")) if program == "ls" else ()

    def grant(self):
        """(key, what the card says of it) of the calls a yes for the whole conversation covers; None: it is asked every time."""
        if self.grave():
            return None
        if self.kind == "execute":
            if COMPOUND.search(self.text) or not self.text.strip():
                return None
            try:
                # Each PowerShell hands quoted words to a program in its own way, so there only the same command is the same.
                words = shlex.split(self.text) if self.sh else []
            except ValueError:  # an open quote
                words = []
            if " ".join(words[:2]) in HARMLESS:
                # A yes holds for other plain words, never for another option or its value: `git log --output=<file>` writes.
                kept = [word for index, word in enumerate(words) if index < 2 or re.search(r"^-|[*?\[]", word)
                        or words[index - 1].startswith("-") and words[index - 1] not in WORDED]
                return ("command", *kept), shlex.join(kept) + " …"
            return ("exactly", self.text), self.text
        if self.kind in ("read", "edit") and self.paths:
            files = {*self.paths, *map(os.path.realpath, self.paths)}
            if any(private(path) or os.path.basename(name_alias(path)).casefold() in PI_SECRETS for path in files):
                return None
            folders = [path if os.path.isdir(path) else os.path.dirname(path) for path in self.paths]
            [real, *others] = set(map(os.path.realpath, folders))  # Pi names a file behind a link by both of its paths
            return None if others or not os.path.isabs(folders[0]) else ((self.kind, real), folders[0])
        return (("tool", self.text), self.text) if self.kind == "tool" else None


class WorkApprovals:
    def __init__(self, broker, store, egress, job_of, changed=lambda run_id=None: None,
                 waiting=lambda run_id: nullcontext()):
        """egress(): masks what a card shows. job_of(run_id): the id of the job a run belongs to, or None. changed(run_id) is called
        after a card of the run opened and after it closed, changed() after several did; waiting(run_id) is held while one waits."""
        self.broker, self.store, self.egress, self.job_of = broker, store, egress, job_of
        self.changed, self.waits = changed, waiting
        self.granted = set()  # (place(), engine, key of Call.grant): what the user allowed for a whole conversation

    def place(self, run):
        """Where an allow for the whole conversation holds: the conversation of the run, or the job of one without. None: nowhere,
        as the store gives all runs without a conversation the same id."""
        return run["conversation_id"] if is_conversation_id(run["conversation_id"]) else self.job_of(run["run_id"])

    def ask(self, run_id, tool, summary, *, valid, title=None, traced=None, source="agentd", agent=None, danger=(False, None),
            grant=None):
        """('allowed', 'denied' or 'cancelled', why the user refused or None), once the user answered or valid() is False. grant:
        Call.grant, what the card offers to allow for the whole conversation; None offers nothing."""
        run, mask = self.store.get(run_id), self.egress().without_keys
        if run is None or not valid():
            return "cancelled", None
        shown = mask(summary)
        request = self.broker.open(
            source, run_id, tool, window=UNTIL_ANSWERED, title=title and mask(title), traced=traced, tool_summary=shown[:SHOWN],
            summary_truncated=len(shown) > SHOWN, summary_length=len(shown), danger=danger, display="role:" + run_id,
            session_scope={"kind": "rule", "detail": mask(grant[1])} if grant and self.place(run) else None,
            work={"run_id": run_id, "conversation_id": run["conversation_id"], "character_id": run["character_id"],
                  "job_id": self.job_of(run_id), "agent": agent})
        self.changed(run_id)
        try:
            with self.waits(run_id):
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

    def allow_engines(self):
        """The user lets the engines act unasked: the cards of theirs that wait are answered."""
        for card in self.broker.pending():
            if card["work"] and card["source"] != "agentd" and card["tool_name"] != QUESTION:
                self.broker.decide(card["request_id"], card["generation"], "allow", by="setting")

    def cancel(self, run_ids=None):
        if self.broker.cancel_work(run_ids):
            self.changed()
