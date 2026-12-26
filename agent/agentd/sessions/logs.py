"""Offsets, per-file state and the names live in memory only and go with stop()."""
from collections import OrderedDict
import json
import logging
import os
from stat import S_ISREG
import threading
import time

from infra.platform import open_private_file
from sessions.claude_log import ClaudeLog, agent_id_of, custom_title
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


class _FileTailer(Tailer):
    def _scan(self, directory, fresh, found, listed, failed):
        path = os.path.join(directory, self._pattern)
        try:
            mode = os.lstat(path).st_mode
        except FileNotFoundError:
            listed.add(directory)
            return
        except OSError:
            failed.add(directory)
            return
        listed.add(directory)
        if S_ISREG(mode):
            found[path] = fresh or self._appeared(directory, path)


def _thread(target):
    thread = threading.Thread(target=target, name="session-logs", daemon=True)
    thread.start()
    return thread


class SessionLogs:
    def __init__(self, on_event, clock=time.monotonic, stat=os.stat, spawn=_thread):
        self._on_event = on_event
        self._clock, self._stat, self._spawn = clock, stat, spawn
        self._lock = threading.Lock()
        self._tailers = []
        self._claude, self._codex = OrderedDict(), OrderedDict()
        self._new_codex = set()
        self._titles = {}
        self._hidden = set()
        self._found = []
        self._generation = 0
        self._threaded = False
        self._thread = None
        self._stopped = threading.Event()

    @property
    def running(self):
        return bool(self._tailers)

    def title(self, source, session_id):
        with self._lock:
            return self._titles.get((source, session_id))

    def hide(self, source, session_id):
        with self._lock:
            self._hidden.add((source, session_id))

    def hidden(self, source, session_id):
        with self._lock:
            return (source, session_id) in self._hidden

    def start(self):
        with self._lock:
            if self._tailers:
                return
            claude = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude", "projects")
            codex = os.path.join(codex_home(), "sessions")
            self._tailers = [Tailer([claude], "*.jsonl", ACTIVE_S, self._claude_line, self._clock, self._stat),
                             Tailer([codex], "rollout-*.jsonl", ACTIVE_S, self._codex_line, self._clock, self._stat),
                             _FileTailer([codex_home()], INDEX, ACTIVE_S, self._index_line, self._clock, self._stat)]
            self._generation += 1
            self._stopped.clear()
            if not self._threaded:
                self._threaded = True
                self._thread = self._spawn(self._run)

    def stop(self):
        with self._lock:
            for tailer in self._tailers:
                tailer.stop()
            self._tailers, self._claude, self._codex, self._titles, self._hidden = [], OrderedDict(), OrderedDict(), {}, set()
            self._new_codex.clear()
            self._found.clear()
            self._generation += 1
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
            generation, self._found = self._generation, []
            for tailer in self._tailers:
                try:
                    tailer.poll_once()
                finally:
                    # Load earlier titles before the index tailer applies renames, even if a later rollout failed.
                    if self._new_codex:
                        opened, self._new_codex = self._new_codex, set()
                        index = os.path.join(os.path.expanduser(codex_home()), INDEX)
                        for ident, title in _names(index, b'"thread_name"', thread_name):
                            if ident in opened:
                                self._titles["codex", ident] = title
            found, self._found = self._found, []
        # The registry drops an event older than its session's last: a sub-agent's file may be read after its parent's.
        found.sort(key=lambda item: item[0].ts)
        for event, payload in found:
            with self._lock:
                if generation != self._generation:
                    return
            self._on_event(event, payload)

    def _claude_line(self, path, line):
        record = _parse(line)
        if record is None:
            return
        mapper = _latest(self._claude, path)
        if mapper is None:
            mapper = ClaudeLog(agent_id_of(path))
            remember(self._claude, path, mapper, MAPPERS)
            if mapper.agent_id is None:
                for ident, title in _names(path, b'"custom-title"', custom_title):
                    self._titles["claude", ident] = title
        named = custom_title(record)
        if named is not None and mapper.agent_id is None:
            self._titles["claude", named[0]] = named[1]
        self._found += [(normalize_claude(payload), payload) for payload in mapper.payloads(record)]

    def _codex_line(self, path, line):
        record = _parse(line)
        if record is None:
            return
        mapper = _latest(self._codex, path)
        first = mapper is None
        if first:
            mapper = CodexLog()
            remember(self._codex, path, mapper, MAPPERS)
            if record.get("type") != "session_meta":
                mapper.feed(_first_line(path))
        found = mapper.feed(record)
        if first and isinstance(mapper.session_id, str):
            self._new_codex.add(mapper.session_id)
        if not mapper.own:
            self._found += found

    def _index_line(self, path, line):
        named = thread_name(_parse(line))
        if named is not None:
            self._titles["codex", named[0]] = named[1]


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


def _names(path, marker, parse):
    try:
        with os.fdopen(open_private_file(path, os.O_RDONLY), "rb") as stream:
            for line in stream:
                if marker in line and (named := parse(_parse(line))) is not None:
                    yield named
    except OSError:
        pass


def _first_line(path):
    try:
        with os.fdopen(open_private_file(path, os.O_RDONLY), "rb") as stream:
            return _parse(stream.readline(META_MAX))
    except OSError:
        return None
