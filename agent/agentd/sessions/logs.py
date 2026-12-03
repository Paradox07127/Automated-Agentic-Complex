"""The Claude Code transcripts and Codex rollouts under their CLIs' own roots, tailed as hook-shaped events, and the
names /rename gave the sessions: Claude Code's custom-title records and Codex's session_index.jsonl in its home.

Only the hook-shaped payloads ClaudeLog and CodexLog build and those names (through title()) leave this module;
offsets, per-file state and the names live in memory only and go with stop()."""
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
META_MAX = 1 << 20  # bytes of a rollout's first line read for its session_meta
INDEX = "session_index.jsonl"  # Codex's thread names, in its home
# The hook events the logs give; while the tailer runs, an observe-only hook of one of these is dropped.
LOGGED = {"claude": frozenset({"UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop",
                               "SubagentStop", "PostCompact"}),
          "codex": frozenset({"UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PostCompact", "Interrupt"})}


def roots():
    """(Claude Code's projects directory, Codex's sessions directory)."""
    return (os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude", "projects"),
            os.path.join(codex_home(), "sessions"))


def codex_home():
    return os.environ.get("CODEX_HOME") or "~/.codex"


class _FileTailer(Tailer):
    """A Tailer of the one file named pattern right in each root; nothing below a root is scanned."""

    def _scan(self, directory, found):
        path = os.path.join(directory, self._pattern)
        try:
            if S_ISREG(os.lstat(path).st_mode):
                found.add(path)
        except OSError:
            pass


def _thread(target):
    threading.Thread(target=target, name="session-logs", daemon=True).start()


class SessionLogs:
    """Calls on_event(event, payload) for each event the session logs gain while started.

    start() reads every file present then from its end; stop() forgets every offset and mapper state at once,
    and the polling thread ends within a tick."""

    def __init__(self, on_event, clock=time.monotonic, stat=os.stat, spawn=_thread):
        self._on_event = on_event
        self._clock, self._stat, self._spawn = clock, stat, spawn
        self._lock = threading.Lock()
        self._tailers = []
        self._claude, self._codex = {}, {}  # path -> ClaudeLog / CodexLog
        self._titles = {}  # (source, session id) -> the name /rename gave it
        self._found = []
        self._generation = 0
        self._threaded = False
        self._stopped = threading.Event()

    @property
    def running(self):
        return bool(self._tailers)

    def provides(self, source, hook_event_name):
        """True when the running tailer gives source's hook event of that name."""
        return self.running and hook_event_name in LOGGED.get(source, ())

    def title(self, source, session_id):
        """The name /rename gave source's session, as its log wrote it; None without one."""
        with self._lock:
            return self._titles.get((source, session_id))

    def start(self):
        with self._lock:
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
                self._spawn(self._run)

    def stop(self):
        with self._lock:
            for tailer in self._tailers:
                tailer.stop()
            self._tailers, self._claude, self._codex, self._titles = [], {}, {}, {}
            self._generation += 1
            self._stopped.set()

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
        for event, payload in found:
            with self._lock:
                if generation != self._generation:
                    return
            self._on_event(event, payload)

    def _claude_line(self, path, line):
        record = _parse(line)
        if record is None:
            return
        mapper = self._claude.get(path)
        if mapper is None:
            mapper = self._claude[path] = ClaudeLog(agent_id_of(path))
        named = custom_title(record)
        if named is not None and mapper.agent_id is None:
            self._titles[("claude", named[0])] = named[1]
        self._found += [(normalize_claude(payload), payload) for payload in mapper.payloads(record)]

    def _codex_line(self, path, line):
        record = _parse(line)
        if record is None:
            return
        mapper = self._codex.get(path)
        if mapper is None:
            mapper = self._codex[path] = CodexLog()
            if record.get("type") != "session_meta":
                # A file first seen part way through: its session_meta is its first line.
                mapper.feed(_first_line(path))
        found = mapper.feed(record)
        if not mapper.own:
            self._found += found

    def _index_line(self, path, line):
        named = thread_name(_parse(line))
        if named is not None:
            self._titles[("codex", named[0])] = named[1]


def _parse(line):
    try:
        record = json.loads(line)
    except ValueError:
        return None
    return record if isinstance(record, dict) else None


def _first_line(path):
    try:
        with os.fdopen(open_private_file(path, os.O_RDONLY), "rb") as stream:
            return _parse(stream.readline(META_MAX))
    except OSError:
        return None
