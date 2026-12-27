"""Moves out of an agentd.sqlite from before version 3 what other files hold now."""
from contextlib import closing
import json
import logging
import sqlite3
import time

from infra import paths
from infra.store import _damaged
from observation.timeline import summary_requires
from personal.history import terms

LOG = logging.getLogger(__name__)
DROPPED = ("observation_briefs", "observation_brief_failures", "observation_content", "observation_frames", "observation_analyses",
           "observation_processed", "observation_input_identity", "observation_aliases", "observation_work_events",
           "trace_events", "memory_agent_runs", "memory_agent_events", "semantic_attempts")


def move_out(db, path):
    """In open_store's transaction. Every step can run again after a start that was cut short."""
    tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    _summaries(db, paths.timeline_db(path.parent))
    if tables >= {"observation_briefs", "observation_work_events", "observation_frames"}:
        _reports(db)
    if "memory_agent_runs" in tables:
        _runs(db, paths.runs_db(path.parent))
    drop_moved(db)
    db.execute("DELETE FROM memory_settings WHERE key='observation_gone_rowid'")


def drop_moved(db):
    """The caller's VACUUM then leaves no page of them."""
    db.execute("PRAGMA secure_delete=OFF")
    for table in DROPPED:
        db.execute(f"DROP TABLE IF EXISTS {table}")
    db.execute("PRAGMA secure_delete=ON")


def _summaries(db, path):
    if not path.is_file():
        return
    try:
        with closing(sqlite3.connect(path)) as timeline:
            rows = timeline.execute("SELECT rowid, text, screen, typed, windows FROM summaries").fetchall() \
                if timeline.execute("SELECT 1 FROM sqlite_master WHERE name='summaries'").fetchone() else ()
    except sqlite3.DatabaseError as error:
        if not _damaged(error):
            raise
        LOG.warning("the ten-minute summaries were not read and start over: %s", error)
        return
    for row in rows:
        if db.execute("INSERT OR IGNORE INTO screen_summaries VALUES(?,?,?,?,?)", row).rowcount:
            db.execute("INSERT INTO screen_summaries_fts(rowid, body) VALUES(?,?)", (row[0], " ".join(terms(row[1]))))


def _runs(db, path):
    """What each run used and, for two days, read: from the run's second record into its one record."""
    from character_agent.services.store import DETAIL_KEEP, RunStore
    rows = db.execute("SELECT run_id, prompt_version, backend, model, state, detail, redacted_reason FROM memory_agent_runs"
                      " WHERE started_at >= ?", (time.time() - DETAIL_KEEP,)).fetchall()
    if not rows:
        return
    with closing(RunStore(path)) as runs, runs.lock, runs.db:
        for run_id, purpose, backend, model, state, raw, reason in rows:
            old = json.loads(raw or "{}")
            detail = None
            if old.get("proposals") or purpose.startswith("memory_extract") and "output" in old:
                request = json.loads(old["request"]) if isinstance(old.get("request"), str) else {}
                evidence = request.get("evidence", {}).get("evidence", {})
                detail = {"user_input": old.get("user_input", ""), "proposals": old.get("proposals", []), "sources": evidence.get("sources", [])}
            runs.db.execute("UPDATE character_runs SET purpose = ?, backend = ?, model = ?, usage = ?, detail = ?, redacted_reason = ?,"
                            " result = CASE WHEN ? THEN json_set(COALESCE(NULLIF(result, 'null'), '{}'), '$.outcome', ?) ELSE result END"
                            " WHERE run_id = ?",
                            (purpose.removesuffix("-v2"), backend, model, json.dumps(old["usage"]) if old.get("usage") else None,
                             json.dumps(detail, ensure_ascii=False) if detail else None, reason,
                             state in ("committed", "no_new_knowledge", "rejected"), state, run_id))


def _reports(db):
    """observation_briefs move to the days and weeks without a row; one made from something that is gone goes."""
    gone = db.execute("SELECT COALESCE(MAX(CAST(value AS INTEGER)),0) FROM memory_settings"
                      " WHERE key='observation_gone_rowid'").fetchone()[0]

    def read(source):
        """(id, the kinds it needs, the WINDOW fields it was made from) of a source; None when it is gone."""
        kind, ident = source["kind"], source["id"]
        if kind == "timeline_summary":
            row = db.execute("SELECT screen, typed, windows FROM screen_summaries WHERE segment=?", (int(ident),)).fetchone()
            return row and ("tl-" + ident, summary_requires(row[0], row[1]), json.loads(row[2]))
        if kind == "episode":
            row = db.execute("SELECT threads, apps, hosts, titles FROM episodes WHERE id=?", (ident,)).fetchone()
            if row is None:
                return None
            threads, apps, hosts, titles = map(json.loads, row)
            return "episode:" + ident, [kind for thread in threads for kind in thread["requires"]], \
                [(app, app, None, None) for app in apps] + [(None, None, host, None) for host in hosts] \
                + [(None, None, None, title) for title in titles]
        frames = db.execute(
            "SELECT json_extract(d.value, '$.requires'), f.metadata FROM observation_work_events w JOIN json_each(w.dependencies) d"
            " LEFT JOIN observation_frames f ON f.id = json_extract(d.value, '$.id') AND f.rowid > ? WHERE w.id = ?",
            (gone, ident)).fetchall()
        if not frames or any(metadata is None for _, metadata in frames):
            return None
        seen = [json.loads(metadata) for _, metadata in frames]
        return ident, [kind for requires, _ in frames for kind in json.loads(requires)], \
            [(m.get("app"), m.get("bundle_id"), m.get("url_host"), m.get("title") or m.get("window")) for m in seen]

    for character_id, period, date, state, body, dependencies, at in db.execute(
            "SELECT character_id, CASE period WHEN 'daily' THEN 'day' ELSE 'week' END, date, state, body, dependencies,"
            " updated_at FROM observation_briefs WHERE state IN ('completed', 'dismissed')").fetchall():
        report, sources = json.loads(body or "{}"), [read(source) for source in json.loads(dependencies or "[]")]
        details = [row["detail"] for row in report.get("observed_details", [])]
        suggestions = [f"{row['action']}: {row['reason']}" for row in report.get("next_steps", [])] \
            + [f"{row['problem']}: {row['optimization']}" for row in report.get("recurring_problems", [])]
        headline = next(iter(details + suggestions), "")
        if state == "completed" and (None in sources or not headline):
            continue
        told = {"projects": [{"project": "", "summary": text} for text in details[1:]], "suggestions": suggestions,
                "windows": [window for _, _, windows in sources for window in windows]}
        requires = sorted({kind for _, kinds, _ in sources for kind in kinds})
        db.execute("INSERT OR IGNORE INTO day_summaries (id, character_id, period, date, timezone, headline, body, inject,"
                   " partial, sources, requires, state, generated_at) VALUES (?, ?, ?, ?, '', ?, ?, ?, 0, ?, ?, ?, ?)",
                   (f"{character_id}-{period}-{date}", character_id, period, date, headline, json.dumps(told, ensure_ascii=False),
                    "; ".join(details), json.dumps([ident for ident, _, _ in sources]), json.dumps(requires), state, at))
