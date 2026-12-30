import datetime
import re

from brain.markers import sticker_in
from daemon.error_record import RESTARTED
from infra.errors_generated import DETAIL_MAX

MAX_FACT = 500


def _fact_text(body):
    text = body["text"]
    return text if text.strip() and len(text) <= MAX_FACT else None


def _window_id(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _incomplete(error):
    return {"error": "delete_incomplete", "detail": f"{type(error).__name__}: {error}"[:DETAIL_MAX]}


def _add_guide_actions(server, turns):
    if not turns:
        return
    actions = server.character_agent.store.guide_actions_for_runs(turn.get("turn_id") for turn in turns)
    for turn in turns:
        if found := actions.get(turn.get("turn_id")):
            turn["guide_actions"] = found


def _add_stickers(turns):
    for turn in turns:
        if name := sticker_in(turn["raw_reply"] or ""):
            turn["sticker"] = name


def _add_failures(server, turns):
    """Why each failed turn failed: its run's failure, else its trace's error code, else null."""
    failed = [turn for turn in turns if turn["state"] == "failed"]
    if not failed:
        return
    ids = [turn["turn_id"] for turn in failed]
    runs = server.character_agent.store.results_of_runs(ids)
    rest = [ident for ident in ids if ident not in runs]
    codes = server.trace.error_codes(rest) if rest and server.trace is not None else {}
    for turn in failed:
        ident = turn["turn_id"]
        state, result = runs.get(ident, (None, {}))
        failure = result.get("failure") or {}
        code = failure.get("code")
        if code in (None, "unknown"):
            # A run with no result was cut off: a start ends it as interrupted.
            code = result.get("error") or codes.get(ident) or (RESTARTED if state == "interrupted" else None)
        turn["failure"] = code and {"code": code, "detail": failure.get("detail")}


def _add_files(server, turns):
    """What the run of each turn wrote; to a line that tells how background work came out, what that work wrote."""
    from character_agent.services.work_list import run_files
    wrote = {turn["turn_id"]: turn["turn_id"] for turn in turns if turn["turn_id"]}
    told = [turn_id for turn_id in wrote if turn_id.startswith(("report-", "own-"))]
    if told:
        with server.history.lock:
            wrote.update(server.history.db.execute(
                f"SELECT turn_id, resume_run_id FROM history_turns WHERE turn_id IN ({','.join('?' * len(told))})", told).fetchall())
    files = run_files(server, [run_id for run_id in wrote.values() if run_id])
    for turn in turns:
        if found := files.get(wrote.get(turn["turn_id"])):
            turn["files"] = [{key: file[key] for key in ("run_id", "path", "absolute_path", "version")} for file in found]


def _query_date(raw):
    """The date a YYYY-MM-DD query value names, else None."""
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw):  # fromisoformat alone also takes 20261022 and 2026-W43-4
        return None
    try:
        return datetime.date.fromisoformat(raw)
    except ValueError:
        return None
