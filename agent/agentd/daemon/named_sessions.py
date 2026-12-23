"""The coding sessions she may name: consent, pause, blacklist and hidden ones decide."""
from sessions.titles import clean as clean_title


def session_judge(server):
    """The registry snapshot and shown(row): whether consent, pause and blacklist let her name the session of row."""
    snapshot, titles, logs = server.registry.snapshot(), server.registry.titles(), server.session_logs

    def allowed(row):
        named = clean_title(logs.title(row["source"], row["session_id"])) if logs is not None else None
        return server._signals_allowed({**row, "title": named or titles.get(row["display_session"])}) \
            and not (logs is not None and logs.hidden(row["source"], row["session_id"]))

    hidden = {s["display_session"] for s in snapshot["sessions"] if not allowed(s)}
    return snapshot, lambda row: row["display_session"] not in hidden and allowed(row)


def named_sessions(server, judged=None):
    """judged: a session_judge result."""
    snapshot, shown = judged or session_judge(server)
    return {**snapshot, "sessions": [s for s in snapshot["sessions"] if shown(s)],
            "outcomes": [o for o in snapshot["outcomes"] if shown(o)]}
