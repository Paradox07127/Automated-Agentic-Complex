"""Shared test support: puts agentd on sys.path, builds the package files of the development library
($AGENTD_DEV_CATALOG) from their sources and sends JSON requests to a test case's live server."""
from contextlib import closing, contextmanager
import filecmp
import http.client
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

if os.name == "nt":
    import _winapi

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_library import SUFFIX, container  # noqa: E402
from infra.store import open_store  # noqa: E402
from traces.trace_format import validate_event  # noqa: E402
from traces.trace_store import EVENT, _event  # noqa: E402

UI = "ui-token"
# A ProactiveLog that keeps nothing, for the thoughts and signals a test builds without a store.
NO_LOG = SimpleNamespace(recent=lambda count: [], last=lambda kind: 0)
NO_SEMANTIC = SimpleNamespace(reply=lambda: None)  # a SemanticService whose reply language is the harness's
# Research A6: the only body keys a payload derived from an agent's session log may carry.
A6 = {"hook_event_name", "session_id", "tool_name", "prompt", "tool_input", "tool_response", "tool_output", "result",
      "last_assistant_message", "error_type", "error", "permission_suggestions", "session_title", "transcript_path",
      "agent_id", "turn_id", "prompt_id", "cwd", "notification_type", "agentd_origin", "agentd_started_at"}
# The development library: sources/<id>/ is each package's tree, packages/ the files built from them.
DEV_LIBRARY = Path(__file__).resolve().parent / "fixtures" / "characters"


def user(doing="other", typing=False, stage="normal", presence="present", hidden=False, **flags):
    """What a gate reads of UserNow.snapshot()."""
    return {"presence": presence, "doing": doing, "typing": typing, "stage": stage, "overrides": {"hidden": hidden},
            "flags": {"fullscreen": False, "user_speaking": False, **flags}}


def budget_store(case):
    """The store of a CaptureManager's picture budget, gone with the case."""
    tmp = tempfile.TemporaryDirectory()
    case.addCleanup(tmp.cleanup)
    db = open_store(Path(tmp.name) / "agentd.sqlite")
    case.addCleanup(db.close)
    return db


def give_stores(case, server, root=None):
    """The stores agentd always opens, in root (None: the server's state directory, else one gone with the case); returns the user store."""
    from daemon.start_storage import open_stores
    from personal.memory import Memory
    root = root or server.state_dir
    if root is None:
        tmp = tempfile.TemporaryDirectory()
        case.addCleanup(tmp.cleanup)
        root = tmp.name
    server.state_dir = Path(root)
    db = open_store(server.state_dir / "agentd.sqlite")
    server._read_blacklist = None  # a case may name another state directory later
    open_stores(server, db, Memory(db, lock=db.lock), server.stored_blacklist())
    server._read_blacklist = None
    for store in (server.trace, server.summaries, server.runs):
        store.retention = lambda: None  # a case's character agent need not know the setting
    for close in (db.close, server.activity_db.close, server.runs.close):
        case.addCleanup(close)
    return db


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
        server.timeline, server.summaries = timeline, timeline.summaries
    case.addCleanup(timeline.close)
    return timeline


def typed(ts, text="写一半", **fields):
    """One POST /context/timeline record of what the user typed in an editor."""
    return {"ts": ts, "kind": "text_input", "app": "Code", "bundle_id": "x.Code", "pid": 1, "window_id": 3,
            "window_title": "server.py", "url_host": None, "doc": "/w/server.py", "keys": None, "tree": None, "text": text,
            "target": {"role": "AXTextArea", "title": "编辑器"}, "value_len": 3, "shrink": 0, "edits": 1, **fields}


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
    character = repository.default() if character is None else character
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
    path.write_text(json.dumps(settings), encoding="utf-8")
    return ["--privacy-config", str(path)]


def serve_in_thread(server):
    """Starts server.serve_forever on a daemon thread and returns the thread; the short poll lets shutdown() return at once."""
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    return thread


HANG = 60.0  # s: a bound only a hang reaches; waits for work that ends on its own use it, not a guess of how long the work takes


class BreezeServer:
    """A breeze-server double on a loopback port, its routes under prefix. With a token every route answers 401 without
    it; GET /health answers health; POST /v1/voices registers its clip as voice v<n>; POST /v1/audio/speech answers 404
    for a voice_id it does not know, else streams pcm in HTTP chunks of the sizes in splits,
    then its last chunk. While hold is set the stream waits after each chunk until go. forget() drops every voice, as a
    restart does. requests lists each (method, path, Authorization header); voices each registration's (ref_text,
    clip bytes); speeches each speech request's fields."""

    def __init__(self, test, token=None, prefix="", pcm=b"\x01\x02" * 64, splits=None):
        import email
        import email.policy
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        self.prefix, self.pcm, self.splits = prefix, pcm, splits or [len(pcm)]
        self.health = {"status": "ok", "sample_rate": 24000, "loaded": True}
        self.requests, self.voices, self.speeches, self.known = [], [], [], set()
        self.hold, self.go = threading.Event(), threading.Event()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def answer(self, status, body):
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def route(self, method):
                """The path under prefix once the request may go on, None after an answer to it."""
                header = self.headers.get("Authorization")
                owner.requests.append((method, self.path, header))
                if token is not None and header != f"Bearer {token}":
                    return self.answer(401, {"error": "missing or invalid token"})
                if not self.path.startswith(owner.prefix):
                    return self.answer(404, {"error": "not found"})
                return self.path[len(owner.prefix):]

            def do_GET(self):
                route = self.route("GET")
                if route == "/health":
                    self.answer(200, owner.health)
                elif route is not None:
                    self.answer(404, {"error": "not found"})

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                route = self.route("POST")
                if route is None:
                    return
                message = email.message_from_bytes(f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode() + body,
                                                   policy=email.policy.HTTP)
                fields, files = {}, {}
                for part in message.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    if part.get_filename() is not None:
                        files[name] = part.get_payload(decode=True)
                    else:
                        fields[name] = part.get_payload(decode=True).decode("utf-8")
                if route == "/v1/voices":
                    owner.voices.append((fields["ref_text"], files["ref_audio"]))
                    owner.known.add(f"v{len(owner.voices)}")
                    return self.answer(200, {"id": f"v{len(owner.voices)}"})
                if route != "/v1/audio/speech":
                    return self.answer(404, {"error": "not found"})
                owner.speeches.append(fields)
                if fields["voice_id"] not in owner.known:
                    return self.answer(404, {"error": "unknown voice_id"})
                self.send_response(200)
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("X-Sample-Rate", "24000")
                self.send_header("X-Sample-Format", "s16le")
                self.end_headers()
                try:
                    at = 0
                    for size in owner.splits:
                        part = owner.pcm[at:at + size]
                        at += size
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                        self.wfile.flush()
                        if owner.hold.is_set():
                            owner.go.wait(10)
                    self.wfile.write(b"0\r\n\r\n")
                except OSError:
                    pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.handle_error = lambda request, address: None  # a client that leaves mid-stream
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}{prefix}"
        serve_in_thread(self.httpd)
        test.addCleanup(self.httpd.server_close)
        test.addCleanup(self.httpd.shutdown)
        test.addCleanup(self.go.set)

    def forget(self):
        self.known.clear()


def history_double(rows):
    """A History double whose rows end as the store's would: a row record() began, progress() and finish() update."""
    def record(**row):
        rows.append(row)
        return len(rows) - 1

    return SimpleNamespace(record=record, progress=lambda index, reply, raw_reply: None,
                           finish=lambda index, **row: rows[index].update(row), window=lambda *_: [],
                           conversations=SimpleNamespace(active=None))


def local(day, hour, minute=0):
    """Unix seconds of 2026-10-<day> hour:minute in the local time zone."""
    return time.mktime((2026, 10, day, hour, minute, 0, 0, 0, -1))


def model_services(server, root, db, lock=None):
    """The model settings and usage meter main() gives a server before its character agent."""
    from infra.secrets import MemorySecrets
    from models.model_backends import ModelSettings
    from models.usage import UsageMeter
    server.models, server.usage = ModelSettings(root, MemorySecrets()), UsageMeter(db, lock=lock or db.lock)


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


def settle(case, *names):
    """Waits until every thread named one of names has ended, so whatever it would still start has started."""
    for thread in threading.enumerate():
        if thread.name in names:
            thread.join(HANG)
            case.assertFalse(thread.is_alive(), thread.name)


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


def request(self, method, path, body=None, token=UI, timeout=5):
    """A TestCase method: needs self.server, an AgentdServer serving on 127.0.0.1."""
    conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=timeout)
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    raw = None if body is None else json.dumps(body).encode()
    conn.request(method, path, body=raw, headers=headers)
    response = conn.getresponse()
    data = json.loads(response.read() or b"null")
    conn.close()
    return response.status, data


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
