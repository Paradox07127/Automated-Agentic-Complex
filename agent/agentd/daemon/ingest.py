import itertools
import json
import threading

from character.character_state import VALENCE
from character.thoughts import project, transition
from infra import plugins
from daemon.constants import RECEIPTS_KEPT, RAW_PAST
from sessions.titles import clean as clean_title

SESSION_TITLE = 256  # characters of a session's title kept and judged
RECORDED = ("prompt_submit", "tool_end", "stop", "subagent_stop", "awaiting_input")
FOCUS_ENDS = {"done": "session_done", "error": "session_error"}


class IngestMixin:
    def ingest(self, event, retire=None, hidden=False):
        registry = self.registry
        with registry.cv:  # the intents after seq are this event's
            if registry.superseded(event):
                return
            if retire is not None:
                for request_id in retire(event):
                    registry.approval_resolved(event.key, request_id, "retired")
            seq = registry.intent_seq
            last = registry.outcomes[-1] if registry.outcomes else None
            before = registry.sessions.get(event.key)
            was = before and before.state
            registry.ingest(event)
            after = registry.sessions.get(event.key)
            turned = after and transition(was, after.state)
            row = after.to_dict() if after else None
            done = [o for o in itertools.takewhile(lambda o: o is not last, reversed(registry.outcomes))
                    if o["kind"] == "done"]
            if event.kind == "stop" and not event.agent_id:
                self.focus.session_done(":".join(event.key))
            ended = [FOCUS_ENDS[i["state"]] for i in registry.intents_since(seq)
                     if "event" not in i and i["state"] in FOCUS_ENDS]
            if after and after.state in FOCUS_ENDS and after.state != was and not any(
                    "event" not in i and (i["display_session"], i["state"]) == (after.display_id, after.state)
                    for i in registry.intents_since(seq)):
                occurrence = registry.occurrence_of(after)
                if not registry.withheld(occurrence):
                    registry.publish_event("session_reaction", {
                        "display_session": after.display_id, "state": after.state,
                        "turn_generation": registry.turn_generation, "occurrence_id": occurrence})
        if self.commitments is not None:
            for outcome in done:
                self.commitments.fire("session_done", {"agent": outcome["source"], "session_id": outcome["session_id"]})
        if self.state is not None:
            for kind in ended:
                if kind in VALENCE:
                    self.state.on_event(kind)
        if self.behavior is not None:
            for kind in ended:
                self.behavior.event(kind)
        signals = self.signals
        allowed = not hidden and self.attention is not None and self._signals_allowed(event.to_dict())
        handled = signals is not None and allowed and signals.on_transition(row, event)
        if turned and allowed and not handled and self.thoughts is not None:
            self.thoughts.notice(turned, {"session_id": after.display_id, "state": after.state})

    def _signals_allowed(self, row):
        return self._signals_open() and not self._session_hidden(row)

    def _signals_open(self):
        if self.observation_paused() or not self.consent.snapshot()[0]["agent_sessions"]:
            return False
        return self.attention is None or not self.attention.secure_input()

    def _session_hidden(self, row):
        return self._session_rules()(row)

    def _session_rules(self):
        """Whether a session's row is hidden, by the lists as they are now; every one is while none can be read."""
        logs, lists = self.session_logs, self.stored_blacklist()
        if lists is None:
            return lambda row: True
        rules = lists.rules()

        def hidden(row):
            source, session_id, cwd = row["source"], row["session_id"], row.get("cwd")
            if logs is not None and logs.hidden(source, session_id):
                return True
            with self.registry.cv:
                session = self.registry.sessions.get((source, session_id))
                kept = session and session.title
            named = clean_title(logs.title(source, session_id)) if logs is not None else None
            windows = [_session_window({**row, "title": title}) for title in {row.get("title"), named, kept}]
            return any(lists.hides(window, rules) for window in windows) or any(lists.hides_text(text, rules) for text in (cwd, cwd and project(cwd)) if text)
        return hidden

    def observe_agent_event(self, event, body, logged=False):
        if logged and (self.closing or self.own_session(event)):
            return False
        titled = self.registry.title_generation  # before the check, so a revocation in between drops the title
        logs = self.session_logs
        if logged and logs is not None and not logs.running:
            return False
        named = clean_title(logs.title(event.source, event.session_id)) if logs is not None else None
        prompt = clean_title(body.get("prompt")) if event.kind == "prompt_submit" and not event.agent_id else None
        hidden = logged and self._log_hidden(event, named, prompt)
        if not hidden:
            self.record_agent_event(event, body)
        self.ingest(event, retire=self.retire_cards, hidden=hidden)
        if logged and not hidden:
            self._log_title(event, named, prompt, titled)
        return True

    def _log_hidden(self, event, named, prompt):
        logs = self.session_logs
        if logs is not None and logs.hidden(event.source, event.session_id):
            return True
        with self.registry.cv:
            session = self.registry.sessions.get(event.key)
            kept = session and session.title
        if not self.title_hidden(event.source, named or kept or prompt):
            return False
        if logs is not None and not (named or kept):
            logs.hide(event.source, event.session_id)
        return True

    def title_hidden(self, source, title):
        """All of them while no lists can be read."""
        lists = self.stored_blacklist()
        return lists is None or lists.hides({"app": source, "bundle_id": None, "url_host": None, "title": clean_title(title)})

    def _log_title(self, event, named, prompt, generation):
        if (named or prompt) is None or self.observation_paused():
            return
        attention = self.attention
        if attention is not None and attention.secure_input():
            return
        self.registry.set_title(event.key, named or prompt, named=named is not None, generation=generation)

    def own_session(self, event):
        manager = self.sessions
        if manager is None:
            return False
        if event.source == "claude":
            return event.session_id in manager.native_ids()
        return any(s.target == "codex" and s.native_id == event.session_id for s in list(manager.sessions.values()))

    def retire_cards(self, event):
        broker, kind = self.broker, event.kind
        if kind in ("tool_end", "tool_failure"):
            return broker.retire(event.source, event.session_id, event.agent_id, event.tool_name,
                                 event.tool_fp)
        if kind in ("stop", "stop_failure", "interrupt"):
            return broker.cancel_agent(event.source, event.session_id, None)
        if kind == "subagent_stop" and event.agent_id:
            return broker.cancel_agent(event.source, event.session_id, event.agent_id)
        if kind == "session_end":
            return broker.cancel_session(event.source, event.session_id)
        return []

    def record_agent_event(self, event, body):
        """Nothing without coding-session sharing or while paused."""
        attention, consent = self.attention, self.consent
        counts = consent.counts()  # before consent, so a revocation in between keeps the entry out
        if not (plugins.on("coding_sessions") and consent.snapshot()[0]["agent_sessions"]):
            return
        title = body.get("session_title")
        session = {**event.to_dict(), "title": title if isinstance(title, str) and title else None}
        signals = self.signals
        if signals is not None and attention is not None and self._signals_allowed(session):
            signals.on_hook(event, body)
        if attention is None or self.character is None or event.kind not in RECORDED or event.kind == "prompt_submit" and not _own_prompt(event, body) \
                or self._session_hidden(session):
            return
        window = _session_window(session)
        self.keep_scope()
        self.coding.add(
            self.character, event, body, title=window["title"], bundle_id=window["bundle_id"],
            mask=self.egress.observed if self.egress is not None else str,
            current=lambda: not (self.observation_paused() or attention.secure_input() or "agent_sessions" in consent.revoked_since(counts)))

    def _spans(self, spans, until):
        now = self.clock()
        if spans and spans[-1][1] > now:
            spans[-1][1] = now
        return [span for span in spans if span[1] >= now - RAW_PAST] + ([] if until is None else [[now, until]])

    def load_receipts(self, db, lock):
        self._receipts_lock = lock
        with self._receipts_lock:
            rows = db.execute("SELECT key, request, answer FROM (SELECT rowid AS n, * FROM idempotency_receipts"
                              " WHERE length(request) = 64 ORDER BY n DESC LIMIT ?) ORDER BY n", (RECEIPTS_KEPT,)).fetchall()
            self.receipts_db = db
            for key, request, answer in rows:
                done = threading.Event()
                done.set()
                self._receipts[key] = {"request": request, "done": done, "answer": tuple(json.loads(answer))}


def _own_prompt(event, body):
    """What the user wrote themselves: not an orchestrator's order to its agent, nor a notice of the program's."""
    prompt = body.get("prompt")
    return isinstance(prompt, str) and prompt and not prompt.lstrip().startswith("<") \
        and not (event.source == "codex" and isinstance(body.get("agent_id"), str) and body["agent_id"])


def _session_window(row):
    title = row.get("title")
    return {"app": row["source"], "bundle_id": (row.get("origin") or {}).get("bundle_id"), "url_host": None,
            "title": title and title[:SESSION_TITLE]}
