from contextlib import closing
import logging
from pathlib import Path
import shutil
import sqlite3
import threading
import time

from infra import paths
from infra.platform import lock_file
from infra.set_aside import forget_set_aside
from infra.store import SUFFIXES, USER_VERSION, DataLifecycle, checkpoint, compact, drop_copies, sound
from motion.performer import TRIED_DIR
from observation.blacklist import Blacklist
from voice.speech import redact_speech

LOG = logging.getLogger(__name__)
# what the replay keeps of a cleared line's end, for a stream still showing it: none of what it said
LINE_END = ("seq", "line_id", "run_id", "conversation_id", "final", "generation", "cancelled", "lane")


def line_end(data):
    return {**{key: data[key] for key in LINE_END if key in data}, "text_delta": "", "intents": []}


def forget_workspace(state_dir, forget=lambda service: service.forget()):
    from character_agent.services.workspace import WorkspaceService
    directory = paths.character_files(state_dir)
    if (directory / paths.WORKSPACE_DB).is_file():
        with closing(WorkspaceService(directory, pasted=paths.pasted(state_dir))) as service:
            forget(service)


def hold_state_dir(state_dir, wait=0):
    """The open lock file for a launch or a reset. A reset never waits behind another writer."""
    file = open(state_dir / "agentd.lock", "a", encoding="utf-8")
    deadline = time.monotonic() + wait
    while True:
        try:
            lock_file(file, blocking=False)
            return file
        except BlockingIOError:
            if time.monotonic() >= deadline:
                file.close()
                return None
            time.sleep(.1)


def reset_local_data(state_dir):
    state_dir = Path(state_dir)
    try:
        lock = hold_state_dir(state_dir)
    except FileNotFoundError:
        if state_dir.exists():
            raise
        return 200, {"deleted": {}, "rows": {}, "removed_corrupt": []}
    if lock is None:
        return 409, {"error": "state_in_use"}
    with lock:
        return _reset(state_dir)


def _reset(state_dir):
    from character.binding import FILE as BINDINGS, forget_user_titles
    from character_agent.services.settings import change_stored, stored
    from character_agent.services.store import RunStore
    from daemon.split_store import drop_moved
    user_store, runs, workspace = paths.agentd_db(state_dir), paths.runs_db(state_dir), paths.character_files(state_dir) / paths.WORKSPACE_DB
    rebuilt = (paths.activity_db(state_dir), paths.attention_db(state_dir), paths.timeline_db(state_dir))
    corrupt = [path for path in (user_store, runs, workspace) if path.is_file() and not sound(path)]
    lifecycle = DataLifecycle([])
    if user_store.is_file() and user_store not in corrupt:
        with closing(sqlite3.connect(user_store)) as db:
            if db.execute("PRAGMA user_version").fetchone()[0] > USER_VERSION:
                corrupt.append(user_store)
            else:
                drop_moved(db)  # still there when no start has finished moving them out
                try:
                    lifecycle = DataLifecycle([db])
                except ValueError:
                    return 500, {"error": "reset_schema_unclassified"}
    copies_left = drop_copies(user_store)  # before the rows, so that an end in between leaves none
    for path in (*corrupt, *rebuilt):
        for suffix in SUFFIXES:
            Path(f"{path}{suffix}").unlink(missing_ok=True)
    # empty the run ledger before the shared transaction discards pending conversation deletions
    if runs.is_file():
        with closing(RunStore(runs)) as store:
            store.forget()
    forget_workspace(state_dir)
    deleted = lifecycle.counts()
    lifecycle.clear()
    kept = copies_left + [path for path in lifecycle.paths if not compact(path)]
    for name in ("inbox.json", *paths.OLD_LOGS):
        (state_dir / name).unlink(missing_ok=True)
    for path in (paths.focus(state_dir), paths.before_update(state_dir)):
        path.unlink(missing_ok=True)
    for path in (state_dir / "inbox.json", paths.focus(state_dir),
                 *(Path(f"{store}{suffix}") for store in (runs, workspace) for suffix in SUFFIXES)):
        kept += forget_set_aside(path)
    # An interrupted video upload can remain here until the next use of motion capture, which may never come.
    names = (TRIED_DIR, paths.MOTION_RUN, paths.MOCAP_RUN, *paths.OLD_MOTION_CACHES, "trace-archive")
    for directory in (paths.rig_cache(state_dir), paths.runner(state_dir), *(state_dir / name for name in names)):
        try:
            if directory.exists():
                shutil.rmtree(directory)
        except OSError:
            kept.append(directory)
    # Last: one that cannot be saved stops no deletion.
    if not forget_user_titles(state_dir):
        kept.append(state_dir / BINDINGS)
    kept += forget_set_aside(state_dir / BINDINGS)
    if stored(state_dir).get("scope_id"):  # its folder went with the workspace
        change_stored(state_dir, {"scope_id": None})
    rows = lifecycle.counts()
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
                # before the cards and sessions it waits for go, whose end would be told as its own
                ("background work", lambda: self.character_agent and self.character_agent.jobs and self.character_agent.jobs.pause("shutdown")),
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
                ("store copy", lambda: self.store_copy and self.store_copy.close(2.0)),
                ("attention", lambda: self.tally and self.tally.close()),
                # the tick thread expires the timeline and the summary thread writes it: both end before it closes
                ("summaries", lambda: self.summarizer and self.summarizer.thread and self.summarizer.thread.join(2.0)),
                ("timeline", lambda: "timeline" in self.seen_stores and self.seen_stores["timeline"].close()),
                ("run records", lambda: self.activity_db and self.activity_db.truncate_wal()),
                ("voice", lambda: self.voice.close()),
                ("motion generation", lambda: self.motion and self.motion.installed and self.motion.installed.close()),
                ("dailies", lambda: [game.close() for game in self.dailies.values()]),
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

    def _forget_speech(self, turn_ids=None):
        """A voice switch leaves earlier relays on the lines that used them, all sharing one replay."""
        relays = {self.speech}
        for turn_id, line in tuple(self._voiced_lines.items()):
            if turn_ids is None or turn_id in turn_ids:
                relays.update(part.relay for part in line.parts)
                self._voiced_lines.pop(turn_id, None)
        relays.discard(None)
        for relay in relays:
            relay.forget(turn_ids)
        if not relays:
            redact_speech(self.speech_lines, turn_ids)

    def clear_history(self):
        from character_agent.services.taken_back import stop_readers
        from character_agent.services.work_list import many_changed

        def scrub(item):
            event, data = item.get("event"), item["data"]
            if event == "inbox" and data.get("unread") is not None:
                return None
            # Even a line that was never saved may still be on a page or in the replay.
            if event == "line":
                return {**item, "data": line_end(data)} if data.get("final") else None
            if event == "turn_accepted" or data.get("line_id") in run_ids or data.get("run_id") in run_ids:
                return None
            return item

        # Admit no line between cancelling the old one and retiring its session: invalidation would cut the new one.
        with self._switch_lock:
            self.cancel_turn("client_cancel")
            with self._write_lock:
                run_ids, found = self.history.clear(self.runs)
                self.history_generation += 1
                self._forget_speech()
                for line in tuple(self._live_lines):
                    line.running = None
                unread_gone = self.inbox.forget_unread()
                self.feed.redact(scrub)
                self.feed.publish("conversation", {"action": "cleared", "conversation_id": None})
            for runtime in (self.character_agent.runtime, self.character_agent._embodied):
                if runtime is not None:
                    runtime.invalidate("history_cleared")
            self.forget_said()  # her own lines are worded with the chat
            self.mood.reset()
            self.together.reset()
            self.memory.forget_prompts("context_changed")
            if self.trace is not None:
                self.trace.clear()
                checkpoint(self.trace)
            # the copies on /diag/stream's replay go too
            self.diag.redact(lambda item: None if item.get("event") in ("trace", "decision") else item)
        self.runs.redact_items((), screen=True)  # of a job that goes on, too
        jobs = self.character_agent.jobs
        stop_readers(self, found, "context_changed", jobs)
        if jobs:
            self.character_agent.job_runner.drop_cards()
        many_changed(self)
        self.stack_view.forget_runs(run_ids)
        self.stack_view.refresh()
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
