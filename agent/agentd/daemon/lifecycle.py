"""Shutdown, chat clear, POST /reset and server close."""
from contextlib import closing, ExitStack, nullcontext
import json
import math
from pathlib import Path
import shutil
import sqlite3
import threading
import time

from character.proactive_log import ProactiveLog
from daemon.constants import SEEN
from daemon.inbox import forget_set_aside
from infra import paths
from infra.store import USER_VERSION, DataLifecycle, checkpoint, compact, count_rows, path_of
from infra.localtime import wall
from motion.performer import TRIED_DIR
from observation.blacklist import Blacklist
from personal import conversation_deletion
from personal.history import History
from personal.worklog import WorkLog

CLEARED = "0" * 32  # the conversation id a chat clear's pending deletion goes under: no conversation has it
# What the replay keeps of a cleared line's end: that it ended, for a stream still showing it, and none of what it said.
LINE_END = ("seq", "line_id", "run_id", "conversation_id", "final", "generation", "cancelled", "lane")


def line_end(data):
    """A cleared line's end as the replay keeps it."""
    return {**{key: data[key] for key in LINE_END if key in data}, "text_delta": "", "intents": [], "points": []}


def forget_agent_files(state_dir, ledger=True, workspace=True):
    """The character agent's run ledger (ledger) and workspace index (workspace) emptied, each where its file is; the
    deliverables beside the index stay."""
    from character_agent.services.store import RunStore
    from character_agent.services.workspace import WorkspaceService
    path = paths.runs_db(state_dir)
    if ledger and path.is_file():
        with closing(RunStore(path)) as store:
            store.forget()
    directory = paths.character_files(state_dir)
    if workspace and (directory / paths.WORKSPACE_DB).is_file():
        with closing(WorkspaceService(directory)) as service:
            service.forget()


def derived_stores(stack, state_dir, errors=None, attention=None, timeline=None):
    """(attention, timeline): each one given, else opened into stack from its file in state_dir, None without the file."""
    from observation.attention import AttentionStore
    from observation.blacklist import Blacklist
    from observation.timeline import Timeline
    if attention is None and paths.attention_db(state_dir).is_file():
        attention = stack.enter_context(closing(AttentionStore(paths.attention_db(state_dir),
            Blacklist(paths.blacklist(state_dir), errors))))
    if timeline is None and paths.timeline_db(state_dir).is_file():
        timeline = stack.enter_context(closing(Timeline(paths.timeline_db(state_dir),
            Blacklist(paths.blacklist(state_dir), errors))))
    return attention, timeline


def clear_derived(state_dir, deleted, files, errors=None, attention=None, timeline=None):
    """The attention tables and the timeline emptied, each store given, else opened from its file in state_dir (None:
    the given ones only); their deleted rows go into deleted, their files into files (table -> file)."""
    with ExitStack() as dormant:
        if state_dir is not None:
            attention, timeline = derived_stores(dormant, state_dir, errors, attention, timeline)
        if attention is not None:
            cleared = attention.clear_tables()
            deleted.update(cleared)
            files.update(dict.fromkeys(cleared, path_of(attention.db)))
        if timeline is not None:
            deleted["timeline"], files["timeline"] = timeline.clear(), path_of(timeline.db)


def truncate_logs(state_dir, logs):
    """The capture and judge logs in state_dir that are files and not named in logs emptied, their names added to logs."""
    for name in (paths.CAPTURE_LOG, paths.CAPTURE_JUDGE_LOG, paths.PROACTIVE_JUDGE_LOG):
        path = Path(state_dir) / name
        if name not in logs and path.is_file():
            path.write_text("", encoding="utf-8")
            logs.append(name)
    return logs


def usable(path):
    """Whether the SQLite file at path opens and passes PRAGMA quick_check."""
    try:
        with closing(sqlite3.connect(path)) as db:
            return db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    except sqlite3.DatabaseError:
        return False


def reset_local_data(state_dir):
    """POST /reset's deletion in state_dir with no agentd running (`--reset-local-data`). A store file that does not open
    or fails quick_check is deleted with its -wal and -shm instead, and agentd creates it again empty. (status, body):
    200 with /reset's body and removed_corrupt, those files relative to state_dir; 500 with /reset's error body."""
    state_dir = Path(state_dir)
    stores = (paths.agentd_db(state_dir), paths.runs_db(state_dir), paths.character_files(state_dir) / paths.WORKSPACE_DB,
              paths.attention_db(state_dir), paths.timeline_db(state_dir))
    corrupt = [path for path in stores if path.is_file() and not usable(path)]
    # This agentd can neither read nor classify a user store a newer one wrote, so it goes whole, like a corrupt one.
    user_store = paths.agentd_db(state_dir)
    if user_store.is_file() and user_store not in corrupt:
        with closing(sqlite3.connect(user_store)) as db:
            if db.execute("PRAGMA user_version").fetchone()[0] > USER_VERSION:
                corrupt.append(user_store)
    lifecycle = None
    if paths.agentd_db(state_dir).is_file() and paths.agentd_db(state_dir) not in corrupt:
        with closing(sqlite3.connect(paths.agentd_db(state_dir))) as db:
            try:
                lifecycle = DataLifecycle([db])
            except ValueError:
                return 500, {"error": "reset_schema_unclassified"}
    for path in corrupt:
        for suffix in ("", "-wal", "-shm"):
            Path(f"{path}{suffix}").unlink(missing_ok=True)
    deleted, files = {}, {}
    # Empty the run ledger before the shared transaction discards pending conversation deletions.
    forget_agent_files(state_dir)
    if lifecycle is not None:
        deleted.update(lifecycle.counts())
        lifecycle.clear()
    clear_derived(state_dir, deleted, files)
    kept = [path for path in set(files.values()) | (lifecycle.paths if lifecycle is not None else set())
            if not compact(path)]
    logs = truncate_logs(state_dir, [])
    (state_dir / "inbox.json").unlink(missing_ok=True)
    paths.focus(state_dir).unlink(missing_ok=True)
    kept += forget_set_aside(state_dir / "inbox.json") + forget_set_aside(paths.focus(state_dir))
    # captured clips, her motion library, trace rows archived with their text
    for directory in (state_dir / "mocap-cache", state_dir / TRIED_DIR, state_dir / "trace-archive"):
        if directory.exists():
            shutil.rmtree(directory)
    rows = {table: count_rows(path, table) for table, path in files.items()}
    if lifecycle is not None:
        rows.update(lifecycle.counts())
    removed = [path.relative_to(state_dir).as_posix() for path in corrupt]
    if any(rows.values()) or kept:
        return 500, {"error": "reset_incomplete", "rows": rows, "removed_corrupt": removed}
    return 200, {"deleted": deleted, "rows": rows, "logs": logs, "removed_corrupt": removed}


class LifecycleMixin:
    def shutdown_cleanly(self, timeout=5.0):
        """Once: stop taking tasks, retire pending approvals, stop own sessions within timeout, stop serving.
        A later caller returns when the first one has finished."""
        with self._closing_lock:
            first, self.closing = not self.closing, True
        if not first:
            self._shut.wait(timeout + 5.0)
            return
        try:
            deadline = time.monotonic() + timeout
            self._cancel_closing_turns()
            self.live.stop("shutdown")
            self.broker.cancel_all(reason="shutdown")
            if self.sessions is not None:
                self.sessions.close(timeout)
            self._wait_for_closing_turns(deadline)
            # A closing turn still writes through the controller until it ends.
            if self.character_agent is not None:
                self.character_agent.close()
            self.shutdown()
            if self.state is not None:
                self.state.flush()
            if self.session_logs is not None:
                self.session_logs.stop()
                self.session_logs.join(2.0)
            # The spatial poll reads attention: it ends before attention closes.
            self._stopped.set()
            self.spatial.wake()
            if self.spatial_thread is not None:
                self.spatial_thread.join(2.0)
            if self.tally is not None:
                self.tally.close()  # writes the open spans' durations it batches
            # The tick thread expires the timeline and the summary thread writes it: both end before it closes.
            self._ticker.join(2.0)
            if self.summarizer is not None and self.summarizer.thread is not None:
                self.summarizer.thread.join(2.0)
            if self.timeline is not None:
                self.timeline.close()
        finally:
            self._shut.set()

    def _cancel_closing_turns(self):
        # An admitted line registers under this lock before starting its worker.
        with self._switch_lock:
            look_pending = self._look is not None and self.capture is not None \
                and self.capture.result(self._look) == "pending"
            if self._live_lines or self._voiced is not None or look_pending:
                self.cancel_turn("client_cancel")
                for cancel in tuple(self._live_lines):
                    cancel.set()

    def _wait_for_closing_turns(self, deadline):
        while self._live_lines and time.monotonic() < deadline:
            time.sleep(0.01)

    def stored_history(self):
        """The chat history to read or delete: the open one; with chat off, one over the store for this caller alone,
        which creates no conversation; None without either."""
        if self.history is not None or self.memory is None:
            return self.history
        return History(self.memory.db, lock=self.memory.lock, character_id=None)

    def stored_worklog(self):
        """The work memory to delete from: the open one; with the daily brief off, one over the store for this caller
        alone; None without either."""
        if self.worklog is not None or self.memory is None:
            return self.worklog
        return WorkLog(self.memory.db, lambda: self.character, lock=self.memory.lock)

    def stored_blacklist(self):
        """The lists the stored episodes and work memory are read through: observation's; without observation, the
        state directory's file, which still names what the user hides, read and never written; None for a server with
        no state directory."""
        if self.attention is not None:
            return self.attention.blacklist
        if self.state_dir is None:
            return None
        if getattr(self, "_read_blacklist", None) is None:
            self._read_blacklist = Blacklist(paths.blacklist(self.state_dir), self.errors, read_only=True)
        return self._read_blacklist

    def stored_proactive_log(self):
        """The thought log to delete from: the open one; with light AI off, one over the store for this caller alone;
        None without either."""
        if self.proactive_log is not None or self.memory is None:
            return self.proactive_log
        return ProactiveLog(self.memory.db, lock=self.memory.lock)

    def forget_observed_runs(self, since, reason):
        """With no character agent, what its cancel takes when the observation stored from since on goes (0: all of it):
        the words of the runs since that read it or the line context, their tasks' titles, the memory runs' details."""
        from character_agent.services.knowledge import DERIVED
        from character_agent.services.store import RunStore
        with ExitStack() as dormant:
            affected = set()
            if self.state_dir is not None and paths.runs_db(self.state_dir).is_file():
                runs = dormant.enter_context(closing(RunStore(paths.runs_db(self.state_dir))))  # the ledger it left
                with runs.lock:
                    rows = runs.db.execute("SELECT run_id,dependencies,task_id FROM character_runs WHERE ended_at IS NULL"
                                           " OR ended_at>=?", (since,)).fetchall()
                seen = {run_id for run_id, kinds in tuple(self._line_context.values()) if set(kinds) & set(SEEN)}
                affected = {(run_id, task_id) for run_id, raw, task_id in rows
                            if run_id in seen or any(d.get("source") in DERIVED for d in json.loads(raw))}
                # As the agent's cancel: the runs that went on from them by their checkpoints, then the titles, work-memory
                # cards and delivery titles those runs named, and the runs of a job one of them dispatched.
                from types import SimpleNamespace
                from character_agent.integration import CharacterAgentController as Agent
                dormant_agent = SimpleNamespace(store=runs, jobs=None, server=self)
                ids = {run_id for run_id, _ in affected}
                ids |= Agent._checkpoint_continuations(dormant_agent, ids)
                ids |= Agent._blank_titles(dormant_agent, ids, reason, interrupted=True)
                runs.redact_items(ids)
        if self.memory is None:
            return
        db, lock = (self.tasks.db, self.tasks.lock) if self.tasks is not None else (self.memory.db, self.memory.lock)
        with lock:
            db.executemany("UPDATE tasks SET title='' WHERE task_id=?", [(task_id,) for _, task_id in affected if task_id])
            db.commit()
        with self.memory.lock:  # as MemoryJournal.redact
            self.memory.content_epoch += 1
            self.memory.db.execute("UPDATE memory_agent_runs SET detail=NULL,redacted_reason=? WHERE detail IS NOT NULL",
                                   (reason,))
            self.memory.db.commit()

    def clear_history(self):
        """/memory?scope=history|all, in /reset's order: the live turn ends, then nothing a line
        from before stores lands, then the rows, the mouth's window and the trace go. The rows deleted."""
        self.cancel_turn("client_cancel")
        with self._write_lock:
            self.history_generation += 1
            self._line_entries.clear()
            self._cut_lines.clear()
            self._window_ops.clear()
        history = self.stored_history()
        with ExitStack() as dormant:
            runs = getattr(self.character_agent, 'store', None)
            if runs is None and self.state_dir is not None and paths.runs_db(self.state_dir).is_file():
                from character_agent.services.store import RunStore
                runs = dormant.enter_context(closing(RunStore(paths.runs_db(self.state_dir))))  # the ledger chat left
            with (runs.lock if runs is not None else nullcontext()):
                # The run ids History.clear forgot, recorded in its commit as a pending deletion that a start finishes
                # (conversation_deletion.recover) should this process end before the ledger forgets them too.
                pending = conversation_deletion.PENDING + CLEARED
                deleted = history.clear(pending=pending)
                with history.lock:
                    run_ids = set(json.loads(history.db.execute("SELECT value FROM conversation_settings WHERE key=?",
                                                                (pending,)).fetchone()[0])["run_ids"])
                if runs is not None:
                    # Its id makes the ledger flush this before the record goes, as for a conversation's deletion.
                    runs.forget_runs(run_ids, conversation_id=CLEARED if run_ids else None)
                with history.lock, history.db:
                    history.db.execute("DELETE FROM conversation_settings WHERE key=?", (pending,))
        self.stack_view.forget_runs(run_ids, self.feed)
        if self.memory is not None:
            with self.memory.lock:  # the memory runs' copies of what was said, as MemoryJournal.redact
                self.memory.content_epoch += 1
                # The page words context_changed; it has no wording for a cleared history yet.
                self.memory.db.execute("UPDATE memory_agent_runs SET detail=NULL,redacted_reason='context_changed'"
                                       " WHERE detail IS NOT NULL")
                self.memory.db.commit()
        unread_gone = self.inbox.forget_unread()
        # Off the replay a reconnecting client gets: the cleared lines and unread views; a line's end stays, as line_end
        # gives it, for a stream still showing that line.
        def scrub(item):
            data = item["data"]
            if item.get("event") == "inbox" and data.get("unread") is not None:
                return None
            if data.get("line_id") not in run_ids and data.get("run_id") not in run_ids:
                return item
            return {**item, "data": line_end(data)} if item.get("event") == "line" and data["final"] else None
        self.feed.redact(scrub)
        if self.mouth is not None:
            self.mouth.history.clear()
        if self.character_agent is not None:
            for runtime in (self.character_agent.runtime, self.character_agent._embodied):
                if runtime is not None:
                    runtime.invalidate("history_cleared")  # her harness session holds the cleared lines
        if self.trace is not None:
            self.trace.clear()
            checkpoint(self.trace)
        # Every stored trace event went, so their copies on /diag/stream's replay, word heads and all, go too.
        self.diag.redact(lambda item: None if item.get("event") in ("trace", "decision") else item)
        checkpoint(history)
        if not unread_gone:  # a restart would bring them back: the clear is not done
            raise OSError("the inbox file still holds her unread lines")
        return deleted

    def reset(self, timeout=5.0):
        """POST /reset:stop the writers, clear the user's data in every store, then count each cleared table
        on a fresh connection. (status, body); 409 while another reset runs."""
        if not self._reset_lock.acquire(blocking=False):
            return 409, {"error": "resetting"}
        try:
            with self._slot_lock:  # a claim already admitted registers its line before reset clears the index
                self.resetting = True
            with self._switch_lock:  # finish pending deletes before any reset step can discard their records
                domain = self.history or self.memory
                if domain is not None:
                    runs = getattr(self.character_agent, 'store', None)
                    runs_path = paths.runs_db(self.state_dir) if self.state_dir is not None else None
                    conversation_deletion.recover(domain.db, domain.lock, runs_path, runs=runs)
                self.switch = None  # an open switch is aborted
            with self._feedback_lock:
                self._proactive_lines.clear()
                self._feedback_seen.clear()
                if self.proactive is not None:
                    self.proactive.reset_feedback()
            deadline = time.monotonic() + timeout
            self.cancel_turn("client_cancel")
            self._wait_for_closing_turns(deadline)  # a cancelled line still records its row
            # Cards first: a dispatch allowed while sessions stop would start one the reset never stops.
            self.broker.cancel_all(reason="reset")
            if self.sessions is not None:
                self.sessions.stop_all(max(0.0, deadline - time.monotonic()))
            self.broker.forget()
            self.focus.reset()  # before the trace clears: user_now traces the timer's end
            self.gate.focus = False
            self.user_now.set_overrides(focus_timer=False)
            with self._announce_lock:
                self._reported_tasks.clear()
            with self._write_lock:  # a line still running past the deadline stores nothing from here
                self.reset_generation += 1
                self._cut_lines.clear()
                self._window_ops.clear()
            connections = [owner.db for owner in (self.history, self.memory, self.trace, self.state, self.rituals,
                                                 self.proactive_log)
                           if owner is not None]
            connections += [self.sessions.store] if self.sessions is not None and self.sessions.store is not None else []
            connections.append(self.receipts_db)
            if self.capture is not None and self.capture.budget.db is not None:
                connections.append(self.capture.budget.db)
            try:
                lifecycle = DataLifecycle(connections)
            except ValueError:
                return 500, {"error": "reset_schema_unclassified"}
            before = lifecycle.counts()
            deleted, files = {}, {}  # table -> rows deleted, table -> its SQLite file
            if self.history is not None:
                deleted["history_turns"], files["history_turns"] = self.history.clear(), path_of(self.history.db)
            if self.sessions is not None and self.sessions.store is not None:
                deleted["own_sessions"], files["own_sessions"] = self.sessions.clear(), path_of(self.sessions.store)
            if self.trace is not None:
                deleted["trace_events"], files["trace_events"] = self.trace.clear(), path_of(self.trace.db)
            if self.memory is not None:
                deleted["facts"], files["facts"] = self.memory.clear("all"), path_of(self.memory.db)
            if self.state is not None:
                files["character_state"] = path_of(self.state.db)
                deleted["character_state"] = self.clear_state(everyone=True)
            if self.rituals is not None:
                self.rituals.clear()
            if self.episodes is not None:  # its generation drops an episode still being written
                self.episodes.clear()
            self._ritual_kinds = []
            if self.worklog is not None:  # its generation drops a summary or card still being made
                self.worklog.clear()
            if self.desk is not None:
                self.desk.reset(lifecycle.clear)
            else:
                lifecycle.clear()
            if self.character_agent is not None:
                deleted.update(self.character_agent.data_counts())
            controller = self.character_agent
            if controller is not None:
                controller.forget()
            if self.state_dir is not None:
                forget_agent_files(self.state_dir, ledger=controller is None,
                                   workspace=controller is None or controller.workspace is None)
            deleted.update(before)
            clear_derived(self.state_dir, deleted, files, self.errors, self.tally, self.timeline)
            self.forget_user_state()
            kept = [path for path in set(files.values()) | lifecycle.paths if not compact(path)]
            owners = (self.capture, self.capture and self.capture.judge, self.proactive and self.proactive.judge)
            logs = [Path(owner.log_path).name for owner in owners if owner is not None and owner.truncate_log()]
            if self.state_dir is not None:
                truncate_logs(self.state_dir, logs)
            if self.capture is not None:
                self.capture.clear()
            if self.mocap is not None:
                self.mocap.store.clear()
            elif self.state_dir is not None:  # the clips of the last run with the plug-in on
                shutil.rmtree(Path(self.state_dir) / "mocap-cache", ignore_errors=True)
            if self.motion is not None:
                self.motion.clear_library()
            if self.mouth is not None:
                self.mouth.history.clear()
            self._line_entries.clear()
            self._heard.clear()
            self._turn_facts = self._assembled = self._refused = self.correction = None
            with self._receipts_lock:
                self._receipts.clear()
            with self._announce_lock:
                self._announce_slots.clear()
                self._ended.clear()
            with self._decision_lock:
                self._decision_traces.clear()
            if self.thoughts is not None:  # before the feed resets, so a thought it publishes is cleared too
                self.thoughts.reset()
            if self.signals is not None:
                self.signals.reset()
            if self.proactive is not None:
                self.proactive.reset()
            self.gate.reset()
            # Nothing is placed until the reset is numbered: an announcement a follower placed in between would put its
            # headline after the reset in the replay.
            self.stack_view.clear(math.inf)
            try:
                self.inbox.clear(math.inf)
            finally:  # an inbox file that stays still leaves the replay emptied and no infinite cutoff behind
                for buffer in (self.feed, self.diag, self.speech and self.speech.lines):
                    if buffer is not None:
                        buffer.reset()
                seq = self.feed.publish("reset", {"at": wall(time.time())})["seq"]
                self.stack_view.clear(seq)
                kept += self.inbox.clear(seq) + forget_set_aside(self.focus.path)
            rows = {table: count_rows(path, table) for table, path in files.items()}
            rows.update(lifecycle.counts())
            if self.mocap is not None and self.mocap.store.left:  # clip files another process held through every try
                rows["mocap_clips"] = self.mocap.store.left
            if self.character_agent is not None:
                rows.update(self.character_agent.data_counts())
            if any(rows.values()) or kept:
                return 500, {"error": "reset_incomplete", "rows": rows}
            return 200, {"deleted": deleted, "rows": rows, "logs": logs}
        finally:
            self.resetting = False
            self._reset_lock.release()

    def server_close(self):
        with self._closing_lock:
            self.closing = True
        self._stopped.set()
        self.spatial.wake()
        ticker = getattr(self, '_ticker', None)
        if ticker is threading.current_thread():
            # A ticker-originated shutdown cannot join itself or release the
            # objects still in its stack. Let another thread wait for its exit.
            threading.Thread(target=self.server_close, name='agentd-close', daemon=True).start()
            return
        deadline = time.monotonic() + 2.0
        try:
            if ticker is not None:
                ticker.join(timeout=2.0)
                if ticker.is_alive():
                    raise RuntimeError('ticker_not_stopped')
            self._cancel_closing_turns()
            self._wait_for_closing_turns(deadline)
            if self.character_agent is not None:
                self.character_agent.close()
        finally:
            super().server_close()
