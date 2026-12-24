import shutil

from character.desk_log import DeskLog
from character.focus import Focus
from character.proactive_log import ProactiveLog
from character_agent.services.store import RunStore
from daemon.error_record import RESTARTED
from infra import paths, plugins
from infra.store import open_activity
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from observation.summary import Summaries
from observation.timeline import Timeline
from personal.episodes import Episodes
from personal.history import History
from personal.worklog import WorkLog
from sessions.coding_log import CodingLog
from sessions.tasks import TaskLedger
from traces.trace_store import TraceStore


def remember_goals(memory):
    """Goals an earlier version kept apart become agreements in her memory, each once."""
    with memory.lock:
        for goal_id, objective in memory.db.execute(
                "SELECT goal_id, objective FROM personal_goals WHERE state IN ('active','paused')").fetchall():
            if not memory._suppressed(objective) and memory.db.execute(
                    "SELECT 1 FROM facts WHERE state='active' AND text=?", (objective,)).fetchone() is None:
                memory.add(objective, "asserted_by_user", kind="agreement", manual=True)
            memory.db.execute("DELETE FROM personal_goals WHERE goal_id=?", (goal_id,))
            memory.db.commit()


def remember_candidates(memory):
    """The memories an earlier version kept waiting for the user's word count as remembered."""
    with memory.lock, memory.db:
        memory.db.execute("UPDATE facts SET state = 'active' WHERE state = 'candidate'")


def follow_work_records(memory):
    """Drops the copies an earlier version kept of her own tasks, which are in the task ledger, and unties the work records
    it tied to typed_text for a prompt in them. Only a day report made from ten-minute
    summaries, and its week, can hold text of an input field."""
    without = "requires = (SELECT json_group_array(value) FROM json_each(requires) WHERE value != 'typed_text')"
    typed = "requires LIKE '%\"typed_text\"%'"
    with memory.lock:
        memory.db.execute("DELETE FROM task_cards WHERE id LIKE 'task-role-%'")
        for table, where in (("session_summaries", "1"), ("task_cards", "1"),
                             ("day_summaries", "period = 'day' AND sources NOT LIKE '%\"tl-%'"),
                             ("day_summaries", "period = 'week' AND NOT EXISTS (SELECT 1 FROM day_summaries d, json_each("
                              f"day_summaries.sources) s WHERE d.id = s.value AND d.{typed})")):
            memory.db.execute(f"UPDATE {table} SET {without} WHERE {typed} AND {where}")
        memory.db.commit()


def open_stores(server, store_db, memory, lists):
    """What is kept whichever features are on; a feature that is off only writes nothing."""
    lock, state_dir = store_db.lock, server.state_dir
    server.activity_db = open_activity(paths.activity_db(state_dir))
    server.coding = CodingLog(server.activity_db, server.stored_blacklist, lambda: server.clock())
    server.trace = TraceStore(server.activity_db, producer_epoch=server.registry.epoch, retention=server.history_retention)
    server.memory, memory.blacklist = memory, lists
    server.history = History(store_db, lock=lock, character_id=server.character if plugins.on("light_ai") else None)
    server.runs = memory.runs = RunStore(paths.runs_db(state_dir), retention=server.history_retention,
                                         accepts_run=server.history.conversations.accepts_run)
    server.summaries = Summaries(store_db, lists)
    server.summaries.retention = server.history_retention
    server.proactive_log = ProactiveLog(store_db, lock=lock)
    server.episodes = Episodes(store_db, lock=lock, blacklist=lists)
    server.worklog = WorkLog(store_db, lambda: server.character, lock=lock, blacklist=lists)
    server.worklog.on_gone = lambda: server.feed.publish("observation_brief", {"state": "deleted"})
    server.tasks = TaskLedger(store_db, lock=lock)
    server.tasks.open = plugins.on("personal_agent")
    server.tasks.on_change = lambda t: server.feed.publish("task", {"task_id": t["task_id"], "state": t["state"]})


def start(server, args, store_db, memory, models, mouth_factory, secret_store):
    store_lock, state_dir, errors, attention = store_db.lock, server.state_dir, server.errors, server.attention
    shutil.rmtree(state_dir / "trace-archive", ignore_errors=True)  # an earlier version's copies of expired run records
    lists = server.stored_blacklist()
    open_stores(server, store_db, memory, lists)
    if plugins.on("screen_awareness"):
        server.timeline = Timeline(paths.timeline_db(state_dir), lists, server.summaries)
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
    remember_goals(memory)
    remember_candidates(memory)
    follow_work_records(memory)
    if server.character is not None:
        server.character_since = memory.character_came(server.character)
    server.focus = Focus(paths.focus(state_dir), clock=lambda: server.clock(),
                         language=server.word_language)
    server.gate.focus = server.focus.running()
    server.load_receipts(store_db, lock=store_lock)
    server.load_quiet()
    server.desk = DeskLog(store_db, lock=store_lock, retention=server.history_retention)
    if attention is None:  # Screen Awareness, which keeps her days' counts with its own, is off
        server.her_tally = AttentionStore(paths.attention_db(state_dir), Blacklist(paths.blacklist(state_dir), errors))
    server.tally.retention = server.history_retention
    server.spatial.director.parked = lambda on: server.desk.span("edge", on)
