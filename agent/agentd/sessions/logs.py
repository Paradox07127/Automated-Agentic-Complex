"""Offsets, per-file state and the names live in memory only and go with stop(); what hides a session, with forget_hidden()."""
from collections import OrderedDict
import json
import logging
import os
from stat import S_ISREG
import threading
import time

from infra.platform import open_private_file
from sessions.claude_log import ClaudeLog, agent_id_of, named
from sessions.codex_log import CodexLog, thread_name
from sessions.events import normalize_claude
from sessions.registry import remember
from sessions.tail import TICK_S, Tailer

log = logging.getLogger(__name__)

ACTIVE_S = 300.0  # a file unchanged this long is stat'ed only by the directory scan again
MAPPERS = 64
META_MAX = 1 << 20  # bytes of a rollout's first line read for its session_meta
INDEX = "session_index.jsonl"


def codex_home():
    return os.environ.get("CODEX_HOME") or "~/.codex"


def claude_projects():
    return os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude", "projects")


class _FileTailer(Tailer):
    def _list(self, directory):
        path = os.path.join(directory, self._pattern)
        return [], [path] if S_ISREG(os.lstat(path).st_mode) else []


def _thread(target):
    thread = threading.Thread(target=target, name="session-logs", daemon=True)
    thread.start()
    return thread


class SessionLogs:
    def __init__(self, on_event, clock=time.monotonic, stat=os.stat, spawn=_thread):
        self._on_event = on_event
        self.knows_open = False  # whether Claude Code tells which of its sessions are open
        self._clock, self._stat, self._spawn = clock, stat, spawn
        self._lock = threading.Lock()
        self._tailers = []
        self._claude, self._codex = OrderedDict(), OrderedDict()
        self._new_codex = set()
        self._titles = {}
        self._custom = set()  # a user-given Claude name takes precedence over an automatic one
        self._previous = {}  # every name it had; a pause keeps them, so one an exclusion names stays hidden after it
        self._renamed = set()
        self._hidden = set()
        self.on_hide = None
        self._found = []
        self._threaded = False
        self._thread = None
        self._stopped = threading.Event()

    @property
    def running(self):
        return bool(self._tailers)

    def title(self, source, session_id):
        with self._lock:
            return self._titles.get((source, session_id))

    def previous_titles(self, source, session_id):
        with self._lock:
            return tuple(self._previous.get((source, session_id), ()))

    def hide(self, source, session_id):
        with self._lock:
            self._hidden.add((source, session_id))
        if self.on_hide:
            self.on_hide((source, session_id))

    def hidden(self, source, session_id):
        with self._lock:
            return (source, session_id) in self._hidden

    def forget_hidden(self):
        with self._lock:
            self._hidden.clear()
            self._previous.clear()

    def start(self, on_title, on_stop):
        with self._lock:
            if self._tailers:
                return
            if not self._threaded:
                self._thread = self._spawn(self._run)
                self._threaded = True
            self._on_title, self._on_stop = on_title, on_stop
            codex = os.path.join(codex_home(), "sessions")
            self._tailers = [Tailer([claude_projects()], "*.jsonl", ACTIVE_S, self._claude_line, self._clock, self._stat),
                             Tailer([codex], "rollout-*.jsonl", ACTIVE_S, self._codex_line, self._clock, self._stat),
                             _FileTailer([codex_home()], INDEX, ACTIVE_S, self._index_line, self._clock, self._stat)]
            self._stopped.clear()

    def stop(self):
        if not self.running:
            return
        try:
            self._on_stop()
        finally:
            with self._lock:
                for key, name in self._titles.items():
                    self._previous.setdefault(key, set()).add(name)
                self._tailers, self._claude, self._codex, self._titles = [], OrderedDict(), OrderedDict(), {}
                self._custom.clear()
                self._renamed.clear()
                self._new_codex.clear()
                self._stopped.set()

    def join(self, timeout):
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout)

    def _run(self):
        while True:
            with self._lock:
                if not self._tailers:
                    self._threaded = False
                    return
            try:
                self.poll_once()
            except Exception:
                log.exception("session log poll failed")
            self._stopped.wait(TICK_S)

    def poll_once(self):
        with self._lock:
            tailers, self._found = self._tailers, []
            for tailer in tailers:
                try:
                    tailer.poll_once()
                finally:
                    # Load earlier titles before the index tailer applies renames, even if a later rollout failed.
                    if self._new_codex:
                        opened, self._new_codex = self._new_codex, set()
                        index = os.path.join(os.path.expanduser(codex_home()), INDEX)
                        for ident, title in _names(index, (b'"thread_name"',), thread_name):
                            if ident in opened:
                                self._name(ident, "thread_name", title)
            found, self._found = self._found, []
            renamed, self._renamed = self._renamed, set()
        # The registry drops an event older than its session's last: a sub-agent's file may be read after its parent's.
        found.sort(key=lambda item: item[0].ts)
        for event, payload in found:
            with self._lock:
                if tailers is not self._tailers:
                    return
            try:
                self._on_event(event, payload)
            except Exception:
                log.exception("a step of a coding session was not taken")
        for key in renamed:
            if tailers is not self._tailers:
                return
            self._on_title(key)

    def _claude_line(self, path, line):
        record = _parse(line)
        if record is None:
            return
        mapper = _latest(self._claude, path)
        if mapper is None:
            mapper = ClaudeLog(agent_id_of(path))
            remember(self._claude, path, mapper, MAPPERS)
            if mapper.agent_id is None:
                for found in _names(path, (b'"custom-title"', b'"ai-title"'), named):
                    self._name(*found)
        found = named(record)
        if found is not None and mapper.agent_id is None:
            self._name(*found)
        self._found += [(normalize_claude(payload), payload) for payload in mapper.payloads(record)]

    def _name(self, ident, kind, name):
        key = ("codex" if kind == "thread_name" else "claude", ident)
        if kind == "custom-title":
            self._custom.add(ident)
        if kind == "ai-title" and ident in self._custom:
            return
        old = self._titles.get(key)
        if old == name:
            return
        if old:
            self._previous.setdefault(key, set()).add(old)
        self._titles[key] = name
        self._renamed.add(key)

    def _codex_line(self, path, line):
        record = _parse(line)
        if record is None:
            return
        mapper = _latest(self._codex, path)
        first = mapper is None
        if first:
            mapper = CodexLog()
            if record.get("type") != "session_meta":
                mapper.feed(_first_line(path))
        found = mapper.feed(record)
        if first and isinstance(mapper.session_id, str):  # else the first line is read again with the next one
            remember(self._codex, path, mapper, MAPPERS)
            if not mapper.own:
                self._new_codex.add(mapper.session_id)
        if not mapper.own:
            self._found += found

    def _index_line(self, path, line):
        named = thread_name(_parse(line))
        if named is not None:
            self._name(named[0], "thread_name", named[1])


def _latest(mappers, path):
    mapper = mappers.get(path)
    if mapper is not None:
        mappers.move_to_end(path)
    return mapper


def _parse(line):
    try:
        record = json.loads(line)
    except ValueError:
        return None
    return record if isinstance(record, dict) else None


def _names(path, markers, parse):
    try:
        with os.fdopen(open_private_file(path, os.O_RDONLY), "rb") as stream:
            for line in stream:
                if any(marker in line for marker in markers) and (found := parse(_parse(line))) is not None:
                    yield found
    except OSError:
        pass


def _first_line(path):
    try:
        with os.fdopen(open_private_file(path, os.O_RDONLY), "rb") as stream:
            return _parse(stream.readline(META_MAX))
    except OSError:
        return None
