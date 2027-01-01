"""Where and why something failed, in values of the program alone: no text of an exception, which can hold a file's name, a key
or the user's words. An error report is made of these (app/electron/src/common/report.ts)."""
import builtins
import errno
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import traceback
import urllib.error

ROOT = Path(__file__).parents[1]
PLACES, LINKS = 8, 4
SLIPS = (ArithmeticError, AssertionError, AttributeError, ImportError, LookupError, NameError, NotImplementedError,
         RecursionError, SyntaxError, TypeError)
IN_USE = (32, 33)  # Windows' ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION
SQLITE_CAUSES = {"SQLITE_FULL": "disk_full", "SQLITE_CORRUPT": "file_corrupt", "SQLITE_NOTADB": "file_corrupt",
                 "SQLITE_BUSY": "file_locked", "SQLITE_LOCKED": "file_locked"}

NO_MEMORY = re.compile(r"out[ _]?of[ _]?(?:device|host|pool)?[ _]?memory|bad_alloc|memoryerror|cannot allocate memory"
                       r"|(?:failed|unable) to allocate|insufficient memory", re.I)
CARD = re.compile(r"cuda|\bmps\b|metal|vulkan|vk_|\bgpu\b|device[ _]?memory", re.I)
CARD_LOST = re.compile(r"device[ _]?lost|device removed", re.I)
FRAME = re.compile(r'\s+File "(.+)", line (\d+), in ')
RAISED = re.compile(r"([A-Za-z_][\w.]*)(?::|$)")
LAST_LINES = 20  # of an output without a traceback, those that tell how it ended


def fault(error=None, code="internal_error", stage=None, cause=None, exit=None, req=None, errors=None, engine=None,  # noqa: A002
          pid=None, up=None):
    """The `extra` of a log call whose message goes to the error record too. stage: a name of protocol/errors/faults.json;
    errors: as located's, of a process that told them itself; engine: Supervisor.engine()'s; pid, up: of the process that
    failed, up being the seconds it had run."""
    return {"fault": {"error": error, "code": code, "stage": stage, "cause": cause, "exit": exit, "req": req,
                      "errors": errors, "engine": engine, "pid": pid, "up": up}}


def slip(error, **fields):
    """fault's `extra` for an error that a model, a service or the user can cause as well, kept from the error record unless the
    program made it."""
    return fault(error, **fields) if isinstance(error, (*SLIPS, sqlite3.Error)) else None


def told_by(lines, folder=None, name=""):
    """{cause, errors} as far as a process's own output lines tell them, by its last traceback if near the end, else its last lines; folder:
    where its script is, whose files are named `services/<name>/<file>:<line>:0`."""
    start = next((i for i in range(len(lines) - 1, -1, -1) if lines[i].startswith("Traceback (most recent call last):")), None)
    if start is not None:
        end = next((i for i in range(start + 1, len(lines)) if lines[i].strip() and not lines[i][0].isspace()), start)
        if len(lines) - end > LAST_LINES:
            start = None  # it went on after that failure
    last = lines[-LAST_LINES:] if start is None else lines[start:]
    cause = next(("gpu_out_of_memory" if CARD.search(line) else "out_of_memory" for line in last if NO_MEMORY.search(line)), None) \
        or next(("gpu_lost" for line in last if CARD_LOST.search(line)), None)
    out = {"cause": cause} if cause else {}
    raised = next((RAISED.match(line) for line in last[1:] if line.strip() and not line[0].isspace()), None) if start is not None else None
    if raised:
        places = []
        for match in filter(None, map(FRAME.match, last)):
            if folder is not None and Path(match[1]).is_relative_to(folder):
                places.append(f"services/{name}/{Path(match[1]).relative_to(folder).as_posix()}:{match[2]}:0")
        out["errors"] = [{"type": raised[1], "at": places[::-1][:PLACES]}]
    return out


def _chain(error):
    links = []
    while error is not None and error not in links and len(links) < LINKS:
        links.append(error)
        error = error.__cause__ or (None if error.__suppress_context__ else error.__context__)
    return links[::-1]


def _place(frame):
    try:
        name = Path(frame.filename).relative_to(ROOT).as_posix()
    except ValueError:
        return None
    return f"{name}:{frame.lineno}:{frame.colno or 0}"


def located(error):
    """[{type, at}] of error and what led to it, the origin first; at: agentd's own `file:line:column`, the innermost first."""
    out = []
    for link in _chain(error):
        kind = type(link)
        name = kind.__name__ if getattr(builtins, kind.__name__, None) is kind else f"{kind.__module__}.{kind.__qualname__}"
        places = [place for frame in reversed(traceback.extract_tb(link.__traceback__)) if (place := _place(frame))]
        out.append({"type": name, "at": places[:PLACES]})
    return out


def errno_of(error):
    """The system's or SQLite's name of the first failure behind error, None without one."""
    for link in _chain(error):
        if isinstance(link, sqlite3.Error) and getattr(link, "sqlite_errorname", None):
            return link.sqlite_errorname
        # those two number their errors by themselves
        if isinstance(link, OSError) and not isinstance(link, (ssl.SSLError, socket.gaierror)) and link.errno in errno.errorcode:
            return errno.errorcode[link.errno]
    return None


def _cause(error):
    if isinstance(error, MemoryError): return "out_of_memory"
    kinds = {kind.__name__ for kind in type(error).__mro__}  # of httpx's, which is not loaded here
    if isinstance(error, urllib.error.URLError):
        if isinstance(error, urllib.error.HTTPError): return "service_error"
        if isinstance(error.reason, TimeoutError): return "timed_out"
    if isinstance(error, TimeoutError) or "TimeoutException" in kinds: return "timed_out"
    if isinstance(error, BrokenPipeError): return None  # a process of the app's own that ended, or a connection
    if isinstance(error, (ConnectionError, socket.gaierror, ssl.SSLError, urllib.error.URLError)) or "TransportError" in kinds:
        return "offline"
    if isinstance(error, FileNotFoundError): return "file_missing"
    if getattr(error, "winerror", None) in IN_USE: return "file_locked"
    if isinstance(error, PermissionError): return "no_permission"
    if isinstance(error, OSError) and error.errno == errno.ENOSPC: return "disk_full"
    if isinstance(error, sqlite3.Error):
        return SQLITE_CAUSES.get("_".join((getattr(error, "sqlite_errorname", None) or "").split("_")[:2]))
    return "internal" if isinstance(error, SLIPS) else None


def cause_of(error):
    """A cause of protocol/errors/faults.json, by the first failure of the chain that tells one."""
    return next((cause for link in _chain(error) if (cause := _cause(link))), "unknown")
