"""The Claude Code transcripts and Codex rollouts under their CLIs' own roots, tailed as hook-shaped events, and the
names /rename gave the sessions: Claude Code's custom-title records and Codex's session_index.jsonl in its home.

Only the hook-shaped payloads ClaudeLog and CodexLog build and those names (through title()) leave this module;
offsets, per-file state and the names live in memory only and go with stop()."""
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
from sessions.tail import TICK_S, Tailer

log = logging.getLogger(__name__)

ACTIVE_S = 300.0  # a file unchanged this long is stat'ed only by the directory scan again
MAPPERS = 64  # transcripts whose mapper state is kept, the latest used; an older one read again starts afresh
META_MAX = 1 << 20  # bytes of a rollout's first line read for its session_meta
INDEX = "session_index.jsonl"  # Codex's thread names, in its home


def roots():
    """(Claude Code's projects directory, Codex's sessions directory)."""
    return (os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude", "projects"),
            os.path.join(codex_home(), "sessions"))


def codex_home():
    return os.environ.get("CODEX_HOME") or "~/.codex"


class _FileTailer(Tailer):
    """A Tailer of the one file named pattern right in each root; nothing below a root is scanned."""

    def _scan(self, directory, fresh, found, listed, failed):
        path = os.path.join(directory, self._pattern)
        try:
            mode = os.lstat(path).st_mode
        except FileNotFoundError:  # a missing directory too: listed and empty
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
    """Calls on_event(event, payload) for each event the session logs gain while started.

    start() reads every file present then from its end, and the /rename names in it once its first new line comes;
    stop() forgets every offset and mapper state at once, and the polling thread ends within a tick."""

    def __init__(self, on_event, clock=time.monotonic, stat=os.stat, spawn=_thread, hides=lambda source, name: False):
        self._on_event = on_event
        self._hides = hides  # (source, name) -> whether the blacklist hides a session /rename gave that name
        self._clock, self._stat, self._spawn = clock, stat, spawn
        self._lock = threading.Lock()
        self._tailers = []
        self._claude, self._codex = OrderedDict(), OrderedDict()  # path -> ClaudeLog / CodexLog, latest used last
        self._titles = {}  # (source, session id) -> the name /rename gave it, kept only while titles_allowed()
        self._titles_allowed = lambda: False
        self._hidden = set()  # (source, session id) of the sessions hide() was called for
        self._found = []
        self._generation = 0
        self._threaded = False
        self._thread = None  # the polling thread spawn returned, if any
        self._stopped = threading.Event()

    @property
    def running(self):
        return bool(self._tailers)

    def title(self, source, session_id):
        """The name /rename gave source's session, as its log wrote it; None without one."""
        with self._lock:
            return self._titles.get((source, session_id))

    def forget_titles(self):
        """Forgets the /rename names; a session the blacklist hides by its name stays hidden."""
        with self._lock:
            for (source, session_id), name in self._titles.items():
                if self._hides(source, name):
                    self._hidden.add((source, session_id))
            self._titles = {}

    def hide(self, source, session_id):
        """Marks the session hidden until stop()."""
        with self._lock:
            self._hidden.add((source, session_id))

    def hidden(self, source, session_id):
        with self._lock:
            return (source, session_id) in self._hidden

    def start(self, titles_allowed):
        """titles_allowed(): whether a /rename name read now may be kept."""
        with self._lock:
            self._titles_allowed = titles_allowed
            if self._tailers:
                return
            claude, codex = roots()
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
            self._generation += 1
            self._stopped.set()

    def join(self, timeout):
        """After stop(): waits up to timeout for a poll still in flight to end."""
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
                tailer.poll_once()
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
            mapper = _keep(self._claude, path, ClaudeLog(agent_id_of(path)))
            if mapper.agent_id is None:  # a file first seen part way through: the names written before
                for earlier in _names(path, b'"custom-title"', custom_title):
                    self._named("claude", *earlier)
        named = custom_title(record)
        if named is not None and mapper.agent_id is None:
            self._named("claude", *named)
        self._found += [(normalize_claude(payload), payload) for payload in mapper.payloads(record)]

    def _codex_line(self, path, line):
        record = _parse(line)
        if record is None:
            return
        mapper = _latest(self._codex, path)
        first = mapper is None
        if first:
            mapper = _keep(self._codex, path, CodexLog())
            if record.get("type") != "session_meta":
                # A file first seen part way through: its session_meta is its first line.
                mapper.feed(_first_line(path))
        found = mapper.feed(record)
        if first and mapper.session_id is not None:  # the name the index gave its thread before the file was read
            for earlier in _names(os.path.join(os.path.expanduser(codex_home()), INDEX), b'"thread_name"', thread_name):
                if earlier[0] == mapper.session_id:
                    self._named("codex", *earlier)
        if not mapper.own:
            self._found += found

    def _index_line(self, path, line):
        named = thread_name(_parse(line))
        if named is not None:
            self._named("codex", *named)

    def _named(self, source, session_id, name):
        """Under the lock: a /rename name, kept only while titles_allowed(); without that, a session the blacklist hides
        by it is hidden all the same."""
        if self._titles_allowed():
            self._titles[(source, session_id)] = name
        elif self._hides(source, name):
            self._hidden.add((source, session_id))


def _latest(mappers, path):
    mapper = mappers.get(path)
    if mapper is not None:
        mappers.move_to_end(path)
    return mapper


def _keep(mappers, path, mapper):
    mappers[path] = mapper
    if len(mappers) > MAPPERS:
        mappers.popitem(last=False)
    return mapper


def _parse(line):
    try:
        record = json.loads(line)
    except ValueError:
        return None
    return record if isinstance(record, dict) else None


def _names(path, marker, parse):
    """parse(record) of each line of path that holds marker and parses to a name, in file order."""
    found = []
    try:
        with os.fdopen(open_private_file(path, os.O_RDONLY), "rb") as stream:
            for line in stream:
                named = parse(_parse(line)) if marker in line else None
                if named is not None:
                    found.append(named)
    except OSError:
        pass
    return found


def _first_line(path):
    try:
        with os.fdopen(open_private_file(path, os.O_RDONLY), "rb") as stream:
            return _parse(stream.readline(META_MAX))
    except OSError:
        return None
