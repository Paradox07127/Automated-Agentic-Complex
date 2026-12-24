from contextlib import closing, ExitStack
import json
import logging
from pathlib import Path
import shutil
import sqlite3
import threading
import time

from daemon.constants import SEEN
from daemon.inbox import forget_set_aside
from infra import paths
from infra.store import USER_VERSION, DataLifecycle, checkpoint, compact, count_rows, path_of
from motion.installed import RUN_DIR
from motion.performer import TRIED_DIR
from observation.blacklist import Blacklist

LOG = logging.getLogger(__name__)
# what the replay keeps of a cleared line's end, for a stream still showing it: none of what it said
LINE_END = ("seq", "line_id", "run_id", "conversation_id", "final", "generation", "cancelled", "lane")


def line_end(data):
    return {**{key: data[key] for key in LINE_END if key in data}, "text_delta": "", "intents": []}


def forget_workspace(state_dir):
    from character_agent.services.workspace import WorkspaceService
    directory = paths.character_files(state_dir)
    if (directory / paths.WORKSPACE_DB).is_file():
        with closing(WorkspaceService(directory)) as service:
            service.forget()


def derived_stores(stack, state_dir, errors=None, attention=None, timeline=None):
    """(attention, timeline): each one given, else opened into stack from its file, None without the file."""
    from observation.attention import AttentionStore
    from observation.timeline import Timeline
    if attention is None and paths.attention_db(state_dir).is_file():
        attention = stack.enter_context(closing(AttentionStore(paths.attention_db(state_dir),
            Blacklist(paths.blacklist(state_dir), errors))))
    if timeline is None and paths.timeline_db(state_dir).is_file():
        timeline = stack.enter_context(closing(Timeline(paths.timeline_db(state_dir),
            Blacklist(paths.blacklist(state_dir), errors))))
    return attention, timeline


def clear_derived(state_dir, deleted, files):
    """Deleted rows go into deleted, their files into files (table -> file)."""
    with ExitStack() as dormant:
        attention, timeline = derived_stores(dormant, state_dir)
        if attention is not None:
            cleared = attention.clear_tables()
            deleted.update(cleared)
            files.update(dict.fromkeys(cleared, path_of(attention.db)))
        if timeline is not None:
            deleted["timeline"], files["timeline"] = timeline.clear(), path_of(timeline.db)


def usable(path):
    try:
        with closing(sqlite3.connect(path)) as db:
            return db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    except sqlite3.DatabaseError:
        return False


def reset_local_data(state_dir):
    """Call with no agentd running."""
    from character.binding import FILE as BINDINGS, forget_user_titles
    from character_agent.services.settings import change_stored, stored
    from character_agent.services.store import RunStore
    from daemon.split_store import drop_moved
    state_dir = Path(state_dir)
    user_store, activity, runs = paths.agentd_db(state_dir), paths.activity_db(state_dir), paths.runs_db(state_dir)
    stores = (user_store, activity, runs, paths.character_files(state_dir) / paths.WORKSPACE_DB,
              paths.attention_db(state_dir), paths.timeline_db(state_dir))
    corrupt = [path for path in stores if path.is_file() and not usable(path)]
    if user_store.is_file() and user_store not in corrupt:
        with closing(sqlite3.connect(user_store)) as db:
            if db.execute("PRAGMA user_version").fetchone()[0] > USER_VERSION:
                corrupt.append(user_store)
            else:
                drop_moved(db)  # still there when no start has finished moving them out
    with ExitStack() as opened:
        try:
            lifecycle = DataLifecycle([opened.enter_context(closing(sqlite3.connect(path)))
                                       for path in (user_store, activity) if path.is_file() and path not in corrupt])
        except ValueError:
            return 500, {"error": "reset_schema_unclassified"}
    for path in corrupt:
        for suffix in ("", "-wal", "-shm"):
            Path(f"{path}{suffix}").unlink(missing_ok=True)
    deleted, files = {}, {}
    # empty the run ledger before the shared transaction discards pending conversation deletions
    if runs.is_file():
        with closing(RunStore(runs)) as store:
            store.forget()
    forget_workspace(state_dir)
    deleted.update(lifecycle.counts())
    lifecycle.clear()
    clear_derived(state_dir, deleted, files)
    kept = [path for path in set(files.values()) | lifecycle.paths if not compact(path)]
    for name in ("inbox.json", *paths.OLD_LOGS):
        (state_dir / name).unlink(missing_ok=True)
    for path in (paths.focus(state_dir), paths.before_update(state_dir)):
        path.unlink(missing_ok=True)
    kept += forget_set_aside(state_dir / "inbox.json") + forget_set_aside(paths.focus(state_dir))
    for directory in (state_dir / TRIED_DIR, state_dir / RUN_DIR, paths.rig_cache(state_dir), state_dir / "trace-archive"):
        if directory.exists():
            shutil.rmtree(directory)
    # Last: one that cannot be saved stops no deletion.
    forget_user_titles(state_dir)
    kept += forget_set_aside(state_dir / BINDINGS)
    if stored(state_dir).get("scope_id"):  # its folder went with the workspace
        change_stored(state_dir, {"scope_id": None})
    rows = {table: count_rows(path, table) for table, path in files.items()}
    rows.update(lifecycle.counts())
    removed = [path.relative_to(state_dir).as_posix() for path in corrupt]
    if any(rows.values()) or kept:
        return 500, {"error": "reset_incomplete", "rows": rows, "removed_corrupt": removed}
    return 200, {"deleted": deleted, "rows": rows, "removed_corrupt": removed}


class LifecycleMixin:
    def shutdown_cleanly(self, timeout=5.0):
        """Stops every part once, in this order; one that fails or is late is logged, and the next one follows."""
        with self._closing_lock:
            first, self.closing = not self.closing, True
        if not first:
            self._shut.wait(timeout + 10.0)
            return
        deadline = time.monotonic() + timeout
        for name, stop in (
                ("turns", self._cancel_closing_turns),
                ("live session", lambda: self.live.stop("shutdown")),
                ("approvals", lambda: self.broker.cancel_all(reason="shutdown")),
                ("sessions", lambda: self.sessions and self.sessions.close(timeout)),
                ("closing turns", lambda: self._wait_for_closing_turns(deadline)),
                # a closing turn still writes through the controller until it ends
                ("character agent", lambda: self.character_agent and self.character_agent.close()),
                ("requests", lambda: self._served and self.shutdown()),
                ("session logs", lambda: self.session_logs and (self.session_logs.stop(), self.session_logs.join(2.0))),
                # the spatial poll and the tick thread read attention: both end before attention closes
                ("waits", lambda: (self._stopped.set(), self.spatial.wake())),
                ("spatial poll", lambda: self.spatial_thread and self.spatial_thread.join(2.0)),
                ("tick thread", lambda: self._ticker and self._ticker.join(2.0)),
                ("attention", lambda: self.tally and self.tally.close()),
                # the tick thread expires the timeline and the summary thread writes it: both end before it closes
                ("summaries", lambda: self.summarizer and self.summarizer.thread and self.summarizer.thread.join(2.0)),
                ("timeline", lambda: self.timeline and self.timeline.close()),
                ("run records", lambda: self.activity_db and self.activity_db.truncate_wal()),
                ("voice", lambda: self.voice.close()),
                ("motion generation", lambda: self.motion and self.motion.installed and self.motion.installed.close()),
                ("motion capture", lambda: self.mocap and self.mocap.close()),
                ("error log", lambda: self.errors.flush(everything=True)),
                # last: its lock can be held for a token refresh over the network, longer than the shell waits
                ("sign-in", lambda: self.models and self.models.auth.cancel())):
            began = time.monotonic()
            try:
                stop()
            except Exception:
                LOG.exception("shutdown: %s failed", name)
            if (took := time.monotonic() - began) >= 2.0:
                LOG.warning("shutdown: %s took %.1f s", name, took)
        self._shut.set()

    def _cancel_closing_turns(self):
        # an admitted line registers under this lock before starting its worker
        with self._switch_lock:
            look_pending = self._look is not None and self.capture is not None \
                and self.capture.result(self._look) == "pending"
            if self._live_lines or self._voiced is not None or look_pending:
                self.cancel_turn("client_cancel")
                for line in tuple(self._live_lines):
                    line.set()

    def _wait_for_closing_turns(self, deadline):
        while self._live_lines and time.monotonic() < deadline:
            time.sleep(0.01)

    def stored_blacklist(self):
        """None without a state directory."""
        if self.attention is not None:
            return self.attention.blacklist
        if self.state_dir is None:
            return None
        if getattr(self, "_read_blacklist", None) is None:
            self._read_blacklist = Blacklist(paths.blacklist(self.state_dir), self.errors)
        return self._read_blacklist

    def forget_observed_runs(self, since, reason):
        """While no character agent runs."""
        from character_agent.services.knowledge import DERIVED
        from character_agent.services.taken_back import blank_titles
        with self.runs.lock:
            rows = self.runs.db.execute("SELECT run_id,dependencies FROM character_runs WHERE ended_at IS NULL OR ended_at>=?",
                                        (since,)).fetchall()
        seen = self.runs_that_read(SEEN)
        affected = {run_id for run_id, raw in rows
                    if run_id in seen or any(d.get("source") in DERIVED for d in json.loads(raw))}
        affected |= self.runs.continuations(affected)
        affected |= blank_titles(self, affected, reason, interrupted=True)
        self.runs.redact_items(affected)
        self.memory.forget_prompts(reason)

    def clear_history(self):
        from character_agent.services.taken_back import stop_readers
        self.cancel_turn("client_cancel")
        with self._write_lock:
            self.history_generation += 1
            self._cut_lines.clear()
        run_ids, found = self.history.clear(self.runs)
        stop_readers(self, found, "context_changed", self.character_agent and self.character_agent.jobs)
        self.stack_view.forget_runs(run_ids)
        self.stack_view.refresh()
        self.memory.forget_prompts("context_changed")
        unread_gone = self.inbox.forget_unread()
        def scrub(item):
            data = item["data"]
            if item.get("event") == "inbox" and data.get("unread") is not None:
                return None
            if data.get("line_id") not in run_ids and data.get("run_id") not in run_ids:
                return item
            return {**item, "data": line_end(data)} if item.get("event") == "line" and data["final"] else None
        self.feed.redact(scrub)
        if self.character_agent is not None:
            for runtime in (self.character_agent.runtime, self.character_agent._embodied):
                if runtime is not None:
                    runtime.invalidate("history_cleared")
        if self.trace is not None:
            self.trace.clear()
            checkpoint(self.trace)
        # the copies on /diag/stream's replay go too
        self.diag.redact(lambda item: None if item.get("event") in ("trace", "decision") else item)
        checkpoint(self.history)
        if not unread_gone:  # a restart would bring them back: the clear is not done
            raise OSError("the inbox file still holds her unread lines")

    def serve_forever(self, poll_interval=0.5):
        self._served = True  # shutdown() waits for ever on a server that never served
        super().serve_forever(poll_interval)

    def server_close(self):
        if self._ticker is threading.current_thread():
            # the ticker cannot join itself: another thread waits for its exit
            threading.Thread(target=self.server_close, name='agentd-close', daemon=True).start()
            return
        try:
            self.shutdown_cleanly(2.0)
        finally:
            super().server_close()
