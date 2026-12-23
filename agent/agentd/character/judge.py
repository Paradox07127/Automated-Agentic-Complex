"""Fast judge: state text + questions -> answers with probabilities; every call logged."""
import secrets
import threading
import time

from traces.trace_format import TRACE_FAILURE_REASONS
from infra.store import PrunedLog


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
    """rules: question id -> fn(state, question) -> (value, prob)."""
    name = "rules"

    def __init__(self, rules):
        self.rules = rules

    def answer(self, state, questions, valid):
        return [dict(zip(("value", "prob"), self.rules[q["id"]](state, q)), id=q["id"]) for q in questions]


class Judge:
    def __init__(self, backend, log_path=None, clock=time.time):
        self.backend = backend
        self.log_path = log_path
        self.clock = clock
        self._lock = threading.Lock()
        self._log_epoch = 0
        self.log = PrunedLog(log_path, clock)
        self.on_decision = None  # callable(kind, attrs, key, status="ok")

    def ask(self, state, questions, key=None, valid=lambda: True):
        """The answers, or None when the backend fails or answers out of form: the caller skips its decision."""
        with self._lock:
            log_epoch = self._log_epoch
        start = time.monotonic()
        backend, error, failure_reason = self.backend, None, None
        try:
            answers = backend.answer(state, questions, valid)
            if not (isinstance(answers, list) and len(answers) == len(questions)
                    and all(isinstance(a, dict) and _valid(q, a) for q, a in zip(questions, answers))):
                raise ValueError("invalid_answers")
        except Exception as e:  # any backend failure skips the decision
            failure_reason, answers = trace_failure_reason(e), []
            error = f"{type(e).__name__}: {failure_reason}"
        result = {"judge_id": secrets.token_hex(8),
                  "answers": [{"id": a["id"], "value": a["value"], "prob": a["prob"]} for a in answers],
                  "backend": backend.name,
                  "latency_ms": round((time.monotonic() - start) * 1000, 1)}
        self._write({"ts": self.clock(), "judge_id": result["judge_id"], "backend": backend.name,
                     "latency_ms": result["latency_ms"], "state": state, "questions": questions,
                     "answers": result["answers"], "error": error}, log_epoch)
        if self.on_decision is not None:  # the question text stays in the judge log
            attrs = {k: result[k] for k in ("backend", "answers", "judge_id", "latency_ms")}
            if failure_reason is not None:
                attrs["failure_reason"] = failure_reason
            self.on_decision("judge.decided", attrs, key or result["judge_id"],
                             status="ok" if failure_reason is None else "failed")
        return None if failure_reason is not None else result

    def feedback(self, judge_id, label):
        self._write({"ts": self.clock(), "judge_id": judge_id, "feedback": label, "source": "user"})

    def truncate_log(self):
        """False without a log file."""
        with self._lock:
            if not self.log.truncate():
                return False
            self._log_epoch += 1
            return True

    def forget_since(self, cutoff):
        with self._lock:
            self._log_epoch += 1
            self.log.forget_since(cutoff)

    def forget_hidden(self, hides, field=None):
        def windows(value):
            if isinstance(value, dict):
                if any(k in value for k in ("app", "bundle_id", "title", "url_host")):
                    yield value
                for item in value.values():
                    yield from windows(item)
            elif isinstance(value, list):
                for item in value:
                    yield from windows(item)
        removed = set()
        def keep(row):
            if "feedback" in row:
                return row.get("judge_id") not in removed
            metadata = list(windows(row))
            key = {"bundle_ids": "bundle_id", "app_names": "app", "domains": "url_host",
                   "title_patterns": "title"}.get(field)
            # a row naming no window stays
            keep = not any(hides(window) or key is not None and key not in window for window in metadata)
            if not keep:
                removed.add(row.get("judge_id"))
            return keep
        with self._lock:
            self._log_epoch += 1
            self.log.forget_where(keep)

    def _write(self, record, log_epoch=None):
        if self.log_path is None:
            return
        with self._lock:
            if log_epoch is not None and log_epoch != self._log_epoch:
                return
            self.log.append(record, ensure_ascii=False)
