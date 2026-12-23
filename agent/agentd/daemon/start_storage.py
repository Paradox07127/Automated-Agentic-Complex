from contextlib import ExitStack

from character.desk_log import DeskLog
from character.focus import Focus
from character.proactive_log import ProactiveLog
from daemon.error_record import RESTARTED
from daemon.lifecycle import derived_stores
from infra import paths, plugins
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from observation.timeline import Timeline
from personal.episodes import Episodes
from personal.history import History
from personal.worklog import WorkLog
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


def follow_work_records(memory):
    """Drops the copies an earlier version kept of her own tasks, which are in the task ledger, and unties the work records
    it tied to typed_text for a prompt in them. Only a day report made from ten-minute
    summaries, and its week, can hold text of an input field."""
    without = "requires = (SELECT json_group_array(value) FROM json_each(requires) WHERE value != 'typed_text')"
    typed = "requires LIKE '%\"typed_text\"%'"
    with memory.lock:
        memory.db.execute("DELETE FROM task_cards WHERE id LIKE 'task-role-%'")
        for table, where in (("session_summaries", "1"), ("task_cards", "1"),
                             ("observation_frames", "json_extract(metadata, '$.kind') = 'live_hook'"),
                             ("day_summaries", "period = 'day' AND sources NOT LIKE '%\"tl-%'"),
                             ("day_summaries", "period = 'week' AND NOT EXISTS (SELECT 1 FROM day_summaries d, json_each("
                              f"day_summaries.sources) s WHERE d.id = s.value AND d.{typed})")):
            memory.db.execute(f"UPDATE {table} SET {without} WHERE {typed} AND {where}")
        memory.db.commit()


def start(server, args, store_db, memory, models, mouth_factory, secret_store):
    store_lock, state_dir, errors, attention = store_db.lock, server.state_dir, server.errors, server.attention
    light, awareness = plugins.on("light_ai"), plugins.on("screen_awareness")
    if awareness:
        server.timeline = Timeline(paths.timeline_db(state_dir), attention.blacklist)
    server.mouth_factory = mouth_factory
    server.models = models
    if plugins.on("screen_live"):
        from live.credential import LiveCredential
        server.live_key = LiveCredential(state_dir, secret_store)
        server.live.blacklist = attention.blacklist if attention is not None else Blacklist(paths.blacklist(state_dir), errors)
    server.privacy_config = args.privacy_config
    server.consent.unread_at_start = args.settings_unread
    server.consent.mark = paths.revoked(state_dir)
    server.muted = args.mute
    server.voice_volume = args.voice_volume
    server.ui_language = args.ui_language
    if mouth_factory is not None or plugins.on("personal_agent"):
        history = History(store_db, lock=store_lock, character_id=server.character)
        for turn_id, source in history.recover():  # before this process begins a turn of its own
            errors.record(RESTARTED, f"{source} turn failed: {RESTARTED}", turn_id=turn_id)
        server.history = history
    if light:
        server.proactive_log = ProactiveLog(store_db, lock=store_lock)
        server.proactive_log.prune()
    lists = server.stored_blacklist()
    memory.blacklist = lists
    if light or plugins.on("daily_brief"):
        server.episodes = Episodes(store_db, lock=store_lock, blacklist=lists)
        server.episodes.reindex()
    worklog = WorkLog(store_db, lambda: server.character, lock=store_lock, blacklist=lists)
    if store_db.execute("SELECT 1 FROM observation_briefs UNION ALL SELECT 1 FROM observation_brief_failures").fetchone():
        # Whatever the switches: ObservationService, made after this, and a privacy sync take what the reports name.
        with ExitStack() as dormant:
            _, timeline = derived_stores(dormant, state_dir, errors, attention, server.timeline)
            worklog.carry_reports(timeline, server.episodes or Episodes(store_db, lock=store_lock, blacklist=lists))
    if plugins.on("daily_brief"):
        server.worklog = worklog
        server.worklog.on_gone = lambda: server.feed.publish("observation_brief", {"state": "deleted"})
    if plugins.on("personal_agent"):
        server.tasks = TaskLedger(store_db, lock=store_lock)
        server.tasks.on_change = lambda t: server.feed.publish("task", {"task_id": t["task_id"], "state": t["state"]})
    server.memory = memory
    remember_goals(memory)
    follow_work_records(memory)
    if server.character is not None:
        server.character_since = memory.character_came(server.character)
    server.focus = Focus(paths.focus(state_dir), clock=lambda: server.clock(),
                         language=lambda: server.character_agent.semantic.reply() if server.character_agent else None)
    server.gate.focus = server.focus.running()
    server.load_receipts(store_db, lock=store_lock)
    server.trace = TraceStore(store_db, lock=store_lock, producer_epoch=server.registry.epoch, retention=server.history_retention)
    server.load_quiet()  # after trace: the daily brief reads the start of a do not disturb there
    server.desk = DeskLog(store_db, lock=store_lock, retention=server.history_retention)
    if attention is None and plugins.on("daily_brief"):
        server.her_tally = AttentionStore(paths.attention_db(state_dir), Blacklist(paths.blacklist(state_dir), errors))
    if server.tally is not None:
        server.tally.retention = server.history_retention
    if server.timeline is not None:
        server.timeline.retention = server.history_retention
    server.spatial.director.parked = lambda on: server.desk.span("edge", on)
