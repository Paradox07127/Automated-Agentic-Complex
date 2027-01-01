from dataclasses import dataclass, field
import itertools
import secrets
import threading
import time

from sessions.own import MODES
from tool_gateway.policy import POLICY, UNTIL_ANSWERED
from traces.trace_store import TURN_TRACE

DECISIONS = ("allow", "allow_session", "deny")
HISTORY = 1024
HOOK_TIMEOUT = 60.0  # seconds a PermissionRequest hook of a session in the user's terminal waits


@dataclass(eq=False)
class ApprovalRequest:
    generation: int
    source: str
    session_id: str
    tool_name: str | None
    agent_id: str | None
    deadline: float
    tool_fp: str | None = None
    tool_summary: str | None = None
    kind: str = "tool"
    dispatch: dict | None = None
    display: str | None = None
    session_scope: dict | None = None
    targets: list | None = None  # the paths or commands to judge one by one; None judges the summary
    danger: tuple | None = None  # (dangerous, rule) of a call its caller judged; None judges it here
    title: str | None = None  # what the card asks, in words; None names the tool
    traced: str | None = None  # what the trace calls the tool; None: its name
    work: dict | None = None  # what of hers asks: run_id, conversation_id, character_id, job_id, agent (the engine's name)
    cwd: str | None = None  # where the tool runs; None on dispatch cards, whose dispatch["cwd"] says it
    summary_truncated: bool = False
    summary_length: int | None = None
    content_preview: str | None = None
    content_preview_truncated: bool = False
    content_preview_length: int = 0
    request_id: str = field(default_factory=lambda: secrets.token_hex(8))
    status: str = "pending"
    decision: str | None = None
    ended: float | None = None
    ended_by: str | None = None
    mode: str | None = None
    message: str | None = None

    def __post_init__(self):
        if self.summary_length is None:
            self.summary_length = len(self.tool_summary or "")
        self.display = self.display or f"{self.source}:{self.session_id}"
        self.trace_id = TURN_TRACE.get()
        self.created_at = time.time()
        self.verdict = POLICY.card(self.kind, self.tool_name,
                                   (self.tool_summary,) if self.targets is None else self.targets, cwd=self.cwd,
                                   judged=self.danger)
        if self.summary_truncated or self.content_preview_truncated or self.verdict.dangerous:
            self.session_scope = None

    def to_dict(self, now):
        scope = self.session_scope
        return {"request_id": self.request_id, "generation": self.generation,
                "display_session": self.display,
                "source": self.source, "session_id": self.session_id,
                "agent_id": self.agent_id, "tool_name": self.tool_name, "title": self.title, "work": self.work,
                "tool_summary": self.tool_summary, "kind": self.kind, "dispatch": self.dispatch,
                "summary_truncated": self.summary_truncated, "summary_length": self.summary_length,
                "content_preview": self.content_preview,
                "content_preview_truncated": self.content_preview_truncated,
                "content_preview_length": self.content_preview_length,
                "cwd": self.cwd,
                "dangerous": self.verdict.dangerous, "danger_rule": self.verdict.rule,
                "trace_id": self.trace_id, "options": list(DECISIONS) if scope else ["allow", "deny"],
                "session_scope": {"kind": scope["kind"], "detail": scope["detail"]} if scope else None,
                "status": self.status, "created_at": self.created_at,
                "seconds_left": None if self.deadline == UNTIL_ANSWERED else max(0.0, round(self.deadline - now, 3))}


class ApprovalBroker:
    def __init__(self, hook_timeout=HOOK_TIMEOUT, margin=5.0, clock=time.monotonic):
        if margin <= 0 or margin >= hook_timeout:
            raise ValueError("deadline must be shorter than hook timeout")
        self.window = hook_timeout - margin
        self.clock = clock
        self.cv = threading.Condition()
        self._generation = itertools.count(1)
        self._requests = {}
        self.granted = set()  # (source, session id, key of api.hooks.session_grant): what the user allowed for a whole session
        self.on_decision = None

    def open(self, source, session_id, tool_name=None, agent_id=None, *, window=None, **card):
        with self.cv:
            request = ApprovalRequest(next(self._generation), source, session_id, tool_name, agent_id,
                                      self.clock() + (window or self.window), **card)
            self._requests[request.request_id] = request
            if len(self._requests) > HISTORY:
                for ident, old in list(self._requests.items()):
                    if old.status not in ("pending", "decided"):
                        del self._requests[ident]
                        if len(self._requests) <= HISTORY:
                            break
            self._report("approval.opened", request)
            return request

    def wait(self, request_id, abandoned=None, valid=None):
        """Block until decided or past deadline; one of DECISIONS or None. Polled while waiting: abandoned(), True once nobody
        will read the answer as the user gave it elsewhere, and valid(), False once the work that asked is over."""
        with self.cv:
            request = self._requests[request_id]
            while request.status == "pending":
                left = request.deadline - self.clock()
                if left <= 0:
                    request.status = "expired"
                    self._report("approval.retired", request, reason="expired")
                    break
                if abandoned is None and valid is None:
                    self.cv.wait(None if left == UNTIL_ANSWERED else left)
                    continue
                self.cv.wait(min(left, 0.25))
                if request.status != "pending":
                    break
                if valid is not None and not valid():
                    request.status = "cancelled"
                    self._report("approval.retired", request, reason="work_ended")
                elif abandoned is not None and abandoned():
                    request.status = "abandoned"
                    self._report("approval.decided", request, decision="deny", by="native")
            if request.status != "decided":
                return None
            request.status = "consumed"
            return request.decision

    def decide(self, request_id, generation, decision, mode=None, message=None, *, by="card"):
        """(True, None) if accepted, else (False, reason). mode: a MODES name, for dispatch cards only."""
        if decision not in DECISIONS:
            return False, "invalid_decision"
        with self.cv:
            request = self._requests.get(request_id)
            if request is None:
                return False, "unknown_request"
            if not isinstance(generation, int) or isinstance(generation, bool) \
                    or generation != request.generation:
                return False, "generation_mismatch"
            if request.status == "pending" and self.clock() >= request.deadline:
                request.status = "expired"
                self._report("approval.retired", request, reason="expired")
            if request.status != "pending":
                return False, "already_decided" if request.status in ("decided", "consumed") \
                    else request.status
            if mode is not None and request.kind == "tool":
                return False, "invalid_mode"
            if mode is not None and (not isinstance(mode, str) or mode not in MODES):
                return False, "unsupported_mode"
            if decision == "allow_session" and request.session_scope is None:
                return False, "scope_unavailable"
            request.status = "decided"
            request.decision = decision
            request.mode = mode
            request.message = message if decision == "deny" else None
            self._report("approval.decided", request, decision=decision, by=by)
            self.cv.notify_all()
            return True, None

    def denied(self, source, session_id, tool_fp):
        """Whether the user refused this call of the session on a card."""
        with self.cv:
            return any((r.source, r.session_id, r.tool_fp, r.decision) == (source, session_id, tool_fp, "deny")
                       for r in self._requests.values())

    def retire(self, source, session_id, agent_id, tool_name, tool_fp):
        if tool_fp is None:
            return []
        key = (source, session_id, agent_id, tool_name, tool_fp)
        with self.cv:
            matches = [r for r in self._requests.values() if r.status == "pending"
                       and (r.source, r.session_id, r.agent_id, r.tool_name, r.tool_fp) == key]
            if len(matches) != 1:
                return []
            matches[0].status = "cancelled"
            self._report("approval.retired", matches[0], reason="tool_event")
            self.cv.notify_all()
            return [matches[0].request_id]

    def cancel_agent(self, source, session_id, agent_id):
        return self._cancel(lambda r: (r.source, r.session_id, r.agent_id) == (source, session_id, agent_id),
                            "agent_stopped")

    def edit_folders(self, source, session_id):
        """Where the user allowed the session every edit."""
        return [key[1] for *of, key in self.granted.copy() if of == [source, session_id] and key[0] == "edit"]

    def cancel_session(self, source, session_id):
        self.granted = {grant for grant in self.granted.copy() if grant[:2] != (source, session_id)}
        return self._cancel(lambda r: (r.source, r.session_id) == (source, session_id), "session_ended")

    def cancel_work(self, run_ids=None, reason="work_ended"):
        """The cards of her runs run_ids, None for all of hers."""
        return self._cancel(lambda r: r.work is not None and (run_ids is None or r.work["run_id"] in run_ids), reason)

    def cancel_all(self, reason="shutdown"):
        return self._cancel(lambda r: True, reason)

    def _cancel(self, match, reason):
        with self.cv:
            cancelled = []
            for request in self._requests.values():
                if request.status in ("pending", "decided") and match(request):
                    request.status = "cancelled"
                    self._report("approval.retired", request, reason=reason)
                    cancelled.append(request.request_id)
            self.cv.notify_all()
            return cancelled

    def recent(self, seconds):
        with self.cv:
            now = self.clock()
            ended = [r for r in self._requests.values() if r.ended is not None and now - r.ended <= seconds]
            return [{**r.to_dict(now), "decision": r.decision, "ago_s": now - r.ended, "ended_by": r.ended_by}
                    for r in sorted(ended, key=lambda r: r.ended)]

    def _report(self, kind, request, **attrs):
        if kind != "approval.opened" and request.ended is None:
            request.ended, request.ended_by = self.clock(), attrs.get("reason") or attrs.get("by")
        self.report(kind, {"request_id": request.request_id, "tool": request.traced or request.tool_name, **attrs}, request.request_id,
                    request.trace_id)

    def report(self, kind, attrs, key, trace_id=None):
        """Hand one decision record to on_decision; trace_id: the turn trace it belongs to, None for its own."""
        if self.on_decision is not None:
            self.on_decision(kind, attrs, key, trace_id=trace_id)

    def pending(self):
        with self.cv:
            now = self.clock()
            return [r.to_dict(now) for r in self._requests.values()
                    if r.status == "pending" and now < r.deadline]
