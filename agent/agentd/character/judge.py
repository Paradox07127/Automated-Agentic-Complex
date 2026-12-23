import secrets
import time

from traces.trace_format import TRACE_FAILURE_REASONS


def trace_failure_reason(error):
    """Never copies arbitrary exception text to the trace; it may contain user data or credentials."""
    code = str(error)
    return code if code in TRACE_FAILURE_REASONS else "decision_failed"


def _valid(q, answer):
    value, prob = answer.get("value"), answer.get("prob")
    if answer.get("id") != q["id"] or isinstance(prob, bool) \
            or not isinstance(prob, (int, float)) or not 0 <= prob <= 1:
        return False
    if q["type"] == "yes_no":
        return isinstance(value, bool)
    if q["type"] == "choice":
        return value in q["options"]
    lo, hi = q["scale"]
    return isinstance(value, (int, float)) and not isinstance(value, bool) and lo <= value <= hi


class RulesBackend:
    name = "rules"

    def __init__(self, rules):
        self.rules = rules

    def answer(self, state, questions, valid):
        return [dict(zip(("value", "prob"), self.rules[q["id"]](state, q)), id=q["id"]) for q in questions]


class Judge:
    def __init__(self, backend):
        self.backend = backend
        self.on_decision = None

    def ask(self, state, questions, key=None, valid=lambda: True):
        """The answers, or None when the backend fails or answers out of form: the caller skips its decision."""
        start = time.monotonic()
        backend, failure_reason = self.backend, None
        try:
            answers = backend.answer(state, questions, valid)
            if not (isinstance(answers, list) and len(answers) == len(questions)
                    and all(isinstance(a, dict) and _valid(q, a) for q, a in zip(questions, answers))):
                raise ValueError("invalid_answers")
        except Exception as e:
            failure_reason, answers = trace_failure_reason(e), []
        result = {"judge_id": secrets.token_hex(8),
                  "answers": [{"id": a["id"], "value": a["value"], "prob": a["prob"]} for a in answers],
                  "backend": backend.name,
                  "latency_ms": round((time.monotonic() - start) * 1000, 1)}
        if self.on_decision is not None:
            attrs = {k: result[k] for k in ("backend", "answers", "judge_id", "latency_ms")}
            if failure_reason is not None:
                attrs["failure_reason"] = failure_reason
            self.on_decision("judge.decided", attrs, key or result["judge_id"],
                             status="ok" if failure_reason is None else "failed")
        return None if failure_reason is not None else result
