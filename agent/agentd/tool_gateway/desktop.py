import contextlib
from dataclasses import dataclass, field
import queue
import threading
import time

from tool_gateway.computer_use import (CALL_SECONDS, ComputerControlClient, ComputerUseError, SHOW_TEXT, mcp_result, validate,
                                       wait_user)
from tool_gateway.registry import tool_error

RELEASE_REASONS = frozenset({"run_end", "shutdown", "own_idle", "own_turn_end"})
OBSERVE_AGAIN = "That snapshot is gone: an act, or a desktop_task run, used it up. Call desktop_observe and use its snapshot_id."
AX_DENIED = "the helper lacks the Accessibility grant"  # the Mac helper's words (HelperCore/AX.swift) the shell passes on


def revoke_session(config, session_id, reason, timeout):
    method = "desktop_release" if reason in RELEASE_REASONS else "desktop_cancel"
    try:
        ComputerControlClient(config, session_id, timeout=timeout).call(method, {})
    except ComputerUseError:
        pass


def release_session(config, session_id, reason):
    threading.Thread(target=revoke_session, args=(config, session_id, reason, 2), daemon=True).start()


def status(config, session_id, *, switches_only=False):
    params = {"switches_only": True} if switches_only else {}
    return ComputerControlClient(config, session_id, timeout=3).call("desktop_status", params)


def recent_input(now):
    """None when no beat came lately."""
    return None if now["presence"] == "unknown" else now["input_active"]


def _point_at(guide, client, args):
    if "element_id" in args:
        guide.before_act(args["snapshot_id"], args["element_id"], client=client)
    elif "x" in args and "y" in args:
        guide.before_act(args["snapshot_id"], client=client, point=(args["x"], args["y"]))
    else:
        return False
    return True


@dataclass
class _Run:
    # Unix milliseconds: a Stop pressed since holds the run also when it first touches the desktop after it.
    started_at: float
    client: ComputerControlClient | None = None
    halted: bool = False
    tasks: int = 0  # its desktop_task runs, own acts and waits for the user going on
    seen: set = field(default_factory=set)  # the snapshot ids its model has read


class DesktopLeases:
    """The runs that may use the desktop, each a session of its own at the shell. A run that is not open, or was halted, does
    nothing more; the shell itself holds the runs the user stopped."""

    def __init__(self, computer_control, egress, report, user_input=lambda: None):
        self._config, self._egress, self._report = computer_control, egress, report
        self.user_input = user_input
        self._lock = threading.Lock()
        self._runs = {}

    def enter(self, run_id, started_at=None):
        with self._lock:
            self._runs.setdefault(run_id, _Run(started_at or time.time() * 1000))

    def stop(self, reason):
        self._stop_runs(lambda run: True, reason)

    @contextlib.contextmanager
    def task(self, run_id):
        with self._lock:
            run = self._runs.get(run_id)
            if run is not None:
                run.tasks += 1
        try:
            yield
        finally:
            if run is not None:
                with self._lock:
                    run.tasks -= 1

    def end_tasks(self, reason):
        self._stop_runs(lambda run: run.tasks, reason)

    def _stop_runs(self, which, reason):
        with self._lock:
            stopped = [(run_id, run) for run_id, run in self._runs.items() if which(run)]
            for _, run in stopped:
                run.halted = True
        for run_id, run in stopped:
            self._revoke(run_id, run.client, reason)

    def call(self, run_id, name, args, *, timeout=None, guide=None, is_current=lambda: True, seen=None):
        """timeout: None for the model's own call, whose answer is MCP content; a program's call (a desktop_task run,
        live) has one and gets the plain result. seen: the snapshot ids that run has read; the model's own are kept here.
        guide: a character.guide.Guide. An act whose turn ended or was stopped while it waited for her is not sent."""
        own = timeout is None
        deadline = None if own else time.monotonic() + timeout
        config = self._config()
        if config is None:
            return {"error": {"code": "desktop_unavailable"}}
        with self._lock:
            run = self._runs.get(run_id)
            if run is None or run.halted:
                return tool_error("stopped")
            client = run.client
            opened = client is None
            if opened:
                client = run.client = ComputerControlClient(config, "character:" + run_id, allow_control=True,
                                                            timeout=CALL_SECONDS, started_at=run.started_at)
        if own:
            seen = run.seen
        if opened:
            self._report("desktop.lease_opened", {"run_id": run_id, "session_id": client.session_id}, run_id)

        def live():
            return not run.halted and is_current()
        pointing = ran = False
        direct = own and name in ("desktop_wait_user", "desktop_act")
        with self.task(run_id) if direct else contextlib.nullcontext():
            try:
                if name == "desktop_show" or name == "desktop_act" and guide is not None:
                    validate(name, args)
                if name == "desktop_act" and guide is not None:
                    pointing = _point_at(guide, client, args)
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
                return self._refused(run, name, error)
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
                return {**content, "effect": cleaned["effect"]} if "effect" in cleaned else content
            except ComputerUseError as error:
                return tool_error(error.code)
        return cleaned

    @staticmethod
    def _refused(run, name, error):
        if error.code == "stopped" and name == "desktop_act" and run.halted:
            # stop() came while the act was out: the shell stopped waiting for it, not the helper doing it.
            return tool_error("stopped", effect_may_have_completed=True)
        if error.code == "unknown_snapshot":
            return tool_error(error.code, message=OBSERVE_AGAIN)
        if error.code == "ax_permission_required":
            return tool_error("permission_denied", **({"message": error.message} if AX_DENIED in error.message else {}))
        if error.code == "invalid_arguments":
            return tool_error(error.code, message=error.message)
        if name == "desktop_act" or error.code == "target_ambiguous":
            return tool_error(error.code, message=error.message,
                              **({"dispatched": False} if error.dispatched is False else {}))
        return tool_error(error.code)

    def release(self, run_id, reason):
        """The run does nothing more; with run_end it is over and the shell forgets it too."""
        with self._lock:
            run = self._runs.pop(run_id, None) if reason == "run_end" else self._runs.get(run_id)
            if run is None:
                return
            run.halted = True
        self._revoke(run_id, run.client, reason)

    def release_all(self, reason):
        with self._lock:
            held = [(run_id, run.client) for run_id, run in self._runs.items()]
            for run in self._runs.values():
                run.client = None
        for run_id, client in held:
            self._revoke(run_id, client, reason)

    def _revoke(self, run_id, client, reason):
        if client is None:
            return
        release_session(client.config, client.session_id, reason)
        self._report("desktop.lease_released", {"run_id": run_id, "session_id": client.session_id, "reason": reason},
                     run_id)
