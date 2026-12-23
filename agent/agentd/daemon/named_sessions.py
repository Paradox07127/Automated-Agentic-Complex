def session_judge(server):
    """The registry's snapshot with what the user hides left out, and whether an approval's row may be shown."""
    snapshot = server.registry.snapshot()
    hides = server._session_rules() if server._signals_open() else lambda row: True
    hidden = {s["display_session"] for s in snapshot["sessions"] if hides(s)}

    def shown(row):
        return row["display_session"] not in hidden and not hides(row)

    return {**snapshot, "sessions": [s for s in snapshot["sessions"] if s["display_session"] not in hidden],
            "outcomes": [o for o in snapshot["outcomes"] if shown(o)]}, shown


def named_sessions(server):
    return session_judge(server)[0]
