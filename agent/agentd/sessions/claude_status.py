import json
import logging
import subprocess
import threading

from character_agent.harness.transport import without_own_env
from character_agent.services.coding_sessions import coding_sessions
from infra import platform
from sessions.events import _origin
from sessions.logs import SessionLogs

log = logging.getLogger(__name__)
POLL_S = 5.0


def _statuses(program, asked):
    if not program:
        raise FileNotFoundError("Claude Code not found")
    result = platform.run_tree(platform.cli_command([program, "agents", "--json"]), timeout=10,
                               stdin=subprocess.DEVNULL, env=without_own_env(), encoding="utf-8")
    result.check_returncode()
    rows = json.loads(result.stdout)
    if not isinstance(rows, list):
        raise ValueError("expected a JSON array")
    answers = {}
    for row in rows:
        ident, status = row.get("sessionId"), row.get("status")  # no status: its process is gone
        if ident not in asked or status is None:
            continue
        if status == "waiting":
            reason = row.get("waitingFor") or ""
            status = "awaiting_approval" if "permission" in reason or "sandbox" in reason else "awaiting_input"
        kind = row.get("kind") or ""
        if "desktop" in kind.lower() or "desktop" in (row.get("program") or "").lower():
            kind = "desktop"
        else:
            kind = "unknown" if kind == "interactive" else "terminal"
        origin = _origin({"kind": kind, "pid": row.get("pid")})
        answers[ident] = status, origin if origin["pid"] else None
    return answers


class ClientLogs(SessionLogs):
    def __init__(self, server, on_event):
        super().__init__(on_event)
        self.server = server
        self._status_thread = None

    def start(self, on_title, on_stop):
        super().start(on_title, on_stop)
        self._status_thread = threading.Thread(target=self._poll_status, args=(self._tailers,),
                                               name="claude-status", daemon=True)
        self._status_thread.start()

    def stop(self):
        try:
            super().stop()
        finally:
            self.knows_open = False
            if self.server.registry.observe_claude({}, {}):
                self.server.presence_feed.poke()

    def join(self, timeout):
        super().join(timeout)
        if self._status_thread is not None:
            self._status_thread.join(timeout)

    def _poll_status(self, tailers):
        server = self.server

        def active():
            return self._tailers is tailers and not server.closing

        # Those she kept may be open since before agentd started, with nothing new in their logs.
        kept = {row["session"]: row for row in coding_sessions(server).values() if row["agent"] == "claude" and row["live"] is None}
        while active():
            manager = server.sessions
            asked = server.registry.claude_sessions(manager.native_ids() if manager else {})
            answers = {}
            if asked or kept:
                try:
                    program = server.character_agent.engine.program("claude")
                    if not active():
                        return
                    answers = _statuses(program, asked.keys() | kept.keys())
                except (OSError, subprocess.SubprocessError, ValueError) as error:
                    if not active():
                        return
                    log.info("stopped reading Claude Code status (%s)", error)
                    answers = None
            with server.registry.cv:
                if not active():
                    return
                self.knows_open = answers is not None
                for ident in kept.keys() & (answers or {}).keys():
                    if session := server.registry.reopen(("claude", ident), kept[ident]["cwd"], kept[ident]["at"]):
                        asked[ident] = session, session.revision
                changed = server.registry.observe_claude(asked, answers or {})
                kept = {}
            if changed:
                server.presence_feed.poke()
            if answers is None or self._stopped.wait(POLL_S):
                return
