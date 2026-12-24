import asyncio
import concurrent.futures
import contextlib
import hashlib
import json
import logging
from pathlib import Path
import queue
import secrets
import sqlite3
import sys
import threading
import time

from sessions.danger import private
from sessions.events import approval_targets, command_text, fingerprint, tool_summary
from sessions.registry import APPS
from infra.tokens import write_secret
from tool_gateway.computer_use import ComputerUseError, SERVER_NAME, validate as validate_desktop
from tool_gateway import desktop
from tool_gateway.policy import POLICY, UNTIL_ANSWERED
from brain.egress import EgressPolicy
from brain.language import localized
from character_agent.harness.claude_runner import ASK_INSTEAD, PERMISSION_MODES, ClaudeCli, call_words, unchecked, user_message
from character_agent.harness.codex_client import DECLINED, POLICIES, AppServer, granted, handshake, refused
from character_agent.harness.runner import allowed_words, unchecked_words
from character_agent.harness.stdio import RpcError, RunnerFailure, on_loop
from character_agent.harness.transport import without_own_env

DETAIL_MAX = 4000
STDERR_TAIL = 2000  # bytes of stderr kept since the process's last turn ended
LINE_MAX = 200
TITLE_MAX = 80
LINES_KEPT = 500
IDLE_AFTER = 600.0  # seconds a process outlives its last turn
HOOK_EVENTS = ("UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
               "PermissionRequest", "Notification", "SubagentStop", "Stop", "StopFailure", "SessionEnd")
COLUMNS = ("session_id", "origin", "target", "cwd", "title", "native_id", "state", "last_line", "started_at",
           "updated_at", "mode", "seq")
MODES = ("read_only", "workspace_write")
# An ask rule outranks the allow rules of the user's and the checkout's settings.
CLAUDE_ASK = {"read_only": ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"], "workspace_write": []}
LIVE_STATES = ("thinking", "running_tool", "awaiting_approval")
TEXT = {
    "zh-Hans": {"turn_failed": "Codex 没能开始处理（{error}）", "start_failed": "{target} 启动失败（{error}）",
                "missing": "这台电脑上没有找到 {target}，装好它的命令行程序后再试",
                "dispatch_failed": "{target} 的任务失败了", "session_failed": "{target} 的会话出错了",
                "exited": "{target} 意外退出了（代码 {code}）", "dispatch_done": "{target} 做完了"},
    "en": {"turn_failed": "Codex could not start working on it ({error})", "start_failed": "{target} failed to start ({error})",
           "missing": "{target} was not found on this computer. Install its command line program, then try again",
           "dispatch_failed": "{target}'s task failed", "session_failed": "{target}'s session hit an error",
           "exited": "{target} exited unexpectedly (code {code})",
           "dispatch_done": "{target} finished the task"},
    "ja": {"turn_failed": "Codex が処理を開始できませんでした（{error}）", "start_failed": "{target} を起動できませんでした（{error}）",
           "missing": "このコンピューターに {target} が見つかりません。コマンドラインプログラムをインストールしてから、もう一度お試しください",
           "dispatch_failed": "{target} のタスクが失敗しました", "session_failed": "{target} のセッションでエラーが起きました",
           "exited": "{target} が予期せず終了しました（コード {code}）",
           "dispatch_done": "{target} の作業が終わりました"}}

log = logging.getLogger(__name__)


def real_argv(target, settings=None, resume=None, approval=None):
    """approval: see SessionManager.approval."""
    if target == "codex":
        return ["codex", "app-server"]
    return ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--permission-mode", PERMISSION_MODES[approval or "ask"], "--settings", settings] + (
        ["--resume", resume] if resume else [])


def installed_argv(program):
    def argv(target, *args, **options):
        return [program(target) or target, *real_argv(target, *args, **options)[1:]]
    return argv


def title_of(prompt):
    return prompt.strip().splitlines()[0][:TITLE_MAX]


class SessionRun:
    """SessionManager's lock protects phase and backend; cancellation stays latched: no late sender revives the turn."""

    def __init__(self):
        self.phase = "starting"
        self.cancelled = threading.Event()
        self.asked = set()  # the calls its engine's own check refused and the user was asked about
        self.started = threading.Event()
        self.backend = None

    def cancel(self):
        self.phase = "stopping"
        self.cancelled.set()


class SessionCancelled(Exception):
    pass


class OwnSession:
    def __init__(self, target, cwd, prompt, mode="read_only"):
        self.session_id = f"own:{secrets.token_hex(6)}"
        self.target, self.cwd, self.mode = target, cwd, mode
        self.title = title_of(prompt)
        self.seq = 0
        self.state, self.last_line, self.text = "idle", None, ""
        self.started_at = self.updated_at = time.time()
        self.busy, self.backend, self.native_id = False, None, None
        self.idle_since = time.monotonic()
        self.origin = None
        self.dispatch_turn = False
        self.run = None
        self.pinned, self.archived, self.revision = False, False, 1

    def to_dict(self):
        return {"session_id": self.session_id, "own": True, "target": self.target, "cwd": self.cwd,
                "title": self.title, "state": self.state, "last_line": self.last_line,
                "started_at": self.started_at, "updated_at": self.updated_at, "origin": None, "task_id": self.origin,
                "mode": self.mode,
                "pinned": self.pinned, "archived": self.archived, "revision": self.revision}


class Backend:
    """A session's CLI. What it says is handled in order on a thread of its own, as a line's store may wait and the engines'
    loop may not."""

    def __init__(self, manager, session):
        self.manager, self.session, run = manager, session, session.run
        self.messages = queue.SimpleQueue()
        self.exit_reported = False  # set under the manager lock once exited() reports this process's end
        self.approval = manager.approval(session)
        argv = manager.process_argv(session, manager.argv(session.target, str(manager.settings_paths[session.mode]),
                                                          session.native_id, approval=self.approval))
        self.client = self.connect(argv, without_own_env(), session.cwd, on_exit=lambda failure: self.messages.put(None),
                                   stderr_tail=STDERR_TAIL, line_limit=sys.maxsize)
        on_loop(self.client.start()).result()
        threading.Thread(target=self._read, daemon=True).start()
        with manager.lock:  # published before the protocol handshake, so stop can reach it
            current = manager.run_current(session, run)
            if current:
                run.backend = self
        if not current:
            self.stop(0)
            raise SessionCancelled()

    def finish(self, status, text, refused):
        """The end of the turn, or of what follows it: refused, {words for the engine: (tool, what its card says, its targets)}, are
        the calls the engine's own check did not let through. The user is asked about each once, and the turn goes on with the allowed.
        False: it ended."""
        run = self.session.run
        refused = {call: card for call, card in refused.items() if run and call not in run.asked} if status == "completed" else {}
        if not refused:
            self.manager.turn_ended(self.session, status, text, backend=self, run=run)
            return False
        run.asked.update(refused)

        def ask():
            allowed = [call for call, (tool, summary, targets) in refused.items()
                       if self.manager.ask(self.session, tool, summary, targets=targets, run=run) == "allow"]
            with self.manager.lock:
                if not self.manager.run_current(self.session, run):
                    return self.manager.turn_ended(self.session, "interrupted", None, backend=self, run=run)
                if allowed:
                    self.manager.progress(self.session, "thinking", None)
                    return self.send(allowed_words(allowed))
            self.manager.turn_ended(self.session, status, text, backend=self, run=run)
        threading.Thread(target=ask, daemon=True).start()
        return True

    def stderr_tail(self):
        return self.manager.egress.observed(bytes(self.client.stderr).decode("utf-8", "replace").strip())

    def alive(self):
        # A program it left behind may hold its output open.
        return self.client.closed is None and self.client.proc.returncode is None

    def _read(self):
        while (message := self.messages.get()) is not None:
            try:
                self.handle(message)
            except sqlite3.Error:
                log.exception("own session %s: transcript not stored", self.session.session_id)
                break
            except Exception:
                log.exception("own session %s: message not handled", self.session.session_id)
        self.stop(0)
        self.manager.exited(self.session, self)

    def stop(self, timeout=5.0):
        """Returns once its whole tree is gone; timeout: seconds it has to end by itself."""
        on_loop(self.client.disconnect(0, timeout)).result()


class ClaudeBackend(Backend):
    asks = False  # its auto mode has no check, so it runs in the mode that asks by its hook

    def connect(self, argv, env, cwd, **options):
        return ClaudeCli(argv, env, cwd, self.messages.put, **options)

    def send(self, text):
        on_loop(self.client.write(user_message(text)))

    def interrupt(self):
        on_loop(self.client.control({"subtype": "interrupt"}))

    def handle(self, event):
        kind = event.get("type")
        if kind == "system" and event.get("subtype") == "init":
            self.manager.set_native_id(self.session, event.get("session_id"))
        elif kind == "assistant":
            for block in event.get("message", {}).get("content", []):
                if block.get("type") == "text" and block.get("text"):
                    self.manager.add_line(self.session, "agent", block["text"])
                    self.manager.progress(self.session, "thinking", block["text"])
                elif block.get("type") == "tool_use":
                    self.manager.add_line(self.session, "tool",
                                          f"{block.get('name')}: {tool_summary(block.get('input'))}")
                    self.manager.progress(self.session, "running_tool", None)
        elif kind == "result":
            # An interrupted turn still reports subtype success; only terminal_reason tells them apart.
            if event.get("terminal_reason") == "aborted_streaming":
                status = "interrupted"
            else:
                status = "failed" if event.get("is_error") else "completed"
            denied = event.get("permission_denials") or () if self.approval == "auto" and not self.asks else ()
            with self.manager.lock:
                if unchecked(denied) and self.manager.run_current(self.session, self.session.run):
                    self.asks = True
                    on_loop(self.client.control(ASK_INSTEAD))
                    self.send(unchecked_words([call_words(call["tool_name"], call["tool_input"]) for call in denied]))
                    return
            self.finish(status, event.get("result"), {
                call_words(call["tool_name"], call["tool_input"]):
                    (call["tool_name"], tool_summary(call["tool_input"], call["tool_name"]), approval_targets(call["tool_name"], call["tool_input"]))
                for call in denied if not self.manager.broker.denied("claude", self.session.native_id, fingerprint(call["tool_input"]))})


class CodexBackend(Backend):
    def __init__(self, manager, session):
        self.turn_id = None  # under the manager lock, as ended
        self.ended = set()  # turns whose run was stopped before Codex named them
        self.changes, self.refused = {}, {}
        super().__init__(manager, session)
        try:
            # The name its rollouts are told from the user's own by (sessions/codex_log.py).
            on_loop(handshake(self.client, {"name": "agentd", "version": "1"}, experimental=False)).result()
            # A read-only session's approval policy and reviewer stay as the user's config.toml sets them.
            policy = POLICIES[self.approval] if self.approval else {"sandbox": "read-only"}
            if session.native_id:
                thread = self.request("thread/resume", {"threadId": session.native_id, **policy})
            else:
                thread = self.request("thread/start", {"cwd": session.cwd, **policy})
            manager.set_native_id(session, thread["thread"]["id"])
        except Exception:
            self.stop()
            raise

    def connect(self, argv, env, cwd, **options):
        return AppServer(argv, env, cwd, self._asked, on_notification=lambda *event: self.messages.put((*event, None)), **options)

    async def _asked(self, method, params):
        """Its reply waits for a card; the queue keeps it behind the item it is about."""
        reply = concurrent.futures.Future()
        self.messages.put((method, params, reply))
        return await asyncio.wrap_future(reply)

    def request(self, method, params):
        return on_loop(self.client.request(method, params)).result()

    def send(self, text):
        self.session.text, self.turn_id = "", None
        started = on_loop(self.client.request("turn/start", {"threadId": self.session.native_id,
                                                             "input": [{"type": "text", "text": text}]}))
        threading.Thread(target=self._started, args=(started, self.session.run), daemon=True).start()

    def _started(self, started, run):
        try:
            turn_id = started.result()["turn"]["id"]
        except RunnerFailure as error:
            if self.client.closed:
                return  # its end is told by exited()
            with self.manager.lock:
                if self.manager.run_current(self.session, run):
                    self.manager.error_line(self.session, self.manager.text("turn_failed", error=type(error).__name__))
                    self.manager.turn_ended(self.session, "failed", None, backend=self, run=run)
            if not isinstance(error, RpcError):
                self.stop(0)  # what it may still start would run unseen
            return
        with self.manager.lock:
            if self.manager.run_current(self.session, run):
                self.turn_id = turn_id
            elif run.cancelled.is_set() and run.phase == "idle":
                self.ended.add(turn_id)
                if self.turn_id == turn_id:
                    self.turn_id = None
                on_loop(self.client.interrupt(self.session.native_id, turn_id))

    def interrupt(self):
        if self.turn_id:
            on_loop(self.client.interrupt(self.session.native_id, self.turn_id))
        else:  # Codex has not named the turn, and may not for long
            self.manager.turn_ended(self.session, "interrupted", None, backend=self)

    def handle(self, message):
        method, params, reply = message
        if reply is not None:
            # The turn it was asked in: a card or an accept once that turn has ended would answer a stale request.
            threading.Thread(target=self._answer, args=(method, params, reply, self.session.run), daemon=True).start()
        elif action := refused(method, params):
            kind, text, files = action
            self.refused[text] = ({"execute": "command", "edit": "fileChange"}.get(kind, "permissions"), text, files or None)
        elif method == "turn/started":
            with self.manager.lock:
                if params["turn"]["id"] not in self.ended:
                    self.turn_id = params["turn"]["id"]
        elif method == "item/agentMessage/delta":
            self.session.text += params.get("delta", "")
            self.manager.progress(self.session, "thinking", self.session.text)
        elif method == "item/started" and params.get("item", {}).get("type") in ("commandExecution", "fileChange", "mcpToolCall"):
            item = params["item"]
            if item["type"] == "fileChange":
                self.changes[item.get("id")] = item.get("changes") or []
            self.manager.add_line(self.session, "tool", item.get("command") or
                                  (f"{item.get('server')}/{item.get('tool')}" if item["type"] == "mcpToolCall" else item["type"]))
            self.manager.progress(self.session, "running_tool", None)
        elif method == "item/completed" and params.get("item", {}).get("type") == "agentMessage":
            self.session.text = params["item"].get("text") or self.session.text
            if params["item"].get("text"):
                self.manager.add_line(self.session, "agent", params["item"]["text"])
        elif method == "turn/completed":
            if params["turn"].get("id") != self.turn_id:
                return
            self.changes.clear()
            self.turn_id = None
            status, turned_down = params["turn"].get("status"), self.refused
            self.refused = {}
            if not self.finish(status, self.session.text if status == "completed" else None, turned_down):
                # After the end, which keeps a later request of that turn from opening a card.
                self.manager.broker.cancel_session(self.session.target, self.session.session_id)

    def _answer(self, method, params, reply, run):
        reply.set_running_or_notify_cancel()
        try:
            answer = self._decision(method, params, run)
        except Exception:  # a request it cannot read is declined, never left unanswered
            log.exception("own session %s: approval request not answered", self.session.session_id)
            answer = None
        if answer is None and method not in DECLINED:
            reply.set_exception(RunnerFailure("not_answered"))
        else:
            reply.set_result(answer or DECLINED[method])

    def _decision(self, method, params, run):
        """The reply to one of Codex's requests, after a card if it can have one; None declines it."""
        if params.get("serverName") == SERVER_NAME:
            return self._desktop_form(params, run)
        accepted = granted(method, params)
        if accepted is None:
            return None
        scope = targets = None
        if method == "mcpServer/elicitation/request":
            tool = "elicitation"
            summary = "\n".join(str(params[key]) for key in ("serverName", "message", "url") if params.get(key))
        elif method == "item/permissions/requestApproval":
            tool, shown = "permissions", json.dumps(accepted["permissions"], ensure_ascii=False)
            if len(shown) > DETAIL_MAX:
                return None  # allowing it would grant what the card cannot show
            summary = "\n".join(filter(None, (shown, params.get("reason"))))
        elif method == "item/commandExecution/requestApproval":
            tool, command = "command", command_text(params)
            summary = command or params.get("command") or params.get("reason") or tool
            targets = None if command is None else [command]
        else:
            tool = "fileChange"
            # The request carries no change set; the item/started before it does.
            changes = self.changes.get(params.get("itemId"))
            summary = command_text(params) or params.get("reason") or tool
            if changes:
                if not all(isinstance(c, dict) and isinstance(c.get("path"), str) and isinstance(c.get("diff"), str)
                           and isinstance(c.get("kind"), dict) and isinstance(c["kind"].get("type"), str) for c in changes):
                    raise ValueError("malformed fileChange changes")
                summary = "\n\n".join(f"{c['kind']['type']} {c['path']}\n{c['diff']}" for c in changes)
                targets = [p for c in changes for p in (c["path"], c["kind"].get("move_path")) if isinstance(p, str)]
                # Without the change set the files cannot be judged, so the card stays single approval, as one that deletes, moves
                # or touches a secret.
                if all(c["kind"]["type"] != "delete" and not c["kind"].get("move_path") and not private(c["path"]) for c in changes):
                    scope = {"kind": "same_files", "detail": "\n".join(c["path"] for c in changes)}
        decision = self._card(run, tool, summary, session_scope=scope, targets=targets)
        if decision == "allow_session" and scope:
            return {"decision": "acceptForSession"}
        return accepted if decision == "allow" else None

    def _desktop_form(self, params, run):
        """Codex 0.163's generated approval form for one of our desktop tools; any other form is declined."""
        control, meta = self.manager.computer_control, params.get("_meta")
        if control is None or not isinstance(meta, dict) or params.get("threadId") != self.session.native_id \
                or params.get("mode") != "form" or meta.get("codex_approval_kind") != "mcp_tool_call" \
                or params.get("requestedSchema") != {"type": "object", "properties": {}}:
            return None
        tool_params, status = meta.get("tool_params"), {}
        if self.session.mode == "workspace_write" and isinstance(tool_params, dict):
            try:
                validate_desktop("desktop_act", tool_params)
                status = desktop.status(control, self.session.session_id)
            except (ComputerUseError, ValueError, TypeError):
                pass
        # With computer use on, the shell's executor decides: no second card for a well-formed desktop action.
        verdict = POLICY.desktop_elicitation(self.session.mode, status)
        self.manager.verdict(self.session, "desktop_act", verdict)
        if verdict.method == "native_panel":
            allowed = self._current(run)
        else:
            summary = str(params.get("message") or "Desktop tool request")
            if isinstance(tool_params, dict):
                summary += "\n" + json.dumps(tool_params, ensure_ascii=False)
            allowed = self._card(run, "desktop_control", summary) == "allow"
        return {"action": "accept", "content": {}} if allowed else None

    def _card(self, run, tool, summary, **card):
        """The user's decision; None without one, or once the request's turn is over."""
        decision = self.manager.ask(self.session, tool, summary, run=run, **card)
        if not self._current(run):
            return None
        self.manager.progress(self.session, "running_tool", None)
        return decision

    def _current(self, run):
        with self.manager.lock:
            return self.manager.run_current(self.session, run)


PERMISSION_TIMEOUT = 30 * 86400  # seconds Claude Code waits for the answer to an own session's card, which has no deadline


class SessionManager:
    def __init__(self, broker, announce, state_dir, hook_url, hook_token, *, store,
                 argv=real_argv, computer_control=None, reply_language=lambda: None, egress=None, approval_mode=lambda: "auto"):
        """reply_language() -> the reply language's code, or None for the Chinese text. approval_mode() -> the user's setting."""
        self.broker, self.announce, self.argv = broker, announce, argv
        self.reply_language, self.computer_control = reply_language, computer_control
        self.egress, self.approval_mode = egress or EgressPolicy(), approval_mode
        self.sessions, self.lock, self.store = {}, threading.RLock(), store
        self.tasks = None  # TaskLedger the dispatched sessions' tasks are in; None keeps no task rows
        self.on_change = lambda event: None
        self.on_codex_done = lambda session_id, cwd: None
        self.folder_mode = lambda folder: "workspace_write"  # what the user lets dispatched work do there now; None: nothing
        self.closed = False
        # Absolute: claude runs with the project as cwd, where a relative --settings would not resolve.
        self.state_dir = state_dir.resolve()
        self.settings_paths = {mode: self.state_dir / f"own-claude-settings-{mode}.json" for mode in MODES}
        hook = {"type": "http", "url": hook_url.rstrip("/") + "/hook/claude", "timeout": 3,
                "headers": {"Authorization": f"Bearer {hook_token}"}}
        hooks = {name: [{"hooks": [{**hook, "timeout": PERMISSION_TIMEOUT} if name == "PermissionRequest" else hook]}]
                 for name in HOOK_EVENTS}
        for mode, path in self.settings_paths.items():
            write_secret(path, json.dumps({"permissions": {"ask": CLAUDE_ASK[mode]}, "hooks": hooks}, indent=2))
        with store.lock:
            managed = {row[0]: row[1:] for row in store.execute(
                "SELECT session_id, pinned, archived, revision FROM session_management")}
            newest = dict(store.execute("SELECT session_id, MAX(seq) FROM own_session_lines GROUP BY session_id"))
            rows = store.execute(f"SELECT {', '.join(COLUMNS)} FROM own_sessions").fetchall()
        for row in rows:
            saved = dict(zip(COLUMNS, row))
            session = OwnSession(saved["target"], saved["cwd"], saved["title"])
            vars(session).update(saved)
            pinned, archived, session.revision = managed.get(session.session_id, (False, False, 1))
            session.pinned, session.archived = bool(pinned), bool(archived)
            session.seq = newest.get(session.session_id, session.seq)
            if session.state in LIVE_STATES:
                session.state = "error"
            self.sessions[session.session_id] = session
        self._drop_computer_configs()

    def approval(self, session):
        """What decides about its calls, one of settings.APPROVAL_MODES; None: a read-only session, which asks whatever the setting."""
        return None if session.mode == "read_only" else self.approval_mode()

    def _computer_config(self, session_id):
        name = hashlib.sha256(session_id.encode()).hexdigest()[:24]
        return self.state_dir / f"own-computer-mcp-{name}.json"

    def _drop_computer_configs(self):
        kept = {self._computer_config(session_id) for session_id in self.sessions}
        for path in self.state_dir.glob("own-computer-mcp-*.json"):
            if path not in kept:
                try:
                    path.unlink()
                except OSError as error:
                    log.warning("own session MCP config %s not deleted: %s", path.name, error)

    def process_argv(self, session, argv):
        if self.computer_control is None:
            return argv
        config = self.computer_control.server(session.session_id, session.mode)
        if session.target == "codex":
            # JSON strings/arrays are valid TOML values.
            table = "{command=" + json.dumps(config["command"]) + ",args=" + json.dumps(config["args"]) + \
                ',default_tools_approval_mode="writes",startup_timeout_sec=10,tool_timeout_sec=210}'
            return [*argv, "-c", f"mcp_servers.{SERVER_NAME}={table}"]
        path = self._computer_config(session.session_id)
        write_secret(path, json.dumps({"mcpServers": {SERVER_NAME: config}}))
        return [*argv, "--mcp-config", str(path)]

    def use_desktop(self, control):
        """The desktop tools of the sessions from now on; None ends what they do there."""
        if control is None:
            for session in list(self.sessions.values()):
                self.cancel_computer(session, "plugin_off")
        self.computer_control = control

    def cancel_computer(self, session, reason):
        if self.computer_control is not None:
            desktop.release_session(self.computer_control, session.session_id, reason)

    def save(self, session):
        # A deleted session may still report its end; its row stays deleted.
        if self.sessions.get(session.session_id) is not session:
            return
        with self.lock, self.store.lock:
            self.store.execute(f"INSERT OR REPLACE INTO own_sessions ({', '.join(COLUMNS)})"
                               f" VALUES ({', '.join('?' * len(COLUMNS))})",
                               tuple(getattr(session, column) for column in COLUMNS))
            self.store.execute("INSERT OR REPLACE INTO session_management VALUES(?,?,?,?)",
                               (session.session_id, session.pinned, session.archived, session.revision))
            self.store.commit()

    def manage(self, session_id, body, *, delete=False):
        with self.lock:
            session = self.sessions.get(session_id)
            if session is None: return 404, {"error": "unknown_session"}
            if body["expected_version"] != session.revision:
                return 409, {"error": "version_conflict"}
            if not delete and "title" in body and not 0 < len(body["title"].strip()) <= TITLE_MAX:
                return 400, {"error": "invalid_title"}
            if session.busy and (delete or body.get("archived")): return 409, {"error": "busy"}
            if not delete:
                session.title = body["title"].strip() if "title" in body else session.title
                session.pinned = body.get("pinned", session.pinned)
                session.archived = body.get("archived", session.archived)
                session.revision += 1
                self.save(session)
                return 200, session.to_dict()
            self.sessions.pop(session_id)
            backend, session.backend = session.backend, None
            with self.store.lock:
                for table in ("own_session_lines", "own_sessions", "session_management"):
                    self.store.execute(f"DELETE FROM {table} WHERE session_id=?", (session_id,))
                self.store.commit()
            self._drop_computer_configs()
        self.cancel_computer(session, "own_delete")
        self.cancel_cards(session)
        if backend is not None: backend.stop()
        return 200, {"deleted": True}

    def create(self, target, cwd, prompt, origin=None, mode="read_only"):
        session = OwnSession(target, cwd, prompt, mode)
        session.origin = origin
        with self.lock:
            refused = self._begin(session, prompt)
            if refused is None:
                self.sessions[session.session_id] = session
                self.save(session)
        if refused is None:
            self._turn(session, prompt)
        elif origin is not None:
            self.move_task(origin, "cancelled", result={"reason": "not_started"})
            raise RuntimeError(f"dispatched session not started: {refused}")
        return session

    def pass_on(self, session_id, text, run_id=None):
        """As message(), and "noted" for a session at work: it goes on with the words when this turn is done.
        run_id: the turn that said them."""
        return self.message(session_id, text, run_id, note=True)

    def message(self, session_id, text=None, run_id=None, *, note=False):
        """text None: only what was passed on meanwhile."""
        with self.lock:
            if self.closed:
                return "closed"
            session = self.sessions.get(session_id)
            if session is None: return "unknown"
            if session.archived: return "archived"
            if session.busy and not (note and self._tasked(session)):
                return "busy"
            if (refused := self._begin(session, text, run_id)) is not None:
                return refused
        return self._turn(session, text)

    def _tasked(self, session):
        return session.origin is not None and self.tasks is not None

    def _begin(self, session, text, run_id=None):
        """Under lock: None with the session's next turn begun, else why it was not. A dispatched session's words wait in its task
        until a turn sends them: none is lost with a turn that is stopped first."""
        if self.closed: return "closed"
        if self._tasked(session):
            if not self.tasks.open: return "plugin_off"
            if self.folder_mode(session.cwd) not in (session.mode, "workspace_write") and not self.tasks.once(session.origin):
                return "scope_revoked"
            if text is not None: self.tasks.add(session.origin, text, run_id)
            if session.busy: return "noted"
            if not self.tasks.words(session.origin): return "idle"
            if not session.dispatch_turn:
                session.dispatch_turn = self.move_task(session.origin, "running", session_id=session.session_id, result=None)
        session.busy, session.run = True, SessionRun()
        if session.backend is not None and not session.backend.alive():
            # A delayed reader-exit callback belongs to the old process, not this new turn.
            session.backend = None
        return None

    def _turn(self, session, text):
        run, backend, created = session.run, session.backend, False
        try:
            if backend is not None and backend.approval != self.approval(session):
                with self.lock:
                    session.backend = None
                backend.stop()
                backend = None
            if backend is None:
                backend = (ClaudeBackend if session.target == "claude" else CodexBackend)(self, session)
                created = True
            with self.lock:
                if not self.run_current(session, run):
                    raise SessionCancelled()
                if self._tasked(session) and not (text := "\n".join(self.tasks.words(session.origin))):
                    raise SessionCancelled()  # the user took them back meanwhile
                if not backend.alive():
                    raise RunnerFailure(backend.client.closed)  # exited() may have run while no session held it
                session.backend = run.backend = backend
                run.phase = "running"
                self.add_line(session, "user", text)
                self.progress(session, "thinking", None)
                backend.send(text)
                if self._tasked(session): self.tasks.sent(session.origin)
            return "started"
        except SessionCancelled:
            if created:
                backend.stop(0)
            self.turn_ended(session, "interrupted", None, run=run)
            return "interrupted"
        except Exception as e:
            tail = ""
            if created:
                with self.lock:  # its exit is this failure, ended here: exited() leaves a backend no session holds
                    if session.backend is backend:
                        session.backend = None
                    ours = not backend.exit_reported
                backend.stop(0)
                if ours:
                    tail = backend.stderr_tail()
                if tail:
                    log.warning("own session %s failed during start: %s", session.session_id, tail)
            with self.lock:
                if not self.run_current(session, run):
                    if session.run is run and not session.busy:
                        return "failed"
                    self.turn_ended(session, "interrupted", None, run=run)
                    return "interrupted"
                session.backend = None
                cause = e.__cause__ or e
                # On POSIX a cwd that is gone gives this error too.
                missing = isinstance(cause, FileNotFoundError) and Path(session.cwd).is_dir()
                line = self.text("missing" if missing else "start_failed", target=session.target, error=type(cause).__name__)
                self.error_line(session, line)
                self.turn_ended(session, "failed", tail or line, run=run, result={"reason": "start_failed"})
                return "failed"
        finally:
            run.started.set()

    def run_current(self, session, run):
        """Called under lock: a forgotten, stopped or superseded lease cannot dispatch work."""
        return not self.closed and self.sessions.get(session.session_id) is session and session.busy and \
            session.run is run and run.phase in ("starting", "running") and not run.cancelled.is_set()

    def interrupt(self, session_id):
        session = self.sessions.get(session_id)
        if session is None:
            return "unknown"
        self.cancel_computer(session, "own_interrupt")
        with self.lock:
            if not session.busy:
                return "idle"
            run = session.run
            starting = run.phase == "starting"
            run.cancel()
            backend = run.backend if starting else session.backend
            if backend is not None and not starting:
                backend.interrupt()  # serialized with the next turn's send, never its reply wait
        if starting and backend is not None:
            backend.stop(0)
        return "interrupted"

    def ask(self, session, tool, summary, session_scope=None, targets=None, run=None):
        """The decision on a card for summary, clipped to DETAIL_MAX; None, and no card, once run is not current."""
        with self.lock:  # the turn's end cannot slip between the check and the card
            if run is not None and not self.run_current(session, run):
                return None
            self.progress(session, "awaiting_approval", None)
            request = self.broker.open(session.target, session.session_id, tool, tool_summary=summary[:DETAIL_MAX],
                                       window=UNTIL_ANSWERED, display=session.session_id, session_scope=session_scope, targets=targets,
                                       cwd=session.cwd, summary_truncated=len(summary) > DETAIL_MAX,
                                       summary_length=len(summary))
        self.verdict(session, tool, request.verdict)
        return self.broker.wait(request.request_id, valid=run and (lambda: self.run_current(session, run)))

    def verdict(self, session, tool, verdict):
        self.broker.report("tool.verdict", verdict.attrs(tool), session.session_id)

    def add_line(self, session, role, text):
        with self.lock:
            session.seq += 1
            if self.sessions.get(session.session_id) is session:
                with self.store.lock:
                    self.store.execute("INSERT INTO own_session_lines (session_id, seq, role, text, ts)"
                                       " VALUES (?, ?, ?, ?, ?)",
                                       (session.session_id, session.seq, role, text, time.time()))
                    self.store.execute("DELETE FROM own_session_lines WHERE session_id = ? AND seq <= ?",
                                       (session.session_id, session.seq - LINES_KEPT))
                    self.save(session)
            seq = session.seq
        self.on_change({"session_id": session.session_id, "kind": "line", "seq": seq})

    def error_line(self, session, text):
        try:
            self.add_line(session, "error", text)
        except sqlite3.Error:
            log.exception("own session %s: error line not stored", session.session_id)

    def lines(self, session_id, after):
        with self.lock, self.store.lock:
            if session_id not in self.sessions:
                return None
            rows = self.store.execute("SELECT seq, role, text, ts FROM own_session_lines"
                                      " WHERE session_id = ? AND seq > ? ORDER BY seq", (session_id, after)).fetchall()
        return [dict(zip(("seq", "role", "text", "ts"), row)) for row in rows], rows[-1][0] if rows else max(after, 0)

    def last_text(self, session_id):
        """What the engine said last, or the error it ended with; None for a session that is gone."""
        with self.lock, self.store.lock:
            row = self.store.execute("SELECT text FROM own_session_lines WHERE session_id = ? AND role IN ('agent', 'error')"
                                     " ORDER BY seq DESC LIMIT 1", (session_id,)).fetchone()
        return row and row[0]

    def progress(self, session, state, text, final=False):
        with self.lock:
            # Reader and approval threads race; an update that lands after the turn ended is stale.
            if not (final or session.busy):
                return False
            changed = session.state != state
            session.state, session.updated_at = state, time.time()
            if text:
                session.last_line = text[-LINE_MAX:]
            if changed:
                self.save(session)
        if changed:
            self.on_change({"session_id": session.session_id, "kind": "state", "state": state})
        return changed

    def own_id(self, session_id):
        with self.lock:
            return next((own.session_id for own in self.sessions.values() if own.native_id == session_id),
                        session_id)

    def set_native_id(self, session, native_id):
        with self.lock:
            if native_id and native_id != session.native_id:
                session.native_id = native_id
                self.save(session)

    def turn_ended(self, session, status, text, backend=None, run=None, result=None):
        with self.lock:
            if self.closed:
                return
            if run is not None and session.run is not run:
                return
            if backend is not None and (session.backend is not backend or not session.busy):
                return
            session.busy = False
            if backend is not None:
                backend.client.stderr.clear()
            dispatched, session.dispatch_turn = session.dispatch_turn, False
            if session.run is not None:
                session.run.phase = "idle"
            session.idle_since = time.monotonic()
            try:
                if not self.progress(session, {"completed": "done", "interrupted": "idle"}.get(status, "error"), text,
                                     final=True):
                    self.save(session)
            except sqlite3.Error:
                log.exception("own session %s: end of turn not stored", session.session_id)
        self.cancel_computer(session, "own_turn_end")
        if (dispatched and status == "completed" or self._switched_off(session)) and self.tasks.words(session.origin):
            session.dispatch_turn = dispatched  # the task runs on
            # Apart from the reader thread this runs on, which the next turn's start waits for.
            threading.Thread(target=self.message, args=(session.session_id,), daemon=True).start()
            return
        if dispatched and status == "interrupted":
            self.move_task(session.origin, "cancelled", result={"reason": "interrupted"})
        if status == "interrupted":
            return
        if status == "completed":
            if dispatched and self.move_task(session.origin, "succeeded"):
                self._tell(session, "P1", "dispatch_done", "dispatch_done", text)
            if session.target == "codex":  # a Claude turn's end arrives through its hooks
                self.on_codex_done(session.session_id, session.cwd)
            return
        if dispatched:
            self.move_task(session.origin, "failed", result=result)
            kind = "dispatch_failed"
        else:
            kind = "session_failed"
        self._tell(session, "P1", kind, kind, text)

    def _tell(self, session, level, kind, key, text):
        self.announce({"ts": time.time(), "level": level, "kind": kind,
                       "headline": self.text(key, target=session.target), "project": session.cwd,
                       "session_id": session.session_id, "detail": text[:DETAIL_MAX] if text else None})

    def text(self, key, target=None, **fields):
        return localized(TEXT, self.reply_language())[key].format(target=APPS.get(target), **fields)

    def move_task(self, task_id, state, **attrs):
        if self.tasks is None:
            return False
        try:
            self.tasks.transition(task_id, state, **attrs)
        except ValueError:
            return False
        return True

    def _switched_off(self, session):
        """Whether its task paused with the plug-in, to go on with it."""
        task = self.tasks.get(session.origin) if self._tasked(session) else None
        return task is not None and (task["result"] or {}).get("reason") == "plugin_off"

    def pause_tasks(self, reason, folders=None):
        """End the dispatched turns, with folders only those in one of them."""
        with self.lock:
            paused = [s for s in self.sessions.values() if (s.busy or s.dispatch_turn)
                      and (folders is None or any(map(Path(s.cwd).is_relative_to, folders)))
                      and self.move_task(s.origin, "interrupted", result={"reason": reason})]
            for session in paused:
                session.dispatch_turn = False
        for session in paused:
            with contextlib.suppress(OSError, ValueError):  # its process is gone, which ends the turn
                self.interrupt(session.session_id)

    def exited(self, session, backend):
        rc = backend.client.proc.returncode
        with self.lock:  # message() cannot put a successor in between
            if self.closed or session.backend is not backend:
                return
            backend.exit_reported = True
            tail = backend.stderr_tail()
            self.cancel_cards(session)
            if session.busy and tail:
                log.warning("own session %s exited (code=%s): %s", session.session_id, rc, tail)
                self.error_line(session, tail)
        self.turn_ended(session, "failed", tail or self.text("exited", target=session.target, code=rc), backend=backend)

    def cancel_cards(self, session):
        # A Claude hook opens cards under the CLI's own session id; Codex cards are opened under the own id.
        for sid in {session.session_id, session.native_id} - {None}:
            self.broker.cancel_session(session.target, sid)

    def reap(self, now=None):
        now = time.monotonic() if now is None else now
        idle = []
        with self.lock:  # a backend taken here is one no message() reuses
            for session in self.sessions.values():
                if not session.busy and session.backend is not None and now - session.idle_since > IDLE_AFTER:
                    idle.append((session, session.backend))
                    session.backend = None
        for session, backend in idle:
            self.cancel_computer(session, "own_idle")
            backend.stop()

    def native_ids(self):
        with self.lock:
            return {s.native_id: s for s in self.sessions.values() if s.target == "claude" and s.native_id}

    def close(self, timeout=5.0):
        with self.lock:
            self.closed = True
        self._stop(timeout)

    def _stop(self, timeout):
        deadline = time.monotonic() + timeout
        with self.lock:
            sessions = list(self.sessions.values())
        for session in sessions:
            if not session.busy:
                self.cancel_computer(session, "own_stop")
            if session.busy:
                try:
                    self.interrupt(session.session_id)
                except (OSError, ValueError):
                    pass
        for session in sessions:
            backend = session.run.backend if session.run is not None and session.run.backend is not None else session.backend
            if backend is not None:
                backend.stop(max(0.0, deadline - time.monotonic()))
            if session.run is not None:
                session.run.started.wait(max(0.0, deadline - time.monotonic()))
