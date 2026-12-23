"""Heartbeats, agent events and Idempotency-Key receipts."""
import itertools
import json
import threading

from character.character_state import VALENCE
from character.thoughts import project, transition
from infra import plugins
from daemon.constants import RECEIPTS_KEPT, RAW_TEXT, RAW_PAST
from sessions.titles import clean as clean_title

PROMPT_MAX = 500  # characters of a hook prompt kept in events_raw
AGENT_TEXT_MAX = 200  # characters of a tool summary or an agent's last message kept in an "agent" row
FOCUS_ENDS = {"done": "session_done", "error": "session_error"}  # focus session state -> her state's event


class IngestMixin:
    def ingest(self, event, retire=None, hidden=False):
        """registry.ingest of a hook event; the focus session turning done or error is an event of her state and her react;
        a session turning done or error without becoming the focus intent is a session_reaction on /events;
        any session the registry records done fires the reminders waiting for it; a session starting a turn, ending one
        or waiting on the user is a trigger of her thoughts, unless hidden, a session the blacklist hides by its title."""
        registry = self.registry
        with registry.cv:  # the intents after seq are this event's: the focus it moved to, if it moved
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
            if event.kind in ("stop", "stop_failure") and not event.agent_id:
                self.focus.count("sessions")
            ended = [FOCUS_ENDS[i["state"]] for i in registry.intents_since(seq)
                     if "event" not in i and i["state"] in FOCUS_ENDS]
            if after and after.state in FOCUS_ENDS and after.state != was and not any(
                    "event" not in i and (i["display_session"], i["state"]) == (after.display_id, after.state)
                    for i in registry.intents_since(seq)):
                occurrence = registry.occurrence_of(after)
                # the stage that consumes a focus terminal consumes this one: it names no clip, so there is no head-only
                # showing of it on the quiet stage
                if not registry.withheld(occurrence):
                    registry.publish_event("session_reaction", {
                        "display_session": after.display_id, "state": after.state,
                        "turn_generation": registry.turn_generation, "occurrence_id": occurrence})
        if self.commitments is not None:
            for outcome in done:
                self.commitments.fire("session_done", {"agent": outcome["source"], "session_id": outcome["session_id"]})
        if self.state is not None:
            for kind in ended:
                if kind in VALENCE:  # another agent's failed session is not hers to feel
                    self.state.on_event(kind)
        if self.behavior is not None:
            for kind in ended:
                self.behavior.event(kind)
        signals = self.signals
        # The coding-session consent, pause and blacklist hold both a signal and a thought naming the session, and
        # without screen awareness there are neither.
        allowed = not hidden and self.attention is not None and self._signals_allowed(event.to_dict())
        handled = signals is not None and allowed and signals.on_transition(was, row, event)
        if turned and allowed and not handled and self.thoughts is not None:
            self.thoughts.notice(turned, {"session_id": after.display_id, "state": after.state})

    def _signals_allowed(self, row):
        """row: an event or registry session dict. Whether the coding-session consent, pause, secure input and the
        lists (_session_hidden) let her name its session."""
        if self.observation_paused() or self.resetting or not self.consent.snapshot()[0]["agent_sessions"]:
            return False
        attention = self.attention
        if attention is not None:
            with attention.lock:
                if attention._secure:
                    return False
        return not self._session_hidden(row)

    def _session_hidden(self, row):
        """Whether the lists hide row's session, an event or registry session dict: by its app and each name it goes by
        (a "title" in row, the name /rename gave it, its kept title), or by a title rule naming its folder or project, as
        the work log reads it. One the session logs hid stays hidden, and so does every one while no lists can be read;
        without screen awareness the stored lists still name what the user hides."""
        source, session_id, cwd = row["source"], row["session_id"], row.get("cwd")
        logs = self.session_logs
        if logs is not None and logs.hidden(source, session_id):
            return True
        lists = self.stored_blacklist()
        rules = lists.rules() if lists is not None else None
        if rules is None:
            return True
        with self.registry.cv:
            session = self.registry.sessions.get((source, session_id))
            kept = session and session.title
        named = clean_title(logs.title(source, session_id)) if logs is not None else None
        windows = [_session_window({**row, "title": title}) for title in {row.get("title"), named, kept}]
        return any(lists.hides({"app": w["app"], "bundle_id": w["bundle_id"], "url_host": None, "title": w["window"]}, rules)
                   for w in windows) or any(lists.hides_text(text, rules) for text in (cwd, cwd and project(cwd)) if text)

    def observe_agent_event(self, event, body, logged=False):
        """An observe-only event from a hook, or from a session log when logged: record_agent_event, then ingest with
        the cards it answers retired. A logged event of an own session is dropped, its own hooks or app-server report
        it; one of a session the blacklist hides (_log_hidden) is ingested only, and none goes in during a reset or
        shutdown or once the logs stopped. Whether it went in."""
        if logged and (self.resetting or self.closing or self.own_session(event)):
            return False
        titled = self.registry.title_generation  # before the check, so a revocation in between drops the title
        logs = self.session_logs
        if logged and logs is not None and not logs.running:  # stopped while this event was on its way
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
        """Whether the blacklist hides a logged event's session by its title: the name /rename gave it, else its kept
        title, else this prompt; a session hidden by its prompt, which is not kept, stays hidden while the logs are
        read."""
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
        """Whether the lists hide source's coding session by this title, all of them while no lists can be read;
        SessionLogs asks it of a /rename name."""
        lists = self.stored_blacklist()
        return lists is None or lists.hides({"app": source, "bundle_id": None, "url_host": None, "title": clean_title(title)})

    def _log_title(self, event, named, prompt, generation):
        """After the event put its session in the registry: the session's title, the name /rename gave it or else its
        first readable human prompt; kept only with typed_text, outside a pause, without secure input and while no
        forget_titles() came after generation was read."""
        if (named or prompt) is None or not self.consent.snapshot()[0]["typed_text"] or self.observation_paused():
            return
        attention = self.attention
        if attention is not None and attention.secure_input():
            return
        self.registry.set_title(event.key, named or prompt, named=named is not None, generation=generation)

    def own_session(self, event):
        """True for an event of a Claude or Codex session this app runs itself."""
        manager = self.sessions
        if manager is None:
            return False
        if event.source == "claude":
            return event.session_id in manager.native_ids()
        return any(s.target == "codex" and s.native_id == event.session_id for s in list(manager.sessions.values()))

    def retire_cards(self, event):
        """Cancel cards this event shows were answered elsewhere or can no longer matter."""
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
        """A hook event into events_raw under its session's title:a prompt the user sent as "prompt", its text
        only with typed_text; a prompt something else sent, a finished tool, a stop and a wait for the user as
        "agent". Without coding-session sharing nothing is read or stored; other kinds, and anything while paused,
        store nothing."""
        attention = self.attention
        generation = attention and attention.typed_generation  # before consent, so a revocation in between drops the text
        agent_generation = attention and attention.agent_generation  # and drops the row
        with self.consent.lock:
            permissions = self.consent.snapshot()[0]
        if not (plugins.on("coding_sessions") and permissions["agent_sessions"]):
            return
        title = body.get("session_title")
        session = {**event.to_dict(), "title": title if isinstance(title, str) and title else None}
        signals = self.signals
        if signals is not None and attention is not None and self._signals_allowed(session):
            signals.on_hook(event, body)
        if attention is None or self.observation_paused() \
                or event.kind not in ("prompt_submit", "tool_end", "stop", "subagent_stop", "awaiting_input"):
            return
        prompt = body.get("prompt")
        if event.kind == "prompt_submit" and not (isinstance(prompt, str) and prompt):
            return
        row = {"ts": event.ts, **_session_window(session)}
        agent = lambda role, subrole=None, value=None: {**row, "kind": "agent", "role": role,  # noqa: E731
                                                        "subrole": subrole and subrole[:RAW_TEXT["subrole"]],
                                                        "value": value}
        observations=getattr(self.character_agent,'observations',None)
        if event.kind == "prompt_submit":
            # Markup is what Claude Code injects (task notifications, command output).
            origin = "subagent" if event.source == "codex" and isinstance(body.get("agent_id"), str) and body["agent_id"] \
                else "system" if prompt.lstrip().startswith("<") else "unknown"
            attention.ingest_events(
                [{**row, "kind": "prompt", "role": origin, "value": prompt[:PROMPT_MAX] if permissions["typed_text"] else None,
                  "value_len": len(prompt)} if origin == "unknown" else agent("notification", origin)],
                typed_generation=generation, agent_generation=agent_generation)
            if observations: observations.ingest_hook(event,body,origin=origin,typed_generation=generation,title=row["window"])
            return
        message = body.get("last_assistant_message")
        message = message[:AGENT_TEXT_MAX] if isinstance(message, str) and message else None
        if event.kind == "tool_end":
            rows = [agent("tool", event.tool_name, (event.tool_summary or "")[:AGENT_TEXT_MAX] or None)]
        elif event.kind == "awaiting_input":
            rows = [agent("waiting")]
        else:
            rows = [agent("stop" if event.kind == "stop" else "subagent", value=message)]
        attention.ingest_events(rows, typed_generation=generation, agent_generation=agent_generation)
        if observations: observations.ingest_hook(event,body,typed_generation=generation,title=row["window"])

    def _spans(self, spans, until):
        """spans with the open one ended now, [now, until] added unless until is None, and those older than RAW_PAST gone."""
        now = self.clock()
        if spans and spans[-1][1] > now:
            spans[-1][1] = now
        return [span for span in spans if span[1] >= now - RAW_PAST] + ([] if until is None else [[now, until]])

    def load_receipts(self, db, lock):
        """At start: the newest finished receipts kept in db answer repeats of their keys; new ones are kept there,
        under lock, db's store lock. A request still running when agentd stopped has none, so its repeat runs again."""
        self._receipts_lock = lock
        with self._receipts_lock:
            rows = db.execute("SELECT key, request, answer FROM (SELECT rowid AS n, * FROM idempotency_receipts"
                              " WHERE length(request) = 64 ORDER BY n DESC LIMIT ?) ORDER BY n", (RECEIPTS_KEPT,)).fetchall()
            self.receipts_db = db
            for key, request, answer in rows:
                done = threading.Event()
                done.set()
                self._receipts[key] = {"request": request, "done": done, "answer": tuple(json.loads(answer))}


def _session_window(row):
    """An event or registry session dict as the events_raw window the blacklist judges."""
    title = row.get("title")
    return {"app": row["source"], "bundle_id": (row.get("origin") or {}).get("bundle_id"),
            "window": title and title[:RAW_TEXT["window"]], "doc": row.get("cwd") and row["cwd"][:RAW_TEXT["doc"]],
            "label": row["session_id"][:RAW_TEXT["label"]]}
