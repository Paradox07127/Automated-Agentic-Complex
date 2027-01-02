def session_state(row):
    """The last turn's outcome outlasts its brief appearance on the character."""
    state = row["effective_state"]
    if state == "idle":
        if row["completed_at"] is not None:
            return "done", row["completed_at"]
        if row["failed_at"] is not None:
            return "error", row["failed_at"]
    return state, row["observed_at"] if state == "stale" else row["since"]


def masked_names(server):
    return {ident: server.egress.observed(title) for ident, title in server.registry.titles(named=True).items()}


def session_judge(server):
    """The registry's snapshot with what the user hides left out, and whether an approval's row may be shown."""
    snapshot = server.registry.snapshot()
    hides = server._session_rules() if server._signals_open() else lambda row: True
    hidden = {s["display_session"]: hides(s) for s in snapshot["sessions"]}

    def shown(row):
        ident = row["display_session"]
        if hidden.get(ident):
            return False
        if ident.startswith("own:"):
            own = server.sessions and server.sessions.sessions.get(ident)
            if not own or hides({**row, "cwd": own.cwd}):
                return False
        if row.get("cwd") or row.get("title"):  # a card tells its own folder and title
            return not hides(row)
        if ident not in hidden:  # the session is gone
            hidden[ident] = hides(row)
        return not hidden[ident]

    return {**snapshot, "sessions": [s for s in snapshot["sessions"] if not hidden[s["display_session"]]],
            "outcomes": [o for o in snapshot["outcomes"] if shown(o)]}, shown


def named_sessions(server):
    return {**session_judge(server)[0], "titles": server.registry.titles(named=True)}
