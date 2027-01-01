from collections import OrderedDict, deque
import hashlib
import json
import threading
import time

from observation.session_focus import SessionFocus

STATES = ("awaiting_approval", "awaiting_input", "error", "running_tool", "thinking",
          "compacting", "subagent", "done", "background", "stale", "idle")
PRIORITY = {state: index for index, state in enumerate(STATES)}

# Seconds a state may stand without a newer event; None never expires.
TTL = {"error": 30.0, "awaiting_approval": None, "awaiting_input": 600.0,
       "running_tool": 180.0, "thinking": 600.0, "compacting": 600.0,
       "subagent": 1800.0, "done": 4.0, "background": 1800.0, "stale": None, "idle": None}
LOST_WHEN_EXPIRED = {"running_tool", "thinking", "compacting"}

INTENTS = {"error": "apologize", "awaiting_approval": "offer", "awaiting_input": "listen",
           "running_tool": "explain", "thinking": "think", "compacting": "think",
           "subagent": "acknowledge", "done": "celebrate", "background": "think", "stale": "idle", "idle": "idle"}

TOOL_KINDS = {"tool_start", "tool_end", "tool_failure"}
BUBBLE_KINDS = {"permission_request", "awaiting_input", "stop_failure"}
TURN_END_KINDS = {"stop", "stop_failure", "interrupt"}
HISTORY = 1024
COALESCE = 0.3  # seconds a session's tool events are merged into one
SESSION_TTL = SUBAGENT_TTL = 1800.0  # seconds without an event
DESKTOP_DONE_SECONDS = 30 * 60
APPS = {"claude": "Claude Code", "codex": "Codex"}
TERMINAL = ("done", "error")
WAITING = {"awaiting_approval": "waiting for approval", "awaiting_input": "waiting for a reply"}


def remember(memory, key, value, cap):
    memory[key] = value
    memory.move_to_end(key)
    while len(memory) > cap:
        memory.popitem(last=False)


def occurrence_id(display_session, run_id, state, at):
    digest = hashlib.sha256(json.dumps([display_session, run_id, state, at]).encode()).hexdigest()[:32]
    return f"{state}-{digest}"


def own_app_wait(row):
    """The state word of a Session.to_dict row waiting on a permission answer in its own app, else None."""
    if row["effective_state"] != "awaiting_approval" or row["pending_approvals"]:
        return None
    return f"waiting for confirmation in {APPS.get(row['source'], row['source'])}"


class Session:
    def __init__(self, source, session_id, now):
        self.source = source
        self.session_id = session_id
        self.cwd = None
        self.state = "idle"
        self.shown = "idle"
        self.effective_since = now
        self.claude_status = None
        self.revision = 0
        self.turn_ended = False
        self.started_at = None
        self.completed_at = None
        self.failed_at = None
        self.expires_at = None
        self.tool_name = None
        self.tool_category = None
        self.tool_target = None
        self.last_tool_target = None
        self.last_event = now
        self.event_times = {}  # Keep each log's time even after its sub-agent has stopped.
        self.subagents = {}
        self.approvals = {}  # card -> (agent, time, tool), None for the session itself
        self.asked = {}  # agent -> (time, tool) for approvals in the original app
        self.inputs = {}
        self.pending_tool = None
        self.tool_window_until = 0.0
        self.origin = None
        self.unserved = False  # its last turn failed because a service did not take the work; not in to_dict
        self.title = None  # its name or first prompt; not in to_dict: not in /state
        self.named = False  # whether title is a name

    @property
    def display_id(self):
        return f"{self.source}:{self.session_id}"

    @property
    def turn(self):
        """Names the turn it is in or last ended."""
        return self.source, self.session_id, self.started_at

    @property
    def effective_state(self):
        if self.approvals:
            return "awaiting_approval"
        if self.state in WAITING:
            return "idle" if self.claude_status == "idle" else self.state
        if self.claude_status in WAITING:
            return self.claude_status
        if self.state in ("idle", "done", "stale") and self.subagents:
            return "subagent"
        if self.state == "stale" and self.claude_status == "idle":
            return "idle"
        if self.claude_status == "busy" and (self.state == "stale" or self.state == "idle" and not self.turn_ended):
            return "thinking"
        return self.state

    def forget_status(self):
        self.revision += 1
        self.claude_status = None

    def to_dict(self):
        return {"display_session": self.display_id, "source": self.source,
                "session_id": self.session_id, "cwd": self.cwd, "state": self.state,
                "effective_state": self.effective_state, "started_at": self.started_at,
                "completed_at": self.completed_at,
                "failed_at": self.failed_at,
                "since": self.effective_since, "tool_name": self.tool_name,
                "tool_category": self.tool_category, "tool_target": self.tool_target,
                "last_tool_target": self.last_tool_target,
                "pending_approvals": sorted(self.approvals), "origin": self.origin, "observed_at": self.last_event}



class Registry:
    def __init__(self, epoch=None, clock=time.time):
        self.epoch = int(time.time()) if epoch is None else epoch
        self.clock = clock
        self.cv = threading.Condition(threading.RLock())
        self.sessions = {}
        self.desktop_retired = {}
        self.desktop_seen = {}
        self.outcomes = deque(maxlen=256)
        self.intents = deque(maxlen=256)
        self.current_intent = None
        self.intent_seq = 0
        self.activity = self.mood = self.face = None  # behavior tick; None until it first picks
        self.role_focus = None
        self.consumed = None
        # called under cv
        self.on_intent = None
        self.session_focus = SessionFocus()
        self._asked = None
        self.on_session = None  # called under cv
        self.turn_generation = 0
        self.title_generation = 0
        self._ended_turns = OrderedDict()
        self._digests = OrderedDict()
        self._removed_sessions = OrderedDict()

    def superseded(self, event):
        session = self.sessions.get(event.key)
        if session is None:
            return False
        # A subagent's log is read apart from its parent's: what it did before the user's last message says only that it ended.
        return event.ts < session.event_times.get(event.agent_id, event.ts) or bool(event.agent_id) \
            and event.kind != "subagent_stop" and event.ts < (session.started_at or event.ts)

    def ingest(self, event):
        with self.cv:
            if self.superseded(event):
                return
            if event.key in self._removed_sessions:
                if event.kind != "prompt_submit":
                    return
                self._removed_sessions.pop(event.key)
            self._tick(event.ts)
            self._apply(event)
            self._refocus(event.ts)

    def forget_session(self, source, session_id):
        with self.cv:
            key = (source, session_id)
            self.sessions.pop(key, None)
            self.desktop_retired.pop(key, None)
            remember(self._removed_sessions, key, True, HISTORY)
            self._refocus(self.clock())

    def keep_sessions(self, keys):
        with self.cv:
            self.sessions = {key: session for key, session in self.sessions.items() if key in keys}
            self.desktop_retired = {key: row for key, row in self.desktop_retired.items() if key in keys}
            self._refocus(self.clock())

    def tick(self, now=None):
        now = self.clock() if now is None else now
        with self.cv:
            self._tick(now)
            self._refocus(now)

    def claude_sessions(self, own):
        with self.cv:
            return {s.session_id: (s, s.revision) for s in self.sessions.values()
                    if s.source == "claude" and s.session_id not in own}

    def reopen(self, key, cwd, at):
        """Under cv, before observe_claude(): a session whose app has it open though no event came; None when it is known or forgotten."""
        if key in self.sessions or key in self._removed_sessions:
            return None
        self.desktop_retired.pop(key, None)
        session = self.sessions[key] = Session(*key, at)
        session.cwd = cwd
        session.shown = None  # its state is told as new
        return session

    def observe_claude(self, asked, answers):
        """An event or card decision during the query wins, even if its log time is earlier."""
        with self.cv:
            changed = False
            for session in self.sessions.values():
                if session.source != "claude":
                    continue
                current = asked.get(session.session_id) == (session, session.revision)
                answer = answers.get(session.session_id) if current else None
                status, origin = answer or (None, None)
                known = session.origin
                if origin and not (known and known["pid"] == origin["pid"]):
                    kind = known["kind"] if known and known["kind"] != "unknown" else origin["kind"]
                    session.origin = {**(known or origin), "kind": kind, "pid": origin["pid"]}
                session.claude_status = status
                if session.effective_state != session.shown:
                    changed = True
            if changed:
                self._refocus(self.clock())
            return changed

    def set_title(self, key, title, named=False, generation=None):
        with self.cv:
            session = self.sessions.get(key)
            if generation is not None and generation != self.title_generation:
                return
            if session is not None and (named or session.title is None):
                session.title, session.named = title, named

    def forget_titles(self):
        with self.cv:
            self.title_generation += 1
            for session in self.sessions.values():
                session.title, session.named = None, False

    def forget_asked(self, key):
        """Not a name that its app gave."""
        with self.cv:
            session = self.sessions.get(key)
            if session is not None and not session.named:
                session.title = None

    def titles(self, named=False):
        """named: only the names, not what the user wrote first."""
        with self.cv:
            return {s.display_id: s.title for s in self.sessions.values() if s.title is not None and (s.named or not named)}

    def approval_resolved(self, key, request_id, decision, now=None):
        now = self.clock() if now is None else now
        with self.cv:
            self._tick(now)
            session = self.sessions.get(key)
            if session is not None and request_id in session.approvals:
                session.forget_status()
                agent_id, since, tool = session.approvals.pop(request_id)
                if decision is None:
                    session.asked[agent_id] = since, tool
                elif decision == "abandoned":
                    session.inputs[agent_id] = now, (None, None, None)
                if not self._show_wait(session):
                    if decision == "allow":
                        self._set(session, "running_tool", now, *tool)
                    elif decision in ("deny", "retired"):
                        self._set(session, "thinking", now)
            self._refocus(now)

    def _show_wait(self, session):
        if session.approvals:
            _, since, tool = next(reversed(session.approvals.values()))
            self._set(session, "awaiting_approval", since, *tool)
        elif session.asked:
            since, tool = next(reversed(session.asked.values()))
            self._set(session, "awaiting_approval", since, *tool)
        elif session.inputs:
            since, tool = next(reversed(session.inputs.values()))
            self._set(session, "awaiting_input", since, *tool)
        else:
            return False
        return True

    def is_replay(self, event):
        if event.kind not in ("stop", "permission_request"):
            return False
        with self.cv:
            if event.digest in self._digests and (event.kind == "stop" or self._turn_ended(event)):
                self.outcomes.append({"display_session": f"{event.source}:{event.session_id}",
                                      "source": event.source, "session_id": event.session_id,
                                      "kind": "replay_dropped", "ts": event.ts})
                return True
            remember(self._digests, event.digest, True, HISTORY)
            return False

    def front(self, now=None):
        """SessionFocus.view: the session she attends to and its state."""
        self.tick(now)
        with self.cv:
            return dict(self.session_focus.view)

    def snapshot(self, now=None):
        self.tick(now)
        with self.cv:
            return {"epoch": self.epoch, "focus": dict(self.session_focus.view),
                    "sessions": [s.to_dict() for s in self.sessions.values()],
                    "outcomes": list(self.outcomes)}

    def set_activity(self, activity, mood, face):
        """face: the mood the intent takes to her face; mood: the one she is in."""
        with self.cv:
            if (activity, mood, face) != (self.activity, self.mood, self.face):
                self.activity, self.mood, self.face = activity, mood, face
                self._refocus(self.clock())

    def set_role_focus(self, focus, *, generation):
        with self.cv:
            self.role_focus = dict(focus) if focus else None
            self.turn_generation = generation
            self._refocus(self.clock())

    def occurrence_of(self, session):
        """Under cv."""
        return occurrence_id(session.display_id, None, session.state,
                             session.completed_at if session.state == "done" else session.failed_at)

    def withheld(self, occurrence):
        """Under cv."""
        return self.consumed is not None and self.consumed.take(occurrence)

    def intents_since(self, seq):
        with self.cv:
            return [intent for intent in self.intents if intent["seq"] > seq]

    def publish_event(self, event, data):
        with self.cv:
            self.intent_seq += 1
            self.intents.append({**data, "seq": self.intent_seq, "event": event,
                                 **({"epoch": self.epoch} if event == "snapshot" else {})})
            self.cv.notify_all()
            return self.intent_seq

    def wait_for_intent(self, seq, timeout):
        with self.cv:
            if self.intent_seq <= seq:
                self.cv.wait(timeout)

    def _apply(self, event):
        key, now = event.key, event.ts
        session = self.sessions.get(key)
        if event.kind == "session_end":
            if session is not None:
                ended = "done" if session.completed_at is not None else "error"
                since = session.failed_at if ended == "error" else session.completed_at
                if since is not None:
                    self.desktop_retired[key] = {**session.to_dict(), "effective_state": ended, "since": since}
                self._record(session, "ended", now)
                del self.sessions[key]
            return
        if session is None:
            self.desktop_retired.pop(key, None)
            session = self.sessions[key] = Session(event.source, event.session_id, now)
        session.forget_status()
        session.event_times[event.agent_id] = now
        session.last_event = max(session.last_event, now)
        session.cwd = event.cwd or session.cwd
        session.origin = event.origin or session.origin
        if event.kind in TURN_END_KINDS or event.kind == "subagent_stop" and event.agent_id:
            for request_id, (owner, _, _) in list(session.approvals.items()):
                if owner == event.agent_id:
                    del session.approvals[request_id]
            session.asked.pop(event.agent_id, None)
            session.inputs.pop(event.agent_id, None)
        if event.kind in ("prompt_submit", "interrupt") and not event.agent_id:  # no question stands in its app past these
            session.asked.clear()
            session.inputs.clear()
        if event.agent_id and event.kind not in BUBBLE_KINDS:
            return self._apply_subagent(session, event)
        if event.kind in ("tool_end", "tool_failure") and self._turn_ended(event):
            return
        if event.kind in TOOL_KINDS:
            if event.kind == "tool_failure":
                self._record(session, "tool_failure", now, tool_name=event.tool_name, tool_category=event.tool_category)
            if now < session.tool_window_until:
                session.pending_tool = event
            else:
                self._apply_tool(session, event, now)
            return
        if event.kind in ("notification", "other", "subagent_stop"):
            return
        if event.kind == "compact_end":
            ttl = TTL[session.state]
            session.expires_at = None if ttl is None else now + ttl
            return
        session.pending_tool = None
        kind = event.kind
        if kind in TURN_END_KINDS and not event.agent_id:
            session.turn_ended = True
            if event.turn_id:
                remember(self._ended_turns, (event.source, event.session_id, event.turn_id), True, HISTORY)
        if kind == "prompt_submit":
            session.turn_ended = False
            session.started_at = now
            if not self._show_wait(session):
                self._set(session, "thinking", now)
        elif kind == "permission_request":
            tool = event.tool_name, event.tool_category, event.tool_target
            session.asked.pop(event.agent_id, None)
            if event.request_id:
                session.approvals[event.request_id] = event.agent_id, now, tool
            else:
                session.asked[event.agent_id] = now, tool
            self._show_wait(session)
        elif kind == "awaiting_input":
            session.inputs[event.agent_id] = now, (event.tool_name, event.tool_category, event.tool_target)
            self._show_wait(session)
        elif kind == "stop":
            self._set(session, "done", now)
            self._record(session, "done", now)
        elif kind == "stop_failure":
            if event.agent_id:
                session.subagents.pop(event.agent_id, None)
            self._set(session, "error", now)
            self._record(session, "error", now)
        elif kind == "interrupt":
            self._set(session, "idle", now)
            self._record(session, "interrupted", now)

    def _turn_ended(self, event):
        return bool(event.turn_id) and (event.source, event.session_id, event.turn_id) in self._ended_turns

    def _apply_subagent(self, session, event):
        now = event.ts
        if event.kind in TOOL_KINDS:
            session.asked.pop(event.agent_id, None)
            if event.kind != "tool_start":
                session.inputs.pop(event.agent_id, None)
        if session.state in WAITING and not self._show_wait(session):
            self._set(session, "thinking", now)
        if event.kind == "subagent_stop":
            if session.subagents.pop(event.agent_id, None) is not None:
                self._record(session, "subagent_done", now, event.agent_id)
            return
        session.subagents[event.agent_id] = now

    def _apply_tool(self, session, event, now):
        session.pending_tool = None
        session.tool_window_until = now + COALESCE
        session.asked.pop(None, None)
        session.inputs.pop(None, None)
        if self._show_wait(session):
            return
        if event.kind == "tool_start":
            self._set(session, "running_tool", now, event.tool_name, event.tool_category, event.tool_target)
        else:
            self._set(session, "thinking", now)

    def _set(self, session, state, now, tool_name=None, tool_category=None, tool_target=None):
        if state == 'done':
            session.completed_at = now
        elif state != 'idle' or session.state != 'done':
            session.completed_at = None
        if state == 'error':
            session.failed_at = now
        elif state != 'idle' or session.state != 'error':
            session.failed_at = None
        session.state = state
        if session.claude_status is None:
            session.effective_since = now
        ttl = TTL[state]
        session.expires_at = None if ttl is None else now + ttl
        session.tool_name = tool_name
        session.tool_category = tool_category
        session.tool_target = tool_target
        if tool_name:
            session.last_tool_target = tool_target

    def _record(self, session, kind, now, agent_id=None, tool_name=None, tool_category=None):
        entry = {"display_session": session.display_id, "source": session.source,
                 "session_id": session.session_id, "kind": kind, "ts": now}
        if agent_id:
            entry["agent_id"] = agent_id
        if tool_name:
            entry["tool_name"] = tool_name
        if tool_category:
            entry["tool_category"] = tool_category
        self.outcomes.append(entry)

    def _tick(self, now):
        for key, row in list(self.desktop_retired.items()):
            if now - row['since'] >= DESKTOP_DONE_SECONDS:
                del self.desktop_retired[key]
        for key, session in list(self.sessions.items()):
            if session.pending_tool is not None and now >= session.tool_window_until:
                self._apply_tool(session, session.pending_tool, session.tool_window_until)
            if session.expires_at is not None and now >= session.expires_at and not (
                    session.state == "running_tool" and session.claude_status == "busy"):
                if session.state == "awaiting_input":
                    session.inputs.clear()
                if not self._show_wait(session):
                    self._set(session, "stale" if session.state in LOST_WHEN_EXPIRED else "idle", now)
            for agent_id, last_event in list(session.subagents.items()):
                if now - last_event >= SUBAGENT_TTL:
                    del session.subagents[agent_id]
            # Its own app may be closed with the question still in it; a card here stands until it is answered.
            asked = session.state == "awaiting_approval" and not session.approvals
            if ((asked or session.state in ("idle", "stale")) and not session.subagents and session.claude_status is None
                    and now - session.last_event >= SESSION_TTL):
                self._record(session, "expired", now)
                del self.sessions[key]

    def _refocus(self, now):
        role = self.role_focus
        if role is not None and role["expires_at"] is not None and role["expires_at"] <= self.clock():
            role = None
        rows = {}
        for session in self.sessions.values():
            state = session.effective_state
            if session.shown != state:
                session.shown, session.effective_since = state, now
                if self.on_session is not None:
                    self.on_session({"session_id": session.session_id, "kind": "state", "state": state})
            rows[session.display_id] = state, PRIORITY[state], session.effective_since
        self.session_focus.update(rows, role, now)
        intent, last = self._intent(), self.current_intent
        if last is not None and intent == {k: v for k, v in last.items() if k != "seq"}:
            return
        self.intent_seq += 1
        self.current_intent = {**intent, "seq": self.intent_seq}
        self.intents.append(self.current_intent)
        self._ask()
        self.cv.notify_all()

    def _intent(self):
        """What her face and her body show of the session in front."""
        view, role, last = self.session_focus.view, self.role_focus, self.current_intent
        front, state = view["session"], view["state"]
        name, ends, occurrence = INTENTS[state], None, None
        if role is not None and role["display_session"] == front:
            name, ends = role.get("intent_override") or name, role["expires_at"] and int(role["expires_at"] * 1000)
            if state in TERMINAL:
                occurrence = occurrence_id(front, role["run_id"], state, role["expires_at"])
        elif state in TERMINAL:
            session = next(s for s in self.sessions.values() if s.display_id == front)
            if session.state == state:
                ends, occurrence = int(session.expires_at * 1000), self.occurrence_of(session)
            else:  # she shows the end a little longer than the session is in it
                ends, occurrence = last["expires_at_ms"], last["occurrence_id"]
        return {"epoch": self.epoch, "display_session": front, "state": state, "intent": name, "expires_at_ms": ends,
                "activity": self.activity, "mood": self.face, "turn_generation": self.turn_generation,
                **({} if occurrence is None else {"occurrence_id": occurrence})}

    def feed_again(self):
        with self.cv:
            self._asked = None
            if self.current_intent is not None:
                self._ask()

    def _ask(self):
        intent = self.current_intent
        occurrence = intent.get("occurrence_id")
        withheld = occurrence is not None and self.withheld(occurrence)
        asked = (intent["intent"], intent["state"], intent["display_session"], withheld, occurrence)
        if self.on_intent is not None and asked != self._asked:
            self._asked = asked
            self.on_intent(intent, withheld)


BUSY = frozenset({"running_tool", "thinking", "compacting", "subagent"})
DONE_FRESH = 60.0  # seconds a successful finish keeps the state done
FAILED_FRESH = 120.0  # seconds an error keeps the state failed


def agent_state(registry_snapshot, pending, recent_terminals, now):
    sessions = registry_snapshot["sessions"]
    # Desktop presence passes only state and time, and already counts each pending card.
    waiting = [s["since"] for s in sessions if s["effective_state"] == "awaiting_input"
               or s["effective_state"] == "awaiting_approval" and (not pending or s.get("pending_approvals") == [])]
    causes = (
        ("waiting_you", list(pending) + waiting),
        ("failed", [ts for state, ts in recent_terminals if state == "error" and now - ts < FAILED_FRESH]),
        ("working", [s["since"] for s in sessions if s["effective_state"] in BUSY]),
        ("done", [ts for state, ts in recent_terminals if state == "done" and now - ts < DONE_FRESH]),
    )
    for state, times in causes:
        if times:
            return {"state": state, "since": min(times), "count": len(times)}
    return {"state": "idle", "since": None, "count": 0}
