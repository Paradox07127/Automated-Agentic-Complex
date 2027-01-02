"""Shared test support: puts agentd on sys.path, builds the package files of the development library
($AGENTD_DEV_CATALOG) from their sources and sends JSON requests to a test case's live server."""
from contextlib import closing, contextmanager
from concurrent.futures import Future
import filecmp
import hashlib
import http.client
import io
import itertools
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import socket
import sqlite3
import stat
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
import zipfile

if os.name == "nt":
    import _winapi

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.language import ReplyLanguage  # noqa: E402
from brain.provider import Mouth  # noqa: E402
from character_library import SUFFIX, container  # noqa: E402
from fsutil import atomic_write_json  # noqa: E402
from infra.store import open_store  # noqa: E402
from personal import meaning  # noqa: E402
from trace_checks import validate_event  # noqa: E402
from traces.trace_store import EVENT, _event  # noqa: E402

HOOK, UI, EVENTS = "hook-token", "ui-token", "events-token"
# A ProactiveLog that keeps nothing, for the thoughts and signals a test builds without a store.
NO_LOG = SimpleNamespace(recent=lambda count, since=0: [], last=lambda kind: 0)
# A picture of a message, as an engine's session gets it: 8 x 8 pixels of one colour.
PICTURE = {"mimeType": "image/png",
           "data": "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGNQSFiAFTEMLQkAAmxIAbLcbYIAAAAASUVORK5CYII="}
NO_SEMANTIC = SimpleNamespace(reply=lambda: None)  # a SemanticService whose reply language is the harness's
# A checkout may hold the model or not; a test that needs one makes its own.
meaning.FOLDERS = ()

# The development library: sources/<id>/ is each package's tree, packages/ the files built from them.
DEV_LIBRARY = Path(__file__).resolve().parent / "fixtures" / "characters"


def user(doing="other", typing=False, stage="normal", presence="present", hidden=False, **flags):
    """What a gate reads of UserNow.snapshot()."""
    return {"presence": presence, "doing": doing, "typing": typing, "stage": stage, "overrides": {"hidden": hidden},
            "flags": {"fullscreen": False, "user_speaking": False, **flags}}


def clock_tick():
    """Returns once time.time() is more than its resolution on, cut to microseconds too. Windows moves it every 15.6 ms, so two
    steps in a row can get one time."""
    end = time.time() + time.get_clock_info("time").resolution + 2e-6
    while time.time() < end:
        pass


def budget_store(case):
    """The store of a CaptureManager's picture budget, gone with the case."""
    tmp = tempfile.TemporaryDirectory()
    case.addCleanup(tmp.cleanup)
    db = open_store(Path(tmp.name) / "agentd.sqlite")
    case.addCleanup(db.close)
    return db


def give_bindings(server, root):
    from character.binding import Bindings
    server.bindings = Bindings(root, server.characters, lambda: "game" if server.motion is None else server.motion.settings.backend)


def give_stores(case, server, root=None):
    """What agentd always has: its stores, in root (None: the server's state directory, else one gone with the case), the desk log and
    a capture manager that may read nothing; returns the user store."""
    from character.desk_log import DeskLog
    from daemon.start_storage import open_stores
    from observation.blacklist import Blacklist
    from observation.capture import CaptureManager
    from personal.memory import Memory
    root = root or server.state_dir
    if root is None:
        # A character agent keeps its workspace database open to the end of the process.
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        case.addCleanup(tmp.cleanup)
        root = tmp.name
    server.state_dir = Path(root)
    give_bindings(server, server.state_dir)
    db = open_store(server.state_dir / "agentd.sqlite")
    server._read_blacklist = None  # a case may name another state directory later
    open_stores(server, db, Memory(db), server.stored_blacklist())
    server._read_blacklist = None
    for store in (server.trace, server.summaries, server.runs):
        store.retention = lambda: None  # a case's character agent need not know the setting
    server.desk = DeskLog(db)
    server.capture = CaptureManager(server.feed, Blacklist(server.state_dir / "blacklist.json"), lambda: None, db)
    for close in (db.close, server.activity_db.close, server.runs.close):
        case.addCleanup(close)
    return db


def old_task(db, task_id, title, state="succeeded", at=None):
    """The row an earlier version kept of a chat's work."""
    with db.lock:
        db.execute("INSERT INTO tasks(task_id,target,cwd,title,mode,state,created_at,updated_at) VALUES(?,'character','/tmp/x',?,'',?,1,?)",
                   (task_id, title, state, at or time.time()))
        db.commit()


def old_delivery(db, run_id, work_id, title="", summary="", artifacts=(), *, conversation_id=None, scope_id=None, redacted=False):
    """The row an earlier version wrote when a run handed its work in, and the one that says it was told."""
    ident = "delivery-" + hashlib.sha256(run_id.encode()).hexdigest()[:32]
    with db.lock:
        db.execute("INSERT INTO personal_deliveries(delivery_id,canonical_task_id,run_id,character_id,conversation_id,scope_id,generation,delivery_version,state,"
                   "outcome,verification_source,title,payload,produced_at,redacted) VALUES(?,?,?,'aster',?,?,0,"
                   "(SELECT COUNT(*) FROM personal_deliveries),'produced','succeeded','automatic_checks',?,?,1,?)",
                   (ident, work_id, run_id, conversation_id, scope_id, title, json.dumps({"summary": summary, "artifacts": list(artifacts)}, ensure_ascii=False), redacted))
        db.execute("INSERT INTO personal_delivery_events VALUES(?,0,'told',1,'role')", (ident,))
        db.commit()


CHECKED = {"period": "day", "does": "tell", "state": "on", "status": "active"}  # columns a CHECK limits


def fill_tables(path):
    """A row in every empty table of the file at path; the names of all of them."""
    now = time.time()
    with closing(sqlite3.connect(path)) as db, db:
        tables = {name for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
                  if not name.startswith("sqlite_") and "_fts" not in name}
        for table in tables:
            if db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone() is None:
                row = {name: b"x" if kind == "BLOB" else now if kind == "REAL" else int(now) if kind == "INTEGER"
                       else CHECKED.get(name, "{}") for _, name, kind, *_ in db.execute(f"PRAGMA table_info({table})")}
                db.execute(f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", (*row.values(),))
    return tables


def open_timeline(case, path, blacklist, server=None, **options):
    """A Timeline whose summaries are in the server's user store (without a server, one beside path); both also the server's."""
    from observation.summary import Summaries
    from observation.timeline import Timeline
    db = server.memory.db if server is not None else open_store(Path(path).with_suffix(".store"))
    allowed = (lambda requires: True) if server is None else lambda requires: server.kept_allowed(requires)
    timeline = Timeline(path, blacklist, Summaries(db, blacklist, allowed), **options)
    if server is None:
        case.addCleanup(db.close)
    else:
        # Once the timeline is visible the running server may summarize it on its next tick.
        agent = getattr(server, "character_agent", None)
        if isinstance(agent, KernelLines) and agent.observations is None:
            from character_agent.services.observation import ObservationService
            agent.observations = ObservationService(agent, server.clock)
            case.addCleanup(agent.observations.close)
        server.timeline, server.summaries = timeline, timeline.summaries
    case.addCleanup(timeline.close)
    return timeline


def typed(ts, text="写一半", **fields):
    """One POST /context/timeline record of what the user typed in an editor."""
    return {"ts": ts, "kind": "text_input", "app": "Code", "bundle_id": "x.Code", "pid": 1, "window_id": 3,
            "window_title": "server.py", "url_host": None, "doc": "/w/server.py", "keys": None, "tree": None, "text": text,
            "target": {"role": "AXTextArea", "title": "编辑器"}, "value_len": 3, **fields}


def pack(root, output=None):
    """The package file of the tree at root, written by container.write beside it unless output is given; returns its path."""
    root = Path(root)
    output = Path(output) if output is not None else root.with_name(root.name + SUFFIX)
    container.write(output, {path.relative_to(root).as_posix(): path for path in root.rglob("*") if path.is_file()})
    return output


def build_dev_library():
    """Write packages/<id>/<version>.acchar of each source tree the catalog names; a file with the same bytes
    stays and nothing is written beside it, so test processes running at once leave the others' readers alone and a
    read-only checkout imports. The packages are committed: the Electron tests and artifact smoke read them without
    running this, so commit them again after a source edit."""
    for entry in json.loads((DEV_LIBRARY / "current.json").read_text(encoding="utf-8"))["characters"]:
        output = DEV_LIBRARY / entry["package"]
        with tempfile.TemporaryDirectory() as scratch:
            built = pack(DEV_LIBRARY / "sources" / entry["id"], Path(scratch) / output.name)
            if output.exists() and filecmp.cmp(built, output, shallow=False):
                continue
            output.parent.mkdir(parents=True, exist_ok=True)
            fd, temporary = tempfile.mkstemp(prefix=".build-", suffix=".tmp", dir=output.parent)
            os.close(fd)
            try:
                shutil.copyfile(built, temporary)
                os.replace(temporary, output)
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)


build_dev_library()


def dev_character(character=None):
    """Mouth's lore= for character in the development library (None: its default character)."""
    from brain.characters import Repository
    repository = Repository()
    character = repository.startup() if character is None else character
    return dict(lore=repository.lore_file(character))


def enable_plugins(case, *ids):
    from unittest.mock import patch
    from infra import plugins
    enabled = patch.dict(plugins.resolved, dict.fromkeys(ids or plugins.DEFAULTS, True))
    enabled.start()
    case.addCleanup(enabled.stop)


def component_python(payload):
    """This Python where a component's payload has its own."""
    from infra.platform import COMPONENT_PLATFORM
    python = payload / "python"
    if COMPONENT_PLATFORM == "windows-x64":
        # python.exe with its DLLs; the ._pth names this Python's library, so nothing else is copied or linked.
        python.mkdir(parents=True)
        base = Path(sys.base_prefix)
        for file in (base / "python.exe", *base.glob("*.dll")):
            shutil.copy(file, python)
        library = f"python{sys.version_info.major}{sys.version_info.minor}._pth"
        (python / library).write_text(f"{base / 'Lib'}\n{base / 'DLLs'}\n", encoding="utf-8")
    else:
        (python / "bin").mkdir(parents=True)
        os.symlink(sys.executable, python / "bin/python3.12")


def saved_config(directory, **settings):
    """The agentd arguments of a config.json in directory that holds these settings (protocol/settings keys)."""
    path = Path(directory) / "config.json"
    atomic_write_json(path, settings)  # as the shell does: a running server never reads half of it
    return ["--privacy-config", str(path)]


def home_env(home, **env):
    """The environment of a started agentd, which finds the settings of the user's other programs in home, not the real ones."""
    return {**os.environ, "HOME": str(home), "USERPROFILE": str(home), "CLAUDE_CONFIG_DIR": "", "CODEX_HOME": "", **env}


def serve_in_thread(server):
    """Starts server.serve_forever on a daemon thread and returns the thread; the short poll lets shutdown() return at once."""
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    return thread


HANG = 60.0  # s: a bound only a hang reaches; waits for work that ends on its own use it, not a guess of how long the work takes


def local(day, hour, minute=0):
    """Unix seconds of 2026-10-<day> hour:minute in the local time zone."""
    return time.mktime((2026, 10, day, hour, minute, 0, 0, 0, -1))


def model_services(server, root, db):
    """The model settings and usage meter main() gives a server before its character agent."""
    from infra.secrets import MemorySecrets
    from models.model_backends import ModelSettings
    from models.usage import UsageMeter
    server.models, server.usage = ModelSettings(root, MemorySecrets()), UsageMeter(db)


def wait_for(predicate, timeout=5.0, step=0.02):
    """The last truthy predicate() within timeout seconds (checked once more at the deadline), else False."""
    deadline = time.monotonic() + timeout
    while True:
        value = predicate()
        if value:
            return value
        if time.monotonic() >= deadline:
            return False
        time.sleep(step)


def until(case, predicate, timeout=5.0, message="condition not met"):
    """wait_for that fails the test case when the predicate never holds; the truthy value."""
    value = wait_for(predicate, timeout)
    if not value:
        case.fail(message)
    return value


def say_line(relay, turn_id, text):
    """One line of one clause, said through relay: the clause's speech_id."""
    utterance = relay.begin_utterance(turn_id)
    speech_id = relay.add_clause(utterance, text)
    relay.end_utterance(utterance)
    return speech_id


def environment_proxy(case):
    """Until case ends, HTTP_PROXY names a socket that only listens and no other proxy variable is set; the function
    returned says whether a request went to that proxy."""
    from unittest import mock
    proxy = socket.create_server(("127.0.0.1", 0))
    proxy.setblocking(False)
    case.addCleanup(proxy.close)
    address = f"http://127.0.0.1:{proxy.getsockname()[1]}"
    environ = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
    patcher = mock.patch.dict(os.environ, {**environ, "HTTP_PROXY": address, "http_proxy": address}, clear=True)
    patcher.start()
    case.addCleanup(patcher.stop)

    def used():
        try:
            proxy.accept()[0].close()
        except BlockingIOError:
            return False
        return True
    return used


def program(directory, name, script, **env):
    """The path of a program `name` in directory that runs the Python file script with its own arguments and env set;
    PATH finds it by its bare name. A sh script, on Windows a .cmd like npm's shims."""
    if os.name == "nt":
        path = Path(directory) / f"{name}.cmd"
        path.write_text("".join(f'@set "{key}={value}"\n' for key, value in env.items())
                        + f'@"{sys.executable}" -I -B "{script}" %*\n', encoding="utf-8")
    else:
        path = Path(directory) / name
        exports = "".join(f"export {key}={shlex.quote(str(value))}\n" for key, value in env.items())
        path.write_text(f'#!/bin/sh\n{exports}exec {shlex.quote(sys.executable)} -I -B {shlex.quote(str(script))} "$@"\n',
                        encoding="utf-8")
        path.chmod(0o755)
    return shutil.which(name, path=str(directory))


def exists(pid):
    """Whether process pid runs. On Windows os.kill(pid, 0) sends Ctrl-C instead of asking."""
    if os.name != "nt":
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        return True
    try:
        process = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
    except OSError:
        return False
    try:
        return _winapi.WaitForSingleObject(process, 0) == _winapi.WAIT_TIMEOUT
    finally:
        _winapi.CloseHandle(process)


def kill(pid):
    """Ends process pid at once, if it still runs."""
    try:
        os.kill(pid, signal.SIGTERM if os.name == "nt" else signal.SIGKILL)  # SIGTERM is TerminateProcess on Windows
    except OSError:
        if exists(pid):
            raise


def link_dir(link, target):
    """Makes link a link to the directory target: a symlink, on Windows a junction, which needs no privilege."""
    if os.name == "nt":
        _winapi.CreateJunction(str(target), str(link))
    else:
        os.symlink(target, link, target_is_directory=True)


def linked_file(link, target):
    """Whether link is now a symlink to the file target: this Windows account may not make one."""
    try:
        os.symlink(target, link)
    except OSError as error:
        if getattr(error, "winerror", None) != 1314:  # ERROR_PRIVILEGE_NOT_HELD
            raise
        return False
    return True


def link_file(case, link, target):
    """Makes link a symlink to the file target; skips the test where this Windows account may not make one."""
    if not linked_file(link, target):
        case.skipTest("this Windows account may not create symlinks")


def zip_said_utf8(path, files):
    """A ZIP at path of files {name: bytes} whose names are cp932 and are marked as UTF-8, as some Japanese archivers write them."""
    class Marked(zipfile.ZipInfo):
        def _encodeFilenameFlags(self): return self.filename.encode("cp932"), self.flag_bits | 0x800
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in files.items(): archive.writestr(Marked(name), data)
    return path


# For a test of what one file's mode, owner or type (a FIFO) does.
needs_modes = unittest.skipIf(os.name == "nt", "Windows has no file modes, uids or FIFOs: the state directory's access list covers its files")


def _windows_dacl(path):
    """(the SDDL trustee of the current user, the ACEs of path's DACL as SDDL fields)."""
    import ctypes
    from ctypes import wintypes
    from infra.platform.windows import _user_sid
    advapi, kernel = ctypes.WinDLL("advapi32", use_last_error=True), ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.LocalFree.argtypes = (ctypes.c_void_p,)

    def aces(descriptor):
        text = ctypes.c_void_p()
        if not advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor, 1, 4, ctypes.byref(text), None):  # SDDL_REVISION_1, DACL_SECURITY_INFORMATION
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            return [ace.split(";") for ace in re.findall(r"\(([^)]*)\)", ctypes.wstring_at(text))]
        finally:
            kernel.LocalFree(text)
    size = wintypes.DWORD()
    advapi.GetFileSecurityW(str(path), 4, None, 0, ctypes.byref(size))
    descriptor = ctypes.create_string_buffer(size.value)
    if not advapi.GetFileSecurityW(str(path), 4, descriptor, size, ctypes.byref(size)):
        raise ctypes.WinError(ctypes.get_last_error())
    # SDDL writes a well-known account by its short name, so the user's SID takes the same way.
    mine = ctypes.c_void_p()
    if not advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(f"D:(A;;FA;;;{_user_sid()})", 1, ctypes.byref(mine), None):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return aces(mine)[0][5], aces(descriptor)
    finally:
        kernel.LocalFree(mine)


def access(path):
    """Who may open path, to compare: its mode, on Windows its access list."""
    return _windows_dacl(path) if os.name == "nt" else stat.S_IMODE(os.stat(path).st_mode)


def assert_private(case, path):
    """Only the current user may open path: mode 0600 (a directory 0700); on Windows, where a file takes the access list
    of its directory, a list with one entry, the current user's."""
    if os.name == "nt":
        user, aces = _windows_dacl(path)
        case.assertEqual([(ace[0], ace[2], ace[5]) for ace in aces], [("A", "FA", user)], path)
    else:
        case.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o700 if os.path.isdir(path) else 0o600, path)


def earlier(now, seconds):
    """`seconds` before now, less after midnight: the pages read one day."""
    today = time.localtime(now)
    return now - min(seconds, (today.tm_hour * 3600 + today.tm_min * 60 + today.tm_sec) / 2)


def add_session(log, title, requires=(), *, start=None, generation=None, agent=None, outcome=""):
    """A finished record of a coding session as the work log keeps one; its id, None when a delete has passed generation."""
    start = earlier(time.time(), 600) if start is None else start
    ident = log.add_segment("agent_session", title, start, start + 600, input_sha256=title, requires=requires, sources=[],
                            agent=agent, generation=generation)
    if ident is not None:
        log.complete_segment(ident, {"title": title, "outcome": outcome, "next_steps": []}, generation=generation)
    return ident


def lock_fact(memory, fact_id):
    """The lock an earlier version's memory page set."""
    memory.set_quiet(fact_id, False)
    memory.db.execute("UPDATE fact_marks SET locked = 1 WHERE fact_id = ?", (fact_id,))
    memory.db.commit()


def add_episode(episodes, start, end, title, description="", projects=(), requires=(), apps=(), hosts=(), titles=(),
                run_id=None):
    """An episode row as the memory pipeline commits one (version 3); its id. projects: {"subject", ...} each, a thread
    of the row with requires."""
    from personal.episodes import _body
    threads = [{**p, "requires": sorted(requires), "scope_ids": [], "topic": p["subject"], "session": p["subject"],
                "status": "unknown", "progress": p.get("outcome") or p.get("goal") or "", "blocked": False}
               for p in projects]
    dump = lambda value: json.dumps(list(value), ensure_ascii=False)  # noqa: E731
    row = {"start": start, "end": end, "title": title, "description": description, "threads": dump(threads),
           "open_questions": dump(q for p in projects for q in p.get("unresolved", [])), "apps": dump(apps),
           "hosts": dump(hosts), "created_at": episodes.clock(), "titles": dump(titles),
           "typed": int("typed_text" in requires), "presence": "unknown", "user_actions": "[]", "agent_actions": "[]",
           "version": 3, "run_id": run_id, "edited": 0}
    with episodes.lock:
        ident = episodes.db.execute(f"INSERT INTO episodes ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                                    tuple(row.values())).lastrowid
        episodes.db.execute("INSERT INTO episodes_fts (rowid, body) VALUES (?, ?)",
                            (ident, _body(title, description, threads)))
        episodes.db.commit()
    return ident


def user_beat(beat):
    """AttentionStore.ingest's flat beat as the shell posts it to /user/coarse: what names a window goes in `window`."""
    window = {k: beat[k] for k in ("front", "mouse", "secure_input", "focus_window") if k in beat}
    return {**{k: v for k, v in beat.items() if k not in window}, "window": window}


def _as_sent(body, token, headers):
    """The bytes and the headers of a request as a client sends it."""
    raw = b"" if body is None else json.dumps(body).encode()
    return raw, {**({"Content-Type": "application/json"} if raw else {}), **({"Authorization": f"Bearer {token}"} if token else {}),
                 **(headers or {})}


def request(self, method, path, body=None, token=UI, headers=None):
    """A TestCase method: needs self.server, an AgentdServer serving on 127.0.0.1."""
    conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=HANG)
    raw, headers = _as_sent(body, token, headers)
    conn.request(method, path, body=raw or None, headers=headers)
    response = conn.getresponse()
    data = json.loads(response.read() or b"null")
    conn.close()
    return response.status, data


def fetch(server, method, path, body=None, token=True, headers=None):
    """(status, reply) of a request the server's Handler answers on this thread, without a socket; a reply that is no JSON
    comes as its bytes. token True: the server's UI token, None: none."""
    from api.handler import Handler
    raw, headers = _as_sent(body, server.ui_token if token is True else token, headers)
    headers = {"Host": "127.0.0.1", "Content-Length": len(raw), **headers}
    handler = Handler.__new__(Handler)
    handler.server, handler.request, handler.client_address = server, None, ("127.0.0.1", 0)
    handler.rfile = io.BytesIO((f"{method} {path} HTTP/1.1\r\n" + "".join(f"{name}: {value}\r\n" for name, value in headers.items())
                                + "\r\n").encode() + raw)
    handler.wfile = io.BytesIO()
    handler.handle_one_request()
    head, reply = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
    return int(head.split()[1]), json.loads(reply) if b"Content-Type: application/json" in head else reply


HEX32 = "0123456789abcdef0123456789abcdef"
SAMPLES = {  # one value per template parameter that every pattern using that name accepts
    "program": "my-bot",
    "bot_id": "0" * 32,
    "request_id": "0123456789ab",
    "session_id": "own:0123456789ab",
    "trace_id": "turn-1",
    "fact_id": "fact-1",
    "type": "view",
    "task_id": "task-1",
    "timed_id": "t-1",
    "episode_id": "42",
    "card_id": "01234567-89ab-cdef-0123-456789abcdef",
    "entry_id": HEX32,
    "conversation_id": HEX32,
    "run_id": "run-1",
    "job_id": HEX32,
    "work_id": HEX32,
    "interaction_id": HEX32,
    "source_id": "obs-" + HEX32,
    "brief_id": "daily-2026-12-22",
    "item_id": "hyp-1",
    "scope_id": "scope-1",
    "motion_id": "gm-0123456789abcdef",
    "clip_id": "clip-0123456789abcdef",
    "character_id": "aster",
    "sticker_id": "u_01020304",
    "model_id": "q8_0",
    "version": "v0",
    "token": HEX32,
    "plugin_id": "alice.translate",
    "action_id": "translate",
}


def concretise(template):
    return re.sub(r":([a-z_]+)", lambda m: SAMPLES[m.group(1)], template)


class FakeMouth:
    facts = ()

    def __init__(self, chunks, delay=0.0, error=None):
        self.chunks, self.delay, self.error, self.calls = chunks, delay, error, []
        self.max_turns = 8

    def stream(self, text, context):
        self.calls.append((text, context))
        for chunk in self.chunks:
            time.sleep(self.delay)
            yield chunk
        if self.error:
            raise self.error


class MouthReply:
    """The server's mouth double as a character agent's reply: the line streams the mouth, and what the line sets
    on its reply (dispatch_allowed) reaches the mouth. Its stream gets the context prepare assembled."""
    final_item_id, guide_actions = None, ()

    def __init__(self, mouth, text, material):
        self.__dict__.update(_mouth=mouth, _text=text, _material=material)

    def __getattr__(self, name):
        return getattr(self._mouth, name)

    def __setattr__(self, name, value):
        setattr(self._mouth, name, value)

    def stream(self):
        return self._mouth.stream(self._text, self._material)


class KernelLines:
    """A ready character agent whose turns stream the server's mouth double (MouthReply)."""
    jobs = on_configured = observations = worklog = workspace = _embodied = None  # no prewarm here, the plug-ins of the others off

    @property
    def store(self):
        return self.server.runs

    def retention(self):
        return None

    def follow_choices(self, choices):
        pass

    def asked_scope(self):
        return None

    def __init__(self, server):
        self.server = server
        self._lock, self.runtime, self._runtime_config = threading.RLock(), None, None  # a conversation switch closes these
        self._side_runtimes = {}  # line_id -> (cancel, runtime) of the side lines a stop waits for
        self.settings = SimpleNamespace(snapshot=lambda: {"backend": "pi", "provider": "", "background": None, "interactive_tools": True, "approval_mode": "auto",
                                                          "reply_language": "zh-Hans", "scope_id": None})
        ready = {"ready": True, "error": None, "backend": "pi"}
        self.engine = SimpleNamespace(
            route=lambda: ready, plan_config=lambda backend, wait=False: None,
            public=lambda discover=False, *, wait=True: {**ready, "routes": {"chat": ready, "background": ready}},
            capability=lambda route="chat": {"state": "unavailable", "reason": None}, mended=lambda: None)
        self.reply_language = ReplyLanguage()
        self.semantic = SimpleNamespace(reply=lambda: self.reply_language.current(self.settings.snapshot()["reply_language"]),
                                        recheck=lambda: None)  # no request under way
        self.interactions = SimpleNamespace(list=lambda: [], held=lambda: [])
        from tool_gateway.desktop import DesktopLeases
        self.tools = SimpleNamespace(desktop=DesktopLeases(lambda: None, lambda: None, lambda *args: None))

    def open_questions(self):
        return self.interactions.list()

    def knowledge(self):
        return SimpleNamespace(known=lambda: "")

    def restart_lines(self):
        pass  # no spare runtime

    def drop_waiting(self):
        pass  # it asks no question

    def stop_beside(self):
        pass  # nothing goes on after its reply

    def cancel_sides(self, events, reason):
        pass  # its lines end by themselves

    def refresh_presentation(self):
        pass

    def forget_facts(self, fact_ids):
        pass  # no background work here

    def end_waiting(self, conversation_id):
        pass

    def episode_shown(self, episode):
        return True

    def renew(self):
        pass

    def forget_thoughts(self):
        pass

    def forget_sessions(self):
        pass

    def busy(self):
        return False

    def working(self):
        return self.busy()

    def prepare(self, line_id, text, cancel, generation, source, trace, wait=None, refused=None, **options):
        """The line's material, else its context as the controller's own context(...) gives it; the kinds that
        context used are recorded as the controller records them."""
        used = []
        context = self.server.context(wait, refused, used)
        if wait is not None:  # as an engine that takes no pictures
            context += self.server.looked(wait, lambda: False, lambda: not cancel.is_set(), cancel.look_deadline)[1]
        self.server.mouth.window = [turn for _, turn in self.server.window()]
        cancel.kinds = {kind for kind, _ in used}
        return MouthReply(self.server.mouth, text, cancel.material or context)

    def delivered(self, line_id):
        pass

    def cancel(self, reason="turn_cancelled", *args, **kwargs):
        if reason == "turn_cancelled":
            abort = getattr(self.server.mouth, "cancel_active", None)
            if abort is not None:
                abort()
        return set()

    def close(self):
        pass


class Script:
    """What a ScriptedMouth streams: chunks, delay seconds before each, then stop_reason. calls: per
    stream, (text, context, the window it was sent). hold: an Event the chunks after the first wait for while the
    line is not cut, or None."""
    hold = None

    def __init__(self, chunks=(), delay=0.0, stop_reason="end_turn"):
        self.chunks, self.delay, self.stop_reason, self.calls = list(chunks), delay, stop_reason, []

    def past(self, index=-1):
        """The window the index-th stream was sent, then its text."""
        text, _, window = self.calls[index]
        return [m["content"] for turn in window for m in turn] + [text]


class ScriptedMouth(Mouth):
    """A Mouth (lore) whose stream plays a Script; window: the turns the line was prepared with.
    memory: a memory.Memory whose shared facts the line is given."""
    def __init__(self, script, memory=None, character=None, **options):
        super().__init__(**{**dev_character(character), **options})
        self.script, self.dispatch_allowed = script, lambda: True
        self.memory = memory

    @property
    def facts(self):
        return [] if self.memory is None else self.memory.visible(None)

    def stream(self, text, context):
        self.script.calls.append((text, context, self.window))
        reply = []
        for chunk in list(self.script.chunks):
            time.sleep(self.script.delay)
            while reply and self.script.hold is not None and not self.script.hold.wait(0.01) \
                    and self.dispatch_allowed():
                pass
            if not self.dispatch_allowed():
                return
            reply.append(chunk)
            yield chunk
        if self.script.stop_reason != "end_turn":
            raise RuntimeError(f"stop_reason={self.script.stop_reason}")


def speech_relay(*args, voice=("voice", "zh", None), **kwargs):
    """A SpeechRelay whose on-screen character speaks with voice: (TTS voice, language, package)."""
    from voice.speech import SpeechRelay
    relay = SpeechRelay(*args, **kwargs)
    relay.voice = lambda: voice
    return relay


class FakeRelay:
    """Records what the server asks: ("speak", turn_id, text) per clause sent to TTS, ("cancel", reason, immediate)."""
    language, epoch = "zh", "1"
    engine = SimpleNamespace(provider="gsv_api", wire_provider="gsv-api")  # names the voice; never asked

    def __init__(self):
        self.calls = []
        self.turns = {}  # utterance_id -> turn_id
        self.clauses = {}  # speech_id -> (utterance_id, clause index)
        self.emotions = []  # each clause's emotion marker, None for none

    def begin_utterance(self, turn_id, generation=None, trace_id=None, interrupt_policy="immediate"):
        utterance_id = f"u{len(self.turns) + 1}"
        self.turns[utterance_id] = turn_id
        return utterance_id

    def add_clause(self, utterance_id, text, text_language=None, *, emotion=None):
        self.calls.append(("speak", self.turns[utterance_id], text))
        self.emotions.append(emotion)
        speech_id = f"s{len(self.calls)}"
        self.clauses[speech_id] = (utterance_id, sum(u == utterance_id for u, _ in self.clauses.values()))
        return speech_id

    def clause_ref(self, speech_id):
        utterance_id, index = self.clauses[speech_id]
        return {"utterance_id": utterance_id, "clause_id": f"{utterance_id}.c{index}", "spoken_text_revision": 1}

    def end_utterance(self, utterance_id):
        pass

    def cancel_utterance(self, utterance_id):
        self.calls.append(("cancel", "client_cancel", True))

    def cancel(self, reason="client_cancel", immediate=False):
        self.calls.append(("cancel", reason, immediate))

    def close(self):
        return ()

    def release(self):
        pass

    def forget(self, turn_ids):
        pass

    def utterance(self, utterance_id):
        return ()

    def heard_utterance(self, utterance_id):
        return ""

    def was_cut(self, utterance_id):
        return False

    def utterance_of(self, speech_id):
        return self.clauses.get(speech_id, (None,))[0]

    def clause_of(self, speech_id):
        return None

    def interrupted(self):
        return self.interrupted_turn

    def busy(self):
        return self.playing

    interrupted_turn = None
    playing = False


class FakeProcess:
    """An own-session backend that only records; its turn ends when the test calls turn_ended."""
    untold = None

    def __init__(self, manager, session):
        self.manager, self.session, self.sent, self.interrupted, self.steerable = manager, session, [], 0, False
        self.approval, self.key = manager.approval(session), session.run.key

    def alive(self):
        return True

    def send(self, text):
        self.sent.append(text)
        self.session.native_id = self.session.native_id or f"native-{self.session.session_id}"
        self.manager.read(self.session, text)

    def steer(self, text):
        if self.steerable:
            self.sent.append(text)
            taken = Future()
            taken.set_result(None)
            return taken

    def interrupt(self):
        self.interrupted += 1

    def stop(self, timeout=0):
        pass


def trace_events(store):
    """Every event in store, oldest first, without its texts."""
    store.flush()
    with store.lock:
        return [_event(row) for row in store.db.execute(f"SELECT {EVENT} FROM trace_events ORDER BY id")]


def validate_stream(events):
    """Per-event errors plus the cross-event rules: unique event_id, seq rising per producer epoch,
    causation_id and parent_span_id pointing inside the stream."""
    errors, ids, spans, last_seq = [], set(), set(), {}
    good = []
    for i, e in enumerate(events):
        found = validate_event(e)
        errors += [f"line {i + 1}: {msg}" for msg in found]
        if not found:
            good.append((i, e))
            spans.add(e["span_id"])
    for i, e in good:
        if e["event_id"] in ids:
            errors.append(f"line {i + 1}: duplicate event_id {e['event_id']}")
        ids.add(e["event_id"])
        key = (e["producer"], e["producer_epoch"])
        if key in last_seq and e["seq"] <= last_seq[key]:
            errors.append(f"line {i + 1}: seq {e['seq']} of {key[0]}/{key[1]} is not above {last_seq[key]}")
        last_seq[key] = e["seq"]
        if e["causation_id"] is not None and e["causation_id"] not in ids:
            errors.append(f"line {i + 1}: causation_id {e['causation_id']} is not an earlier event")
        if e["parent_span_id"] is not None and e["parent_span_id"] not in spans:
            errors.append(f"line {i + 1}: parent_span_id {e['parent_span_id']} is no span in the stream")
    return errors


@contextmanager
def zone(name):
    old = os.environ.get('TZ')
    os.environ['TZ'] = name; time.tzset()
    try:
        yield
    finally:
        if old is None: os.environ.pop('TZ', None)
        else: os.environ['TZ'] = old
        time.tzset()


class Program:
    """A program on /integration/ws."""

    def __init__(self, case, server, token):
        from websockets.exceptions import ConnectionClosed
        from websockets.sync.client import connect
        self.case, self.told, self.answers, self.ids = case, [], {}, itertools.count(1)
        self.ws = case.enterContext(connect(f"ws://127.0.0.1:{server.server_port}/integration/ws", additional_headers={"Authorization": f"Bearer {token}"},
                                            proxy=None))

        def read():
            try:
                for frame in self.ws:
                    message = json.loads(frame)
                    if "id" in message:
                        self.answers[message["id"]] = message
                    else:
                        self.told.append((message["method"], message["params"]))
            except ConnectionClosed:
                pass
        self.reader = threading.Thread(target=read, daemon=True)
        self.reader.start()

    def tell(self, method, **params):
        self.ws.send(json.dumps({"jsonrpc": "2.0", "method": method, "params": params}))

    def send(self, ident, method, **params):
        self.ws.send(json.dumps({"jsonrpc": "2.0", "id": ident, "method": method, "params": params}))

    def ask(self, method, **params):
        ident = next(self.ids)
        self.send(ident, method, **params)
        return until(self.case, lambda: self.answers.get(ident))

    def heard(self, method):
        """The params of the first such event."""
        return until(self.case, lambda: next((params for name, params in self.told if name == method), None))

    def close(self):
        self.ws.close()

    def gone(self):
        self.reader.join(5)


def pdf_of(*pages):
    """A PDF with these pages, each a list of lines."""
    objects = [b'<</Type/Catalog/Pages 2 0 R>>',
               b'<</Type/Pages/Kids[%s]/Count %d>>' % (b' '.join(b'%d 0 R' % (3 + 2 * i) for i in range(len(pages))), len(pages))]
    for lines in pages:
        text = b'BT /F 1 Tf 1 TL 9 7990 Td ' + b''.join(b'(%s) Tj T* ' % line.encode() for line in lines) + b'ET'
        objects += [b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 8000]/Contents %d 0 R/Resources<</Font<</F <</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>>>'
                    % (len(objects) + 2), b'<</Length %d>>stream\n%s\nendstream' % (len(text), text)]
    return b'%PDF-1.4\n' + b''.join(b'%d 0 obj%s endobj\n' % (i, o) for i, o in enumerate(objects, 1)) + b'trailer<</Root 1 0 R>>'
