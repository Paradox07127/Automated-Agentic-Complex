"""The approval cards of what she does in a turn or a job. A card waits until the user answers it or its work is over."""
import json
import re
import time

from tool_gateway.policy import UNTIL_ANSWERED
from tool_gateway.registry import tool_error

SHOWN = 8000  # characters of a call's arguments a card shows; one cut short says so
TOLD = 200  # characters of them her model reads
ERRORS = {"denied": "user_declined", "cancelled": "run_cancelled"}
NAMED = re.compile(r"([\w.\-]+)(?:: .*)?", re.DOTALL)  # "Bash: ls": the engine names the tool, then what it acts on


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


class WorkApprovals:
    def __init__(self, broker, store, egress, job_of, changed=lambda: None, asked=lambda card: None):
        """egress(): masks what a card shows. job_of(run_id): the id of the job a run belongs to, or None. changed() is called
        after a card opened and after it closed; asked(request) once a card waits."""
        self.broker, self.store, self.egress, self.job_of = broker, store, egress, job_of
        self.changed, self.asked = changed, asked

    def ask(self, run_id, tool, summary, *, valid, title=None, source="agentd", agent=None, danger=(False, None)):
        """('allowed', 'denied' or 'cancelled', why the user refused or None), once the user answered or valid() is False."""
        run, mask = self.store.get(run_id), self.egress().user_text
        if run is None or not valid():
            return "cancelled", None
        shown = mask(summary)
        request = self.broker.open(
            source, run_id, tool, window=UNTIL_ANSWERED, title=title and mask(title), tool_summary=shown[:SHOWN],
            summary_truncated=len(shown) > SHOWN, summary_length=len(shown), danger=danger, display="role:" + run_id,
            work={"run_id": run_id, "conversation_id": run["conversation_id"], "character_id": run["character_id"],
                  "job_id": self.job_of(run_id), "agent": agent})
        self.changed()
        self.asked(request)
        try:
            decision = self.broker.wait(request.request_id, valid=valid)
        finally:
            self.changed()
        if decision is None or not valid():
            return "cancelled", None
        return ("allowed", None) if decision == "allow" else ("denied", request.message and mask(request.message))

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
