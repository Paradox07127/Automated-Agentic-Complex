"""The one place that judges which session her body follows and that session's facts: the state it shows, held against
hook chatter, how long it has been busy or running a tool, and whether it needs the user. The registry keeps its own raw
focus for her face; her body, the chooser and the behavior tick read this one."""

ACCOMPANY = ("thinking", "running_tool", "compacting", "subagent", "background")  # one pose: a change within it is none
ATTEND = ("awaiting_approval", "awaiting_input", "error", "done")
NEEDS_USER = ("awaiting_approval", "awaiting_input", "error")
FAMILIES = {**{state: "accompany" for state in ACCOMPANY}, **{state: "attend" for state in ATTEND}}
SETTLE = 1.5  # seconds another state holds before her body shows it
MIN_HOLD = 3.0  # seconds a state her body shows holds before another state of the same session replaces it
TAKE_AFTER = 30.0  # seconds another session stays busy before it takes the focus from one that is neither busy nor waiting


class SessionFocus:
    """Called under the registry's lock: update() at each of its changes and ticks, view between them."""

    def __init__(self, settle=SETTLE, min_hold=MIN_HOLD, take_after=TAKE_AFTER):
        self.settle, self.min_hold, self.take_after = settle, min_hold, take_after
        self._key = None  # display_session of the hook session she follows
        self._busy = {}  # display_session -> clock time its run in ACCOMPANY began
        self._tool = {}  # display_session -> clock time its run of running_tool began
        self._shown = self._pending = None  # {session, pose, state, since}: what her body shows, what waits to
        self.view = self._facts(None, "idle", "idle")

    def update(self, rows, role, now):
        """rows: display_session -> (state, priority, since) of each hook session; role: the registry's focus while her
        own run holds it (its display_session and state are taken as they are), else None. Returns the new view:
        {session, state: the one her body shows, family, current: the session's state now, busy_since, tool_since,
        needs_user}."""
        states = {name: row[0] for name, row in rows.items()}
        if role is not None:
            states[role["display_session"]] = role["state"]
        self._busy = {name: self._busy.get(name, now) for name, state in states.items() if state in ACCOMPANY}
        self._tool = {name: self._tool.get(name, now) for name, state in states.items() if state == "running_tool"}
        self._key = self._choose(rows, now)
        if role is not None:
            self._shown = self._pending = None
            self.view = self._facts(role["display_session"], role["state"], role["state"])
        else:
            current = rows[self._key][0] if self._key is not None else "idle"
            self.view = self._facts(self._key, self._settle(self._key, current, now), current)
        return self.view

    def _choose(self, rows, now):
        """The current session while it is busy or needs the user; else one that needs the user at once, or the
        longest busy once it has been busy TAKE_AFTER. With none current, the one the registry would take."""
        def rank(name):
            return rows[name][1], -rows[name][2]

        current = self._key if self._key in rows else None
        if current is not None and rows[current][0] in NEEDS_USER:
            return current
        waiting = [name for name, row in rows.items() if row[0] in NEEDS_USER]
        if waiting:
            return min(waiting, key=rank)
        if current is None:
            return min(rows, key=rank, default=None)
        if rows[current][0] in ACCOMPANY:
            return current
        ready = [name for name in rows if name in self._busy and now - self._busy[name] >= self.take_after]
        return min(ready, key=self._busy.get) if ready else current

    def _settle(self, session, state, now):
        """The state her body shows: idle and a state that needs the user show at once, another session drops the shown
        state at once, and another state shows once it held SETTLE and the shown one MIN_HOLD; ACCOMPANY's states
        count as one."""
        if session is None or state == "idle":
            self._shown = self._pending = None
            return "idle"
        pose = "accompany" if state in ACCOMPANY else state
        shown = self._shown
        if shown is not None and shown["session"] != session:
            shown = self._shown = None
        if shown is not None and shown["pose"] == pose:
            self._pending = None
        elif state in NEEDS_USER:
            shown = self._shown = {"session": session, "pose": pose, "state": state, "since": now}
            self._pending = None
        else:
            pending = self._pending
            if pending is None or (pending["session"], pending["pose"]) != (session, pose):
                pending = self._pending = {"session": session, "pose": pose, "state": state, "since": now}
            if now - pending["since"] >= self.settle and (shown is None or now - shown["since"] >= self.min_hold):
                shown = self._shown = {**pending, "since": now}
                self._pending = None
        return shown["state"] if shown is not None else "idle"

    def _facts(self, session, state, current):
        return {"session": session, "state": state, "family": FAMILIES.get(state), "current": current,
                "busy_since": self._busy.get(session), "tool_since": self._tool.get(session),
                "needs_user": current in NEEDS_USER}
