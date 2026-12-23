"""Which session her body follows and the state it shows of it; the registry keeps its own raw focus for her face."""

ACCOMPANY = ("thinking", "running_tool", "compacting", "subagent", "background")  # one pose: a change within it is none
ATTEND = ("awaiting_approval", "awaiting_input", "error", "done")
NEEDS_USER = ("awaiting_approval", "awaiting_input", "error")
FAMILIES = {**{state: "accompany" for state in ACCOMPANY}, **{state: "attend" for state in ATTEND}}
SETTLE = 1.5  # seconds another state holds before her body shows it
MIN_HOLD = 3.0  # seconds a state her body shows holds before another state of the same session replaces it
TAKE_AFTER = 30.0  # seconds another session stays busy before it takes the focus from one that is neither busy nor waiting


class SessionFocus:
    """Called under the registry's lock."""

    def __init__(self):
        self._key = None  # display_session of the hook session she follows
        self._busy = {}  # display_session -> clock time its run in ACCOMPANY began
        self._tool = {}  # display_session -> clock time its run of running_tool began
        # {session, pose, state, since}: what her body shows, and what waits to replace it
        self._shown = self._pending = None
        self.view = self._facts(None, "idle", "idle")

    def update(self, rows, role, now):
        """rows: display_session -> (state, priority, since); role: the registry's focus while her own run holds it."""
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
        """The current one while busy or needing the user, else one needing the user, else the longest busy."""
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
        ready = [name for name in rows if name in self._busy and now - self._busy[name] >= TAKE_AFTER]
        return min(ready, key=self._busy.get) if ready else current

    def _settle(self, session, state, now):
        """What needs the user shows at once; another state once it held SETTLE and the shown one MIN_HOLD."""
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
            if now - pending["since"] >= SETTLE and (shown is None or now - shown["since"] >= MIN_HOLD):
                shown = self._shown = {**pending, "since": now}
                self._pending = None
        return shown["state"] if shown is not None else "idle"

    def _facts(self, session, state, current):
        return {"session": session, "state": state, "family": FAMILIES.get(state), "current": current,
                "busy_since": self._busy.get(session), "tool_since": self._tool.get(session),
                "needs_user": current in NEEDS_USER}
