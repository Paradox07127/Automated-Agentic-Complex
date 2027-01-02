"""A file apart from the shell's: two processes appending to one file is unsafe on Windows. May carry user content."""
import contextlib
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import re
import threading
import time
import traceback

from infra.errors_generated import OUTSIDE_EXITS, SESSION_EXITS
from infra.fault import cause_of, errno_of, located

WINDOW_S = 60
MESSAGE_MAX, DETAIL_MAX = 300, 500
FILE = "agentd-error.jsonl"
SLUG = re.compile(r"[a-z][a-z0-9_]{0,99}")
NOT_STARTED = 3221225794  # 0xC0000142: also of each process that is started while Windows ends the session
SESSION_END_S = 120
RESTARTED = "restarted_mid_reply"
LOG = logging.getLogger(__name__)


def failure(error):
    """(code, message) of a failed turn; error: the exception, its class name, agentd's own code, or None."""
    status = None
    if isinstance(error, BaseException):
        code = getattr(error, "code", None)
        if isinstance(code, str) and code:
            return failure(code)
        if isinstance(getattr(error, "returncode", None), int):
            return f"cli_exit_{error.returncode}", type(error).__name__
        status = next((v for v in (code, getattr(error, "status", None), getattr(error, "status_code", None))
                       if isinstance(v, int)), None)
        error = type(error).__name__
    if not error:
        return "unknown", "unknown"
    if SLUG.fullmatch(error):
        return error, error
    name = error.lower()
    if status == 401 or any(w in name for w in ("authentication", "unauthorized")):
        code = "auth_expired"
    elif status == 403 or any(w in name for w in ("permissiondenied", "forbidden")):
        code = "access_denied"
    elif status == 429 or any(w in name for w in ("ratelimit", "rate_limit", "toomanyrequests")):
        code = "rate_limited"
    elif "timeout" in name or "timedout" in name:
        code = "timeout"
    elif any(w in name for w in ("connect", "network", "socket", "urlerror", "disconnect", "brokenpipe", "gaierror",
                                 "ssl", "transport")):
        code = "network"
    else:
        code = "unknown"
    return code, error[:MESSAGE_MAX]


def exception_detail(error):
    from brain.egress import redact
    first = str(error).splitlines()[0] if str(error) else ""
    if first:
        first = redact(first)[0]
    frames = " < ".join(f"{Path(frame.filename).name}:{frame.lineno} {frame.name}"
                        for frame in reversed(traceback.extract_tb(error.__traceback__)))
    return f"{type(error).__name__}: {first} at {frames}"[:DETAIL_MAX]


def appender(path):
    path = Path(path)

    def write(line):
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            try:
                os.write(fd, line.encode("utf-8", "backslashreplace"))
            finally:
                os.close(fd)
        except OSError:
            pass
    return write


class ErrorLog:
    def __init__(self, write, clock=time.time, build=None):
        self.write, self.clock, self.build = write, clock, build
        self.lock = threading.Lock()
        self.open = {}
        self.session_ends = float("-inf")

    def record(self, code, message, detail=None, turn_id=None, trace_id=None, req=None, component="agentd", error=None,
               cause=None, stage=None, exit=None, errors=None, engine=None, pid=None, up=None):  # noqa: A002
        """error: the exception behind it, which is recorded once however many places tell of it on its way up.
        The end of a process that the system or the user ended is no error."""
        if exit in SESSION_EXITS:
            self.session_ends = self.clock()
        if exit in OUTSIDE_EXITS or exit == NOT_STARTED and self.clock() - self.session_ends < SESSION_END_S:
            return
        if error is not None:
            if getattr(error, "_recorded", False):
                return
            with contextlib.suppress(AttributeError):  # a class with __slots__ takes no mark
                error._recorded = True
        record = {"component": component, "code": code, "message": message[:MESSAGE_MAX]}
        if detail is not None:
            record["detail"] = detail[:DETAIL_MAX]
        found = (cause or cause_of(error), errno_of(error), located(error)) if error is not None else (cause, None, errors)
        record.update({k: v for k, v in (("turn_id", turn_id), ("trace_id", trace_id), ("req", req), ("build", self.build),
                                         ("stage", stage), ("exit", exit), ("engine", engine or None), ("pid", pid),
                                         ("up", up), *zip(("cause", "errno", "errors"), found))
                       if v is not None})
        self.flush()
        at = self.clock()
        if turn_id:
            self._line(record, at, 1)
            return
        with self.lock:
            key = (component, code, record["message"], stage, exit, record.get("cause"), json.dumps(record.get("errors")))
            held = self.open.get(key)
            if held is not None:
                held.update(repeats=held["repeats"] + 1, last=record, last_at=at)
                return
            self.open[key] = {"start": at, "repeats": 0, "last": record, "last_at": at}
        self._line(record, at, 1)

    def flush(self, everything=False):
        at, lines = self.clock(), []
        with self.lock:
            for key, held in list(self.open.items()):
                if not everything and at - held["start"] < WINDOW_S:
                    continue
                if held["repeats"] == 0 or everything:
                    del self.open[key]
                if held["repeats"]:
                    lines.append((held["last"], held["last_at"], held["repeats"]))
                    held.update(start=at, repeats=0)
        for record, when, count in lines:
            self._line(record, when, count)

    def _line(self, record, at, count):
        t = datetime.fromtimestamp(at, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        self.write(json.dumps({"t": t, **record, "count": count}, ensure_ascii=False) + "\n")


class _Raised(logging.Handler):
    """Records what is logged as an error with its exception, and what is logged with infra.fault's `fault`."""

    def __init__(self, errors):
        super().__init__(logging.INFO)
        self.errors = errors

    def emit(self, record):
        if fault := getattr(record, "fault", None):
            return self.errors.record(message=record.getMessage(), **fault)
        error = record.levelno >= logging.ERROR and record.exc_info and record.exc_info[1]
        if not error:
            return
        frames = traceback.extract_tb(error.__traceback__)
        where = f" in {Path(frames[-1].filename).name} {frames[-1].name}" if frames else ""
        self.errors.record("internal_error", f"{record.getMessage()}: {type(error).__name__}{where}", detail=exception_detail(error),
                           error=error)


def record_unhandled(errors):
    """From here on an exception that ends a thread, or that a loop logs and survives, is in the error record too."""
    logging.getLogger().addHandler(_Raised(errors))

    def ended(args):
        if args.exc_type is not SystemExit:
            LOG.error("background thread ended", exc_info=(args.exc_type, args.exc_value, args.exc_traceback))
    threading.excepthook = ended
