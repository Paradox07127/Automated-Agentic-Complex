import secrets
import threading
import time

from sessions.own import MODES, title_of
from tool_gateway.policy import WINDOWS
from brain.language import localized

HEADLINES = {"zh-Hans": {"dispatch_closed": "派给 {target} 的活过期了，没有开始", "dispatch_failed": "{target} 的任务没能开始",
                         "again": "请再交代一次"},
             "en": {"dispatch_closed": "The job for {target} expired before it started",
                    "dispatch_failed": "{target}'s task could not start", "again": "Please ask for it again"},
             "ja": {"dispatch_closed": "{target} への依頼は始まる前に期限切れになりました",
                    "dispatch_failed": "{target} のタスクを開始できませんでした",
                    "again": "もう一度依頼してください"}}


class Dispatcher:
    def __init__(self, broker, sessions=None):
        self.broker = broker
        self.sessions = sessions
        self.tasks = None  # TaskLedger; None keeps no task rows
        self.window = WINDOWS["dispatch"]

    def propose(self, target, cwd, prompt, source="text", utterance=None, cwd_from=None, title=None,
                requested_by=None):
        dispatch_id = secrets.token_hex(6)
        request = self.broker.open("agentd", dispatch_id, target, tool_summary=prompt, kind="dispatch",
                                   dispatch={"target": target, "cwd": cwd, "prompt": prompt,
                                             "source": source, "utterance": utterance,
                                             "modes": list(MODES), "mode": "read_only",
                                             "cwd_from": cwd_from,
                                             **({"title": title} if title is not None else {}),
                                             **({"requested_by": {k: requested_by[k] for k in ("run_id", "conversation_id")}}
                                                if requested_by is not None else {})},
                                   window=self.window)
        if self.tasks is not None:
            try:
                self.tasks.create(request.request_id, target, cwd, title if title is not None else title_of(prompt),
                                  "read_only", requested_by=requested_by)
            except Exception:
                self.broker._cancel(lambda r: r.request_id == request.request_id, "task_not_created")
                raise
        self.broker.report("dispatch.proposed", {"request_id": request.request_id, "target": target, "source": source},
                           request.request_id)
        threading.Thread(target=self._await, args=(request, target, cwd, prompt), daemon=True).start()
        return request

    def _await(self, request, target, cwd, prompt):
        decision = self.broker.wait(request.request_id)
        mode = request.mode or "read_only"
        self.broker.report("dispatch.decided", {"request_id": request.request_id, "decision": decision or request.status,
                                                "mode": mode}, request.request_id)
        if decision != "allow":
            if request.status == "expired":
                self._task(request, "expired")
                self._announce("dispatch_closed", "P2", target, cwd, request)
            elif decision == "deny":
                self._task(request, "denied")
            elif request.status == "cancelled":
                self._task(request, "cancelled", result={"reason": request.ended_by})
            return
        self._task(request, "approved", mode=mode)
        try:
            self.sessions.create(target, cwd, prompt, origin=request.request_id, mode=mode)
        except Exception as error:
            try:
                self._task(request, "failed", result={"reason": "not_started"})
            except ValueError:
                pass
            self.broker.report("dispatch.failed", {"request_id": request.request_id, "error": type(error).__name__},
                               request.request_id)
            self._announce("dispatch_failed", "P1", target, cwd, request, "again")

    def _task(self, request, state, **attrs):
        if self.tasks is not None:
            self.tasks.transition(request.request_id, state, **attrs)

    def _announce(self, kind, level, target, cwd, request, detail=None):
        texts = localized(HEADLINES, self.sessions.reply_language())
        self.sessions.announce({"ts": time.time(), "level": level, "kind": kind,
                                "headline": texts[kind].format(target=target),
                                "project": cwd, "session_id": None, "detail": texts.get(detail),
                                "origin": request.request_id})
