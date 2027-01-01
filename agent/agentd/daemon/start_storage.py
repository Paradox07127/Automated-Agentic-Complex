import json
import uuid

from character.desk_log import DeskLog
from character.focus import Focus
from piloting.bots import Bots
from piloting.pilot import AllowedPilots
from character.proactive_log import ProactiveLog
from character_agent.services.jobs import encode
from character_agent.services.store import RunStore
from character_agent.services.watch_talk import PURPOSE as WATCH
from daemon.announce import told_id
from daemon.error_record import RESTARTED
from daemon.lifecycle import forget_workspace
from infra import paths, plugins
from infra.store import open_activity
from infra.store_copy import StoreCopy
from observation.attention import AttentionStore
from observation.frames import Frames
from observation.privacy import read_consent
from observation.summary import Summaries
from observation.timeline import FROM_SCREEN, Timeline
from personal.episodes import Episodes
from personal.history import History
from personal.timed import Timed
from personal.worklog import WorkLog
from play.maa_cli import MaaCli
from play.maaend import MaaEnd
from sessions.coding_log import CodingLog
from traces.trace_store import TraceStore


def settle_copy(db):
    """Work that waited in line or was due when the copy was made may have been done since: none of it starts by itself."""
    with db:
        db.execute("UPDATE personal_jobs SET state='running' WHERE state='queued'")  # the start asks the run records how it ended
        for ident, raw in db.execute("SELECT job_id, payload FROM personal_jobs WHERE json_array_length(payload, '$.added') > 0").fetchall():
            payload = json.loads(raw)
            for word in payload["added"]:  # an unread one would have the job go on
                word["unread"] = False
            db.execute("UPDATE personal_jobs SET payload = ? WHERE job_id = ?", (encode(payload), ident))
    Timed(db).skip_due()


def remember_goals_and_candidates(memory):
    """Once per store, remember open goals as agreements and activate candidate memories."""
    if memory.setting("goals_and_candidates_remembered"):
        return
    with memory.lock, memory.db:
        for goal_id, objective in memory.db.execute(
                "SELECT goal_id, objective FROM personal_goals WHERE state IN ('active','paused')").fetchall():
            if not memory._suppressed(objective) and memory.known(objective, "agreement", "asserted_by_user", None) is None:
                memory.add(objective, "asserted_by_user", kind="agreement")
            memory.db.execute("DELETE FROM personal_goals WHERE goal_id=?", (goal_id,))
            memory.db.commit()
        memory.db.execute("UPDATE facts SET state = 'active' WHERE state = 'candidate'")
        memory.set_setting("goals_and_candidates_remembered", "1")


def follow_work_records(memory):
    """Remove typed_text where it came only from a coding prompt."""
    without = "requires = (SELECT json_group_array(value) FROM json_each(requires) WHERE value != 'typed_text')"
    typed = "requires LIKE '%\"typed_text\"%' AND json_valid(requires)"
    with memory.lock, memory.db as db:
        corrected = {row[0] for row in db.execute(f"UPDATE session_summaries SET {without} WHERE {typed} RETURNING id")}
        if not corrected:
            return
        # A previous headline contributes permissions without appearing in sources.
        kept = set()
        for ident, raw, previous in db.execute(
                "SELECT id, sources, (SELECT p.id FROM day_summaries p WHERE p.character_id = r.character_id AND p.period = r.period"
                " AND p.date = date(r.date, CASE r.period WHEN 'day' THEN '-1 day' ELSE '-7 days' END))"
                f" FROM day_summaries r WHERE {typed} AND json_valid(sources) ORDER BY period, date").fetchall():
            sources = set(json.loads(raw))
            if previous in kept or sources & kept or sources.isdisjoint(corrected) or any(s.startswith("tl-") for s in sources):
                kept.add(ident)
            else:
                db.execute(f"UPDATE day_summaries SET {without} WHERE id = ?", (ident,))
                corrected.add(ident)


def make_coding_tasks_jobs(db):
    """What Claude Code and Codex did for her, which an earlier version kept as tasks, becomes jobs, each once and under its own id. Of
    the tasks of its chats, which stay, one its end cut off is told as that."""
    never = {"proposed": "expired", "approved": "expired", "expired": "expired", "denied": "denied"}
    with db.lock, db:
        db.execute("UPDATE tasks SET state='interrupted' WHERE target='character'"
                   " AND state IN ('proposed','approved','running','returned','verifying','denied','expired')")
        told = {row[0] for row in db.execute("SELECT delivery_id FROM personal_delivery_events WHERE state='told'")}
        for ident, engine, folder, title, mode, state, created, updated, result, asked in db.execute(
                "SELECT task_id,target,cwd,title,mode,state,created_at,updated_at,result_json,requested_by FROM tasks"
                " WHERE target!='character' AND json_valid(COALESCE(result_json,'null')) AND json_valid(COALESCE(requested_by,'null'))").fetchall():
            result, asked = json.loads(result or "null") or {}, json.loads(asked or "null") or {}
            lines = "SELECT text FROM own_session_lines JOIN own_sessions USING(session_id) WHERE origin=? AND role IN "
            first = db.execute(lines + "('user') ORDER BY own_session_lines.seq LIMIT 1", (ident,)).fetchone()
            last = db.execute(lines + "('agent','error') ORDER BY own_session_lines.seq DESC LIMIT 1", (ident,)).fetchone()
            allowed = db.execute("SELECT json_extract(IIF(json_valid(attrs_json),attrs_json,NULL),'$.once') FROM task_events WHERE task_id=? AND kind='approved'", (ident,)).fetchone()
            conversation = db.execute("SELECT id FROM conversations WHERE id=?", (asked.get("conversation_id"),)).fetchone()
            if state in never:
                state, result = "cancelled", {"reason": never[state]}
            elif state in ("running", "waiting_user", "returned", "verifying") or state == "interrupted" and not result:
                state, result = "interrupted", {"reason": "process_restarted"}
            if last:
                result["reply"] = last[0]
            if told_id(f"{ident}-{round(updated * 1000)}") in told or asked.get("conversation_id") and not conversation:
                result["told_at"] = updated
            payload = {"engine": engine, "folder": folder, "mode": mode if allowed else None, "once": bool(allowed and allowed[0] != 0),
                       "instruction": first[0] if first else title, "user_request": first[0] if first else title, "shown": "",
                       "changes_files": mode == "workspace_write", "cwd_from": None, "begun": first is not None,
                       "source_run_id": asked.get("run_id"), "character_id": asked.get("character_id"),
                       "added": [{"id": uuid.uuid4().hex, "run_id": word["run_id"], "said": word["text"], "meant": "", "unread": True}
                                 for word in asked.get("added", ())]}
            run_id = "bg-" + uuid.uuid4().hex
            db.execute("INSERT INTO personal_jobs(job_id,title,state,run_id,payload,result,created_at,updated_at,conversation_id,source_turn_id)"
                       " VALUES(?,?,?,?,?,?,?,?,?,?)", (ident, title, state, run_id, json.dumps(payload, ensure_ascii=False),
                                                        json.dumps(result, ensure_ascii=False), created, updated,
                                                        conversation and conversation[0], asked.get("run_id")))
            db.execute("INSERT INTO personal_job_runs VALUES(?,?,0,?,?,?,?,0)", (
                ident, run_id, conversation and conversation[0], asked.get("character_id"), asked.get("run_id"), created))
            db.execute("INSERT INTO personal_job_events(event_id,job_id,seq,state,at,delivered)"
                       " SELECT task_id||'-'||seq,task_id,seq,kind,at,1 FROM task_events WHERE task_id=?", (ident,))
            db.execute("DELETE FROM task_events WHERE task_id=?", (ident,))
            db.execute("DELETE FROM tasks WHERE task_id=?", (ident,))


def merge_text_consents(memory, activity, path):
    """Once per store: what an earlier version kept under page_text needs window_text now, and so does all it made of the
    ten-minute summaries, which did not say when actions were in them. With the switch off nothing is marked: the start
    deletes what needs it."""
    for db, table, column, mark in ((memory.db, "session_summaries", "requires", ""),
                                    (memory.db, "day_summaries", "requires", ""), (memory.db, "episodes", "threads", ""),
                                    (memory.db, "facts", "evidence", "requires:"), (activity, "observation_frames", "requires", "")):
        with db.lock, db:
            db.execute(f"UPDATE {table} SET {column} = replace({column}, ?1, ?2) WHERE instr({column}, ?1)",
                       (f'"{mark}page_text"', f'"{mark}window_text"'))
    try:
        kept = read_consent(path, {"window_text": True})[1]
    except (OSError, ValueError, TypeError):
        return  # the next start marks
    if kept:
        with memory.lock, memory.db as db:
            db.execute("UPDATE screen_summaries SET screen = screen | ?", (FROM_SCREEN,))
            for table, column, at, mark, where in (
                    ("day_summaries", "requires", "$[#]", "window_text", """sources LIKE '%"tl-%'"""),
                    ("day_summaries", "requires", "$[#]", "window_text", "json_valid(sources) AND EXISTS (SELECT 1 FROM day_summaries d, json_each(day_summaries.sources) s"
                     """ WHERE d.id = s.value AND d.requires LIKE '%"window_text"%')"""),
                    ("episodes", "threads", "$[0].requires[#]", "window_text", """(apps != '[]' OR threads LIKE '%"tl-%')"""),
                    ("facts", "evidence", "$[#]", "requires:window_text",
                     """(source = 'observed_context' OR source = 'inferred_hypothesis' AND evidence LIKE '%"windows:%')""")):
                db.execute(f"UPDATE {table} SET {column} = json_insert({column}, ?1, ?2) WHERE json_valid({column}) AND {where} AND NOT instr({column}, ?3)",
                           (at, mark, f'"{mark}"'))
    memory.set_setting("text_consents_merged", "1")


def open_stores(server, store_db, memory, lists):
    """What is kept whichever features are on; a feature that is off only writes nothing."""
    state_dir = server.state_dir
    server.activity_db = open_activity(paths.activity_db(state_dir))
    server.frames = Frames(server.activity_db)
    server.coding = CodingLog(server.activity_db, server.stored_blacklist, lambda: server.clock(), server.session_titles)
    server.trace = TraceStore(server.activity_db, producer_epoch=server.registry.epoch, retention=server.history_retention)
    server.memory, memory.blacklist = memory, lists
    followed = memory, server.word_language, server.presence_feed.poke, server.tell_dailies, server.tell_dailies_step
    server.dailies = {game.name: game for game in (MaaEnd(*followed), MaaCli(*followed, folder=paths.dailies(state_dir)))}
    server.history = History(store_db, character_id=server.character if plugins.on("light_ai") else None)
    server.inbox.finish_deletes(server.history.conversations)
    server.runs = memory.runs = RunStore(paths.runs_db(state_dir), retention=server.history_retention,
                                         accepts_run=server.history.conversations.accepts_run,
                                         forget_files=lambda run_ids, scope_ids=(), **kept: forget_workspace(
                                             state_dir, lambda service: service.forget_runs(
                                                 run_ids, scope_ids=set(scope_ids) - server.history.awaited_scopes(), **kept)))
    server.summaries = Summaries(store_db, lists, server.kept_allowed)
    server.summaries.retention = server.history_retention
    server.proactive_log = ProactiveLog(store_db)
    server.proactive_log.forget_trigger(WATCH)  # a kill came before the end of what they watched
    server.episodes = Episodes(store_db, blacklist=lists)
    server.worklog = WorkLog(store_db, lambda: server.character, blacklist=lists)
    server.worklog.on_gone = lambda: server.feed.publish("observation_brief", {"state": "deleted"})


def start(server, args, store_db, memory, models, mouth_factory, secret_store):
    state_dir, errors, attention = server.state_dir, server.errors, server.attention
    lists = server.stored_blacklist()
    open_stores(server, store_db, memory, lists)
    server.store_copy = StoreCopy(store_db, errors.record)
    timeline = Timeline(paths.timeline_db(state_dir), lists, server.summaries)
    if plugins.on("screen_awareness"):
        server.timeline = timeline
    else:
        server.idle_timeline = timeline
    server.mouth_factory = mouth_factory
    server.models = models
    from live.credential import LiveCredential
    server.live_key = LiveCredential(state_dir, secret_store, models.openai_key)
    server.privacy_config = args.privacy_config
    server.consent.unread_at_start = args.settings_unread
    server.consent.mark = paths.revoked(state_dir)
    server.muted = args.mute
    server.voice_volume = args.voice_volume
    server.ui_language = args.ui_language
    for turn_id, source in server.history.recover():  # before this process begins a turn of its own
        errors.record(RESTARTED, f"{source} turn failed: {RESTARTED}", turn_id=turn_id)
    server.proactive_log.prune()
    server.episodes.reindex()
    remember_goals_and_candidates(memory)
    follow_work_records(memory)
    make_coding_tasks_jobs(store_db)
    if not args.settings_unread and not memory.setting("text_consents_merged"):
        merge_text_consents(memory, server.activity_db, args.privacy_config)
    if server.character is not None:
        server.character_since = memory.character_came(server.character)
    server.allowed_pilots, server.bots = AllowedPilots(paths.pilots(state_dir)), Bots(paths.bots(state_dir), secret_store)
    if plugins.on("light_ai"):  # without it a saved session only stays on the disk
        server.focus = Focus(paths.focus(state_dir), clock=lambda: server.clock(),
                             language=server.word_language)
        server.focus.sync_gate(server.gate)
    server.load_receipts(store_db)
    server.load_quiet()
    server.desk = DeskLog(store_db, retention=server.history_retention)
    if attention is None:  # Screen Awareness, which keeps her days' counts with its own, is off
        server.her_tally = AttentionStore(paths.attention_db(state_dir), lists)
    server.tally.retention = server.history_retention
