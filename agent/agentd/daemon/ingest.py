from dataclasses import replace
import itertools
import json
import threading

from character.thoughts import project
from character_agent.harness.transport import unserved
from infra import plugins
from daemon.constants import RECEIPTS_KEPT, RAW_PAST
from sessions.titles import clean as clean_title

RECORDED = ("prompt_submit", "tool_end", "stop", "subagent_stop", "awaiting_input")
FOCUS_ENDS = {"done": "session_done", "error": "session_error"}


class IngestMixin:
    def ingest(self, event, hidden=False, down=False):
        """down: a stop_failure came of a service that did not take the work."""
        registry, told = self.registry, self._event_row(event)
        with registry.cv:
            if registry.superseded(event):
                return
            for request_id in self.retire_cards(event):
                registry.approval_resolved(event.key, request_id, "retired")
            last = registry.outcomes[-1] if registry.outcomes else None
            before = registry.sessions.get(event.key)
            was, front = before and before.state, registry.session_focus.view
            registry.ingest(event)
            after = registry.sessions.get(event.key)
            row = after.to_dict() if after else None
            if after and event.kind == "stop_failure":
                after.unserved = down
            done = [o for o in itertools.takewhile(lambda o: o is not last, reversed(registry.outcomes))
                    if o["kind"] == "done"]
            if event.kind == "stop" and not event.agent_id:
                self.focus.session_done(":".join(event.key))
            now_front = registry.session_focus.view
            ended = now_front["current"] in FOCUS_ENDS and any(now_front[k] != front[k] for k in ("session", "current")) \
                and next(((s.turn, not s.unserved) for s in registry.sessions.values() if s.display_id == now_front["session"]), None)
            if after and after.state in FOCUS_ENDS and after.state != was:
                registry.withheld(registry.occurrence_of(after))  # counts it for her welcome when the user is back
        if before and not after and not self.own_session(event):
            self.external_changed(event.key)
        if self.timed is not None:
            for outcome in done:
                self.timed.happened("session_done", agent=outcome["source"], session_id=outcome["session_id"],
                                    project=row and row["cwd"], dispatched=False)
        if self.behavior is not None and ended:
            self.behavior.event(FOCUS_ENDS[now_front["current"]], *ended)
        if self.signals is not None and not hidden and self._signals_allowed(told):
            self.signals.on_transition(row, event, was)

    def turn_of(self, own):
        """Names the last turn of one of her own sessions as its hooks do; None when there is none or no hook told of it."""
        session = own and self.registry.sessions.get((own.target, own.native_id))
        return session and session.turn

    def _event_row(self, event):
        """event with the folder and the host app its session told before, where it names none."""
        with self.registry.cv:
            session = self.registry.sessions.get(event.key)
        row = event.to_dict()
        return row if session is None else {**row, "cwd": event.cwd or session.cwd, "origin": event.origin or session.origin}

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
            windows = [_session_window({**row, "title": title}) for title in {row.get("title"), *self.session_titles(source, session_id)}]
            return any(lists.hides(window, rules) for window in windows) or any(lists.hides_text(text, rules) for text in (cwd, cwd and project(cwd)) if text)
        return hidden

    def session_titles(self, source, session_id):
        with self.registry.cv:
            session = self.registry.sessions.get((source, session_id))
            kept = session and session.title
        logs = self.session_logs
        name = logs.title(source, session_id) if logs is not None else None
        before = logs.previous_titles(source, session_id) if logs is not None else ()
        return {kept, name, clean_title(name), *before}

    def external_changed(self, key):
        self.feed.publish("session", {"kind": "external", "session_id": ":".join(key)})

    def _coding_forgotten(self, key):
        self.registry.forget_asked(key)
        self.external_changed(key)

    def observe_agent_event(self, event, body, logged=False):
        if logged and (self.closing or self.own_session(event)):
            return False
        titled = self.registry.title_generation  # before the check, so a revocation in between drops the title
        logs = self.session_logs
        if logged and logs is not None and not logs.running:
            return False
        named = logs.title(*event.key) if logs is not None else None
        prompt = body.get("prompt") if event.kind == "prompt_submit" and not event.agent_id else None
        hidden = logged and self._log_hidden(event, clean_title(prompt))
        # A log line can be read only later, and a result repeats its command, which may have begun during secure input.
        secure = logged and self.attention is not None and any(
            self.attention.secure_at(at) for at in (event.ts, body.get("agentd_called_at")) if at is not None)
        if not hidden and not secure:
            self.record_agent_event(event, body)
        self.ingest(event, hidden=hidden,
                    down=event.kind == "stop_failure" and unserved(body.get("error_type") or body.get("error"), body.get("error_details")))
        if logged and not hidden:
            self._log_title(event.key, named, None if secure else prompt, titled)
            if prompt:  # words added while it works change no state
                self.external_changed(event.key)
        return True

    def _log_hidden(self, event, prompt):
        logs, hides = self.session_logs, self._session_rules()
        if prompt:
            with self.registry.cv:
                session = self.registry.sessions.get(event.key)
                asked = session and (session.started_at is not None or session.title and not session.named)
            if asked or self.coding.has_prompt(event.key):
                prompt = None
        row = {**self._event_row(event), "title": prompt}
        if not hides(row):
            return False
        # Its first words are kept nowhere, so the session is marked; its folder and host app can be judged again.
        if logs is not None and not logs.hidden(*event.key):
            if prompt and hides({**row, "cwd": None, "origin": None}):
                logs.hide(*event.key)
            else:
                self.external_changed(event.key)
        return True

    def _log_renamed(self, key):
        generation = self.registry.title_generation
        with self.registry.cv:
            session = self.registry.sessions.get(key)
            row = session and session.to_dict()
        if session is None:  # what was kept of it takes the new name
            self.external_changed(key)
            return
        if self.own_session(session):
            return
        if self._session_hidden(row):
            self.external_changed(key)
        else:
            self._log_title(key, self.session_logs.title(*key), None, generation)

    def _log_title(self, key, named, prompt, generation):
        if (named or prompt) is None or self.observation_paused():
            return
        attention = self.attention
        if attention is not None and attention.secure_input():
            return
        mask = self.egress.observed if self.egress is not None else str
        name = named and clean_title(mask(named))
        title = name or (prompt and clean_title(mask(prompt)))
        if title:
            with self.registry.cv:
                session = self.registry.sessions.get(key)
                before = session and (session.title, session.named)
                self.registry.set_title(key, title, named=bool(name), generation=generation)
                if session and (session.title, session.named) != before:
                    self.external_changed(key)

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
        logs = self.session_logs
        title = body.get("session_title") or logs and logs.title(event.source, event.session_id)
        session = {**self._event_row(event), "title": title if isinstance(title, str) and title else None}
        signals = self.signals
        if signals is not None and self._signals_allowed(session):
            signals.on_hook(event, body)
        if self.character is None or event.kind not in RECORDED or event.kind == "prompt_submit" and not _own_prompt(event, body) \
                or self._session_hidden(session):
            return
        self.keep_scope()
        self.coding.add(
            self.character, replace(event, cwd=session["cwd"]), body, title=session["title"], bundle_id=(session["origin"] or {}).get("bundle_id"),
            mask=self.egress.observed if self.egress is not None else str,
            current=lambda: not (self.observation_paused() or attention is not None and attention.secure_input()
                                 or "agent_sessions" in consent.revoked_since(counts)))

    def _spans(self, spans, until):
        now = self.clock()
        if spans and spans[-1][1] > now:
            spans[-1][1] = now
        return [span for span in spans if span[1] >= now - RAW_PAST] + ([] if until is None else [[now, until]])

    def load_receipts(self, db):
        self._receipts_lock = db.lock
        with self._receipts_lock, db:
            db.execute("UPDATE idempotency_receipts SET answer = json_set(answer, '$[1].entry',"
                       " json_object('id', json_extract(answer, '$[1].entry.id')))"
                       " WHERE length(request) = 64 AND json_extract(answer, '$[1].entry.text') IS NOT NULL")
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
    return {"app": row["source"], "bundle_id": (row.get("origin") or {}).get("bundle_id"), "url_host": None,
            "title": row.get("title")}
