import secrets
import threading
import time

from sessions.own import MODES
from sessions.registry import APPS
from tool_gateway.policy import WINDOWS
from brain.language import localized

HEADLINES = {"zh-Hans": {"dispatch_closed": "派给 {target} 的任务已过期，没有开始", "dispatch_failed": "{target} 的任务没能开始",
                         "again": "没能启动它，请再交代一次"},
             "en": {"dispatch_closed": "The task for {target} expired before it started",
                    "dispatch_failed": "{target}'s task could not start", "again": "It could not be started. Please ask for it again"},
             "ja": {"dispatch_closed": "{target} へのタスクは開始前に期限切れになりました",
                    "dispatch_failed": "{target} のタスクを開始できませんでした",
                    "again": "起動できませんでした。もう一度依頼してください"}}


class Dispatcher:
    def __init__(self, broker, sessions=None):
        self.broker = broker
        self.sessions = sessions
        self.tasks = None  # TaskLedger; None keeps no task rows
        self.window = WINDOWS["dispatch"]

    def propose(self, target, cwd, prompt, title, *, utterance=None, cwd_from=None, requested_by=None, mode=None,
                changes_files=False, allowed=lambda mode: None):
        """The task's id. mode: what the user lets it do in this folder, None to ask them on a card, which offers writing first
        for work that changes_files; allowed(mode) hears a yes that chose the mode."""
        if mode is not None:
            task_id = secrets.token_hex(8)
            self._create(task_id, target, cwd, title, requested_by)
            decided = lambda: self._start(task_id, target, cwd, prompt, mode, lambda mode: None)  # noqa: E731
        else:
            request = self.broker.open("agentd", secrets.token_hex(6), target, tool_summary=prompt, kind="dispatch",
                                       dispatch={"target": target, "cwd": cwd, "prompt": prompt, "source": "agent",
                                                 "utterance": utterance, "modes": list(MODES),
                                                 "mode": "workspace_write" if changes_files else "read_only",
                                                 "cwd_from": cwd_from, "title": title,
                                                 **({"requested_by": {k: requested_by[k] for k in ("run_id", "conversation_id")}}
                                                    if requested_by is not None else {})},
                                       window=self.window)
            task_id = request.request_id
            try:
                self._create(task_id, target, cwd, title, requested_by)
            except Exception:
                self.withdraw(task_id)
                raise
            self.broker.report("dispatch.proposed", {"request_id": task_id, "target": target, "source": "agent"}, task_id)
            decided = lambda: self._await(request, target, cwd, prompt, allowed)  # noqa: E731
        threading.Thread(target=decided, daemon=True).start()
        return task_id

    def withdraw(self, task_id):
        """Whether its card still waited."""
        return bool(self.broker._cancel(lambda r: r.request_id == task_id, "withdrawn"))

    def _await(self, request, target, cwd, prompt, allowed):
        decision = self.broker.wait(request.request_id)
        mode = request.mode or "read_only"
        if decision == "allow":
            return self._start(request.request_id, target, cwd, prompt, mode, allowed if request.mode else None)
        self._decided(request.request_id, decision or request.status, mode)
        if request.status == "expired":
            self._task(request.request_id, "expired")
            self._announce("dispatch_closed", "P2", target, cwd, request.request_id)
        elif decision == "deny":
            self._task(request.request_id, "denied")
        elif request.status == "cancelled":
            self._task(request.request_id, "cancelled", result={"reason": request.ended_by})

    def _start(self, task_id, target, cwd, prompt, mode, allowed):
        self._decided(task_id, "allow", mode)
        self._task(task_id, "approved", mode=mode, once=allowed is None)
        try:
            if allowed is not None:
                allowed(mode)
            self.sessions.create(target, cwd, prompt, origin=task_id, mode=mode)
        except Exception as error:
            try:
                self._task(task_id, "failed", result={"reason": "not_started"})
            except ValueError:
                pass
            self.broker.report("dispatch.failed", {"request_id": task_id, "error": type(error).__name__}, task_id)
            self._announce("dispatch_failed", "P1", target, cwd, task_id, "again")

    def _decided(self, task_id, decision, mode):
        self.broker.report("dispatch.decided", {"request_id": task_id, "decision": decision, "mode": mode}, task_id)

    def _create(self, task_id, target, cwd, title, requested_by):
        if self.tasks is not None:
            if not self.tasks.open:
                raise ValueError("plugin_off")
            self.tasks.create(task_id, target, cwd, title, "read_only", requested_by=requested_by)

    def _task(self, task_id, state, **attrs):
        if self.tasks is not None:
            self.tasks.transition(task_id, state, **attrs)

    def _announce(self, kind, level, target, cwd, task_id, detail=None):
        texts = localized(HEADLINES, self.sessions.reply_language())
        self.sessions.announce({"ts": time.time(), "level": level, "kind": kind,
                                "headline": texts[kind].format(target=APPS[target]),
                                "project": cwd, "session_id": None, "detail": texts.get(detail),
                                "origin": task_id})
