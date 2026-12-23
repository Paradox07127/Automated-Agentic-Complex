"""agentd's side of Companion's desktop sessions."""
import collections
import contextlib
import queue
import threading
import time

from tool_gateway.computer_use import (ComputerControlClient, ComputerUseError, SHOW_TEXT, mcp_result, validate,
                                       wait_user)
from tool_gateway.registry import tool_error

# Ends that revoke without the panel showing 「任务已取消」; every other reason cancels.
RELEASE_REASONS = frozenset({"run_end", "shutdown", "own_idle", "own_turn_end", "conversation_idle",
                             "conversation_switch"})
ACQUIRE_WAIT = 3.0  # seconds a new lease waits for releases still in flight
IDLE_RELEASE = 120.0  # seconds a conversation's lease outlives its last run
OBSERVE_AGAIN = "That snapshot is gone: an act, or a desktop_task run, used it up. Call desktop_observe and use its snapshot_id."
AX_DENIED = "the helper lacks the Accessibility grant"  # the Mac helper's words (HelperCore/AX.swift) the shell passes on


def revoke_session(config, session_id, reason, timeout, lift=False):
    """lift: the shell's Stop refuses the session, which only a release ends."""
    method = "desktop_release" if lift or reason in RELEASE_REASONS else "desktop_cancel"
    try:
        ComputerControlClient(config, session_id, timeout=timeout).call(method, {})
    except ComputerUseError:
        pass  # an offline native server cannot be cancelled


def release_session(config, session_id, reason):
    threading.Thread(target=revoke_session, args=(config, session_id, reason, 2), daemon=True).start()


def status(config, session_id, *, switches_only=False):
    params = {"switches_only": True} if switches_only else {}
    return ComputerControlClient(config, session_id, timeout=3).call("desktop_status", params)


def recent_input(now):
    """wait_user's active() from user_now's snapshot now: whether the keyboard or mouse was used in about the last two
    seconds; None when no beat came lately or observation is paused."""
    if now["presence"] == "unknown" or now["paused"]:
        return None
    return now["input_active"]


def _lease(key):
    return key.conversation_id or key.run_id


def _point_at(guide, client, args, is_current):
    """guide.before_act on a valid act's control, else its window-local x, y; False for an act with no place."""
    if "element_id" in args:
        guide.before_act(args["snapshot_id"], args["element_id"], client=client, is_current=is_current)
    elif "x" in args and "y" in args:
        guide.before_act(args["snapshot_id"], client=client, point=(args["x"], args["y"]), is_current=is_current)
    else:
        return False
    return True


class DesktopLeases:
    """Character runs: one lease per conversation (per run_id without one), opened by its first desktop_* call."""

    def __init__(self, computer_control, egress, report, timer=threading.Timer, user_input=lambda: None):
        self._config, self._egress, self._report = computer_control, egress, report
        self.user_input = user_input
        self._timer = timer
        self._lock = threading.Lock()
        self._held = {}  # lease (conversation id, or run id) -> client
        self._owner = {}  # conversation lease -> run_id that last used it
        self._runs = {}  # run_id -> SessionKey of the runs open now
        self._idle = {}  # conversation lease -> its pending idle-release timer
        self._releasing = set()  # an Event per release still in flight
        self._task_runs = set()  # runs with a timed call: they release even a conversation lease at run_end
        self._stopped = set()  # leases the user stopped in Companion: released at run_end, so the next run is not refused
        self._halted = set()  # run ids stop(), or a release lifting the shell's Stop, took off the desktop, until their run_end
        self._tasks = collections.Counter()  # run_id -> its task()s going on now
        self._seen = {}  # run_id -> the snapshot ids its own turn got back, until its run_end

    def enter(self, key):
        with self._lock:
            self._runs[key.run_id] = key
            if key.conversation_id is None:
                stale = [self._take(lease) for lease in list(self._idle)]
            else:
                timer = self._idle.pop(key.conversation_id, None)
                if timer is not None:
                    timer.cancel()
                stale = [self._take(lease) for lease in list(self._owner) if lease != key.conversation_id]
        for client, done in stale:
            self._revoke(key.run_id, client, "conversation_switch", done)

    def stop(self, reason):
        """The user stopped her turn while its run goes on: each run open now is refused every desktop call with stopped
        until it ends, and the shell cancels the act at hand (one the helper already performs still completes)."""
        self._stop_runs(self._runs, reason)

    @contextlib.contextmanager
    def task(self, run_id):
        """The run's desktop_task, or its own desktop_wait_user or desktop_act, goes on inside; end_tasks ends it."""
        with self._lock:
            self._tasks[run_id] += 1
        try:
            yield
        finally:
            with self._lock:
                self._tasks[run_id] -= 1
                if not self._tasks[run_id]:
                    del self._tasks[run_id]

    def end_tasks(self, reason):
        self._stop_runs(self._tasks, reason)

    def _stop_runs(self, run_ids, reason):
        with self._lock:
            self._halted.update(run_ids)
            leases = {_lease(self._runs[run_id]) for run_id in run_ids if run_id in self._runs}
            clients = [client for lease, client in self._held.items() if lease in leases]
        for client in clients:
            release_session(client.config, client.session_id, reason)

    def call(self, key, name, args, *, timeout=None, guide=None, is_current=lambda: True, seen=None):
        """timeout: None for the model's own call, whose answer is MCP content; a program's call (a desktop_task run,
        live) has one and gets the plain result. seen: the snapshot ids that run has read; the model's own are kept here.
        guide: a character.guide.Guide. An act whose turn ended or was stopped while it waited for her is not sent."""
        own = timeout is None
        deadline = None if own else time.monotonic() + timeout
        config = self._config()
        if config is None:
            return {"error": {"code": "desktop_unavailable"}}
        with self._lock:
            if not own:
                self._task_runs.add(key.run_id)
            key = self._runs.get(key.run_id, key)
            if key.run_id in self._halted:
                return tool_error("stopped")
            client = self._held.get(_lease(key))
            opened = client is None
            if opened:
                client = self._held[_lease(key)] = ComputerControlClient(config, key.native_session,
                    allow_control=True, timeout=195)
            pending = list(self._releasing) if opened else ()
            if key.conversation_id is not None:
                self._owner[key.conversation_id] = key.run_id
            if own:
                seen = self._seen.setdefault(key.run_id, set())
        if opened:
            # A release of the same session still in flight would drop this run's first observation.
            until = time.monotonic() + (ACQUIRE_WAIT if own else min(ACQUIRE_WAIT, timeout))
            for done in pending:
                done.wait(max(0.0, until - time.monotonic()))
            self._report("desktop.lease_opened", {"run_id": key.run_id, "session_id": key.native_session}, key.run_id)

        def live():
            return key.run_id not in self._halted and is_current()
        pointing = ran = False
        direct = own and name in ("desktop_wait_user", "desktop_act")
        with self.task(key.run_id) if direct else contextlib.nullcontext():
            try:
                if name == "desktop_show" or name == "desktop_act" and guide is not None:
                    validate(name, args)
                if name == "desktop_act" and guide is not None:
                    pointing = _point_at(guide, client, args, live)
                if name in ("desktop_show", "desktop_act") and not live():
                    return tool_error("stopped" if is_current() else "run_cancelled")
                if name == "desktop_show":
                    shown = guide.show(args["snapshot_id"], args["element_id"], args["text"][:SHOW_TEXT], client=client)
                    return {"shown": True} if shown else tool_error("stale_snapshot")
                if name == "desktop_wait_user":
                    presses = queue.Queue()
                    unlisten = guide.listen(presses.put)
                    try:
                        result = wait_user(client, args, presses, is_current=live, deadline=deadline,
                                           active=self.user_input)
                    finally:
                        unlisten()
                    if result.get("outcome") == "stopped" and live():  # the shell's stop, not this run's
                        with self._lock:
                            self._stopped.add(_lease(key))
                elif own:
                    result = client.call(name, args, seen=seen)
                else:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return tool_error("bridge_timeout")
                    result = client.call(name, args, timeout=min(client.timeout, remaining), internal=True, seen=seen)
                ran = not result.get("user_acted")
                if own and isinstance(result.get("snapshot_id"), str):
                    seen.add(result["snapshot_id"])
            except ComputerUseError as error:
                return self._refused(key, client, name, error)
            finally:
                if pointing:
                    guide.after_act(ran)
        egress = self._egress()

        def clean(value):
            if isinstance(value, str):
                return egress.observed(value) if egress else value
            if isinstance(value, list):
                return [clean(item) for item in value]
            if isinstance(value, dict):
                return {k: clean(item) for k, item in value.items() if k != "image"}
            return value
        cleaned = clean(result)
        if not own:
            return {**cleaned, "image": result["image"]} if "image" in result else cleaned
        if name != "desktop_wait_user" and ("tree" in result or result.get("image") is not None):
            try:
                content = {"content": mcp_result({**cleaned, "image": result.get("image")})["content"]}
                # an act's effect stays beside the text: the run's ledger reads it (character_agent.runtime)
                return {**content, "effect": cleaned["effect"]} if "effect" in cleaned else content
            except ComputerUseError as error:
                return tool_error(error.code)
        return cleaned

    def _refused(self, key, client, name, error):
        if error.code == "stopped":
            with self._lock:
                # A run already off the desktop hears of a stop late, maybe after the release that lifted it; while its
                # client still holds the lease, the shell's Stop still refuses the session.
                if key.run_id not in self._halted or self._held.get(_lease(key)) is client:
                    self._stopped.add(_lease(key))
            if name == "desktop_act" and key.run_id in self._halted:
                # stop() came while the act was out: the shell stopped waiting for it, not the helper doing it.
                return tool_error("stopped", effect_may_have_completed=True)
        if error.code == "unknown_snapshot":
            return tool_error(error.code, message=OBSERVE_AGAIN)
        if error.code == "ax_permission_required":
            # The shell gives every grant the helper lacks this code and a text that names Accessibility and where to
            # allow it; only the helper's own words in it tell which grant it was.
            return tool_error("permission_denied", **({"message": error.message} if AX_DENIED in error.message else {}))
        if error.code == "invalid_arguments":
            return tool_error(error.code, message=error.message)
        # Why the executor would not act, e.g. the helper's "click it first", or which app or window was not found.
        if name == "desktop_act" or error.code == "target_ambiguous":
            return tool_error(error.code, message=error.message,
                              **({"dispatched": False} if error.dispatched is False else {}))
        return tool_error(error.code)

    def release(self, run_id, reason):
        """False when the run holds no lease. run_end leaves a conversation's lease to its idle timer."""
        with self._lock:
            task_run = run_id in self._task_runs
            self._task_runs.discard(run_id)
            halted = run_id in self._halted
            if reason == "run_end":
                self._halted.discard(run_id)
                self._seen.pop(run_id, None)
            key = self._runs.pop(run_id, None) if reason == "run_end" else self._runs.get(run_id)
            lease = _lease(key) if key else run_id
            if lease not in self._held:
                return False
            if reason == "run_end" and lease in self._owner and not task_run and lease not in self._stopped and not halted:
                if lease not in {_lease(other) for other in self._runs.values()}:
                    self._idle_release(lease, run_id)
                return True
            lift = lease in self._stopped
            if lift and reason != "run_end":  # the release lifts the shell's Stop; the run stays stopped to its end
                self._halted.add(run_id)
            if lift and any(_lease(other) == lease for other in self._runs.values() if other.run_id != run_id):
                return True  # the shell's Stop refuses the lease's other runs too: the last one's end lifts it
            client, done = self._take(lease)
        self._revoke(run_id, client, reason, done, lift)
        return True

    def release_all(self, reason):
        """A cancelled turn leaves the leases no run uses any more to their idle timers."""
        with self._lock:
            self._task_runs.clear()
            held = []
            for lease in [lease for lease in self._held if reason != "turn_cancelled" or lease not in self._idle]:
                run_id, lift = self._owner.get(lease, lease), lease in self._stopped
                if lift:  # as in release()
                    self._halted.add(run_id)
                held.append((run_id, lift, *self._take(lease)))
        for run_id, lift, client, done in held:
            self._revoke(run_id, client, reason, done, lift)

    def _idle_release(self, lease, run_id):
        """Called under _lock."""
        def fire():
            with self._lock:
                if self._idle.get(lease) is not timer:
                    return
                client, done = self._take(lease)
            self._revoke(run_id, client, "conversation_idle", done)
        timer = self._idle[lease] = self._timer(IDLE_RELEASE, fire)
        timer.daemon = True
        timer.start()

    def _take(self, lease):
        """Called under _lock: removes a held lease; returns (client, the Event its release sets). Its release lifts the
        shell's Stop, so each run still open on a stopped lease stays stopped to its end."""
        self._owner.pop(lease, None)
        if lease in self._stopped:
            self._halted.update(run_id for run_id, key in self._runs.items() if _lease(key) == lease)
        self._stopped.discard(lease)
        timer = self._idle.pop(lease, None)
        if timer is not None:
            timer.cancel()
        done = threading.Event()
        self._releasing.add(done)
        return self._held.pop(lease), done

    def _revoke(self, run_id, client, reason, done, lift=False):
        def revoke():
            try:
                revoke_session(client.config, client.session_id, reason, 3, lift)
            finally:
                with self._lock:
                    self._releasing.discard(done)
                done.set()
        threading.Thread(target=revoke, daemon=True).start()
        self._report("desktop.lease_released", {"run_id": run_id, "session_id": client.session_id, "reason": reason},
                     run_id)
