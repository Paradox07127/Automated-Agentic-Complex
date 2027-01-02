import asyncio
import concurrent.futures
import hashlib
import json
import logging
from pathlib import Path
import queue
import re
import secrets
import sqlite3
import sys
import threading
import time

from sessions.approval_hooks import APPROVAL_EVENT, ENDPOINT
from sessions.danger import grave_command, private
from sessions.events import DETAIL_MAX, approval_targets, call_text, card_text, command_text, fingerprint, tool_summary
from sessions.registry import APPS
from infra.fault import slip
from infra.tokens import write_secret
from tool_gateway.computer_use import ComputerControlClient, ComputerUseError, SERVER_NAME, validate as validate_desktop
from tool_gateway import desktop
from tool_gateway.policy import POLICY, UNTIL_ANSWERED
from brain.egress import EgressPolicy
from brain.language import localized
from character_agent.harness.claude_runner import ASK_INSTEAD, PERMISSION_MODES, TURN_ENV, ClaudeCli, Turns, call_words, key_env, unchecked, user_message
from character_agent.harness.codex_client import DECLINED, POLICIES, AppServer, granted, handshake, matches_turn, read_count, refused, turn_policy
from character_agent.harness.runner import ASKED_NOW, allowed_words, unchecked_words
from character_agent.harness.stdio import RpcError, RunnerFailure, on_loop
from character_agent.harness.transport import STOP_WAIT, without_own_env
from character_agent.services.approvals import QUESTION

STDERR_TAIL = 2000  # bytes of stderr kept since the process's last turn ended
LINE_MAX = 200
TITLE_MAX = 80
LINES_KEPT = 500
LINES_DROP = 100  # those past LINES_KEPT go so many at a time: each deletion takes the store's daily copy with it
IDLE_AFTER = 600.0  # seconds a process outlives its last turn
HOOK_EVENTS = ("UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
               APPROVAL_EVENT, "Notification", "SubagentStop", "Stop", "StopFailure", "SessionEnd")
COLUMNS = ("session_id", "origin", "target", "cwd", "title", "native_id", "state", "last_line", "started_at",
           "updated_at", "mode", "seq")
MODES = ("read_only", "workspace_write")
# Ends the first words to the engine of a read-only session.
LOOK_ONLY = ("\n\nThe user lets you only look here: read, and run what only reads, but change nothing, in files or anywhere else. "
             "Say in your answer what you found and what you would change.")
KEY_REFUSED = "credentials_rejected"
LIVE_STATES = ("thinking", "running_tool", "subagent", "awaiting_approval")
TEXT = {
    "zh-Hans": {"turn_failed": "Codex 没能开始处理（{error}）", "start_failed": "{target} 启动失败（{error}）",
                "source_unavailable": "读不到那个会话了，没有开始",
                "config_failed": "无法读取 Codex 设置，请重试（{error}）",
                "key_missing": "还没有填写 Anthropic API Key。请在「设置 › AI 引擎」填好后再试",
                "key_refused": "Anthropic 不接受这个 API Key。请在「设置 › AI 引擎」检查或重新填写",
                "missing": "这台电脑上没有找到 {target}，装好它的命令行程序后再试",
                "session_failed": "{target} 的会话出错了", "exited": "{target} 意外退出了（代码 {code}）"},
    "en": {"turn_failed": "Codex could not start working on it ({error})", "start_failed": "{target} failed to start ({error})",
           "source_unavailable": "I couldn’t read that session anymore, so I didn’t start.",
           "config_failed": "Could not read Codex settings. Please try again ({error})",
           "key_missing": "No Anthropic API Key is saved. Enter it in Settings › AI Engine, then try again",
           "key_refused": "Anthropic does not accept this API Key. Check it or enter it again in Settings › AI Engine",
           "missing": "{target} was not found on this computer. Install its command line program, then try again",
           "session_failed": "{target}'s session hit an error", "exited": "{target} exited unexpectedly (code {code})"},
    "ja": {"turn_failed": "Codex が処理を開始できませんでした（{error}）", "start_failed": "{target} を起動できませんでした（{error}）",
           "source_unavailable": "そのセッションを読み取れなくなったため、作業を開始しませんでした",
           "config_failed": "Codex の設定を読み込めませんでした。もう一度お試しください（{error}）",
           "key_missing": "Anthropic の API Key が保存されていません。「設定 › AIエンジン」で入力してから、もう一度お試しください",
           "key_refused": "Anthropic がこの API Key を受け付けません。「設定 › AIエンジン」で確認するか、入力し直してください",
           "missing": "このコンピューターに {target} が見つかりません。コマンドラインプログラムをインストールしてから、もう一度お試しください",
           "session_failed": "{target} のセッションでエラーが起きました",
           "exited": "{target} が予期せず終了しました（コード {code}）"}}

log = logging.getLogger(__name__)


def real_argv(target, settings=None, resume=None, approval=None):
    """approval: see SessionManager.approval."""
    if target == "codex":
        return ["codex", "app-server"]
    # Its question tool would reach the user only as an allow/deny card; without it the question ends its report.
    return ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages",
            "--disallowedTools", "AskUserQuestion",
            "--permission-mode", PERMISSION_MODES[approval or "ask"], "--settings", settings] + (
        ["--resume", resume] if resume else [])


def installed_argv(program):
    def argv(target, *args, **options):
        return [program(target) or target, *real_argv(target, *args, **options)[1:]]
    return argv


class SessionRun:
    """SessionManager's lock protects phase and backend; cancellation stays latched: no late sender revives the turn.
    job: the run of her work the turn is for, whose stop sets cancelled; first: its engine has yet to read the assignment.
    sends(): its words go to the engine now, False when they no longer may; heard(): the engine has read them; asks(questions): a
    question of the engine's to the user, True when a card has it and the answer comes in a later turn. brief: what another session
    did, told with the first words; shared(): False once it may not be told."""

    def __init__(self, job=None, cancelled=None, *, first=False, sends=lambda: True, heard=lambda: None, asks=lambda questions: False):
        self.job, self.first, self.sends, self.heard, self.asks = job, first, sends, heard, asks
        self.brief, self.shared = "", lambda: True
        self.replayed = None  # number of unread additions in the first message, None when no echo is due
        self.phase = "starting"
        self.cancelled = cancelled or threading.Event()
        self.asked = set()  # the calls its engine's own check refused and the user was asked about
        self.commands = {}  # item id -> thread of each command it began in Codex, its sub-agents' among them
        self.helpers = {}  # thread -> turn in transcript order, including reviews still queued
        self.refused = {}
        self.key = None  # SessionManager.claude_key when it began
        self.waiting_for_agents = False
        self.started = threading.Event()
        self.backend = None

    def cancel(self):
        self.phase = "stopping"
        self.cancelled.set()


class SessionCancelled(Exception):
    pass


class OwnSession:
    def __init__(self, target, cwd, title, mode="read_only"):
        self.session_id = f"own:{secrets.token_hex(6)}"
        self.target, self.cwd, self.mode = target, cwd, mode
        self.title = title.strip().splitlines()[0][:TITLE_MAX]
        self.seq = 0
        self.state, self.last_line, self.text = "idle", None, ""
        self.started_at = self.updated_at = time.time()
        self.busy, self.backend, self.native_id = False, None, None
        self.idle_since = time.monotonic()
        self.origin = None  # the id of her job it does; None for one the user began
        self.run = None
        self.following = None  # (words, its run) of the turn that begins once the one being stopped is over
        self.unread = []  # (words, what to call once they are read) that joined a turn and its engine has not read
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
    untold = None  # the policy sent with a turn the engine has not taken yet: it may still go by the one before

    def __init__(self, manager, session):
        self.manager, self.session, run = manager, session, session.run
        self.messages = queue.SimpleQueue()
        self.exit_reported = False  # set under the manager lock once exited() reports this process's end
        self.approval, self.key = manager.approval(session), run.key
        argv = manager.process_argv(session, manager.argv(session.target, str(manager.settings(self.key)), session.native_id, approval=self.approval))
        env = without_own_env()
        if self.key:
            env = key_env(env)
        if manager.ran_on_key(session, self.key):  # Claude Code refuses to go on with a session that changed from or to a key
            env["CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"] = "1"
        self.client = self.connect(argv, env, session.cwd, on_exit=lambda failure: self.messages.put(None),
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
        """The end of the turn, or of what follows it: refused, {words for the engine: (tool, what its card says, its targets, its folder)}, are
        the calls the engine's own check did not let through. The user is asked about each once, and the turn goes on with the allowed.
        False: it ended."""
        run = self.session.run
        refused = {call: card for call, card in refused.items() if run and call not in run.asked} if status == "completed" else {}
        if not refused:
            self.manager.turn_ended(self.session, status, text, backend=self, run=run)
            return False
        run.asked.update(refused)

        def ask():
            allowed = [call for call, (tool, summary, targets, cwd) in refused.items()
                       if self.manager.ask(self.session, tool, summary, targets=targets, cwd=cwd, run=run) == "allow"]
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

    def __init__(self, manager, session):
        self.tools = set()  # the calls of the main agent under way
        self.takes_back = False  # whether a stop can take back a word the CLI has queued
        self.turns = Turns()
        self.result = None  # the last turn's, until the work is done
        super().__init__(manager, session)
        self.bypasses = self.approval == "all"  # only a CLI started so can run in that mode

    def connect(self, argv, env, cwd, **options):
        return ClaudeCli(argv, {**env, **TURN_ENV}, cwd, self.messages.put, **options)

    @property
    def at_work(self):
        return bool(self.turns.agents)

    def send(self, text):
        self.result = None
        on_loop(self.client.write(self.turns.give(user_message(text))))

    def steer(self, text):
        # Between two tool calls the CLI would read it only in a turn after this one.
        return on_loop(self.client.write(self.turns.give(user_message(text)))) if (self.tools or self.result) and self.takes_back else None

    def interrupt(self):
        # A word the CLI still has queued would begin a turn of its own.
        on_loop(self.client.control({"subtype": "interrupt", "cancel_queued": True}))
        if self.result:  # only a sub-agent works: no turn is left whose result would tell the end
            self.result = None
            self.manager.turn_ended(self.session, "interrupted", None, backend=self)

    def set_approval_mode(self, mode):
        self.approval, self.asks = mode, False

        async def change():
            try:  # one that cannot let all through asks about all, and its hook gets the yes (api/hooks.py)
                await self.client.control({"subtype": "set_permission_mode", "mode": PERMISSION_MODES[
                    "ask" if mode == "all" and not self.bypasses else mode]})
            except RunnerFailure:  # not a mode for its model or company
                if not self.client.closed:
                    self.asks = True
                    await self.client.control(ASK_INSTEAD)
        on_loop(change())

    def handle(self, event):
        kind = event.get("type")
        self.turns.hear(event)
        if kind == "system" and event.get("subtype") == "init":
            self.manager.set_native_id(self.session, event.get("session_id"))
            self.takes_back = "interrupt_cancel_queued_v1" in event.get("capabilities", ())
        elif kind == "assistant":
            for block in event.get("message", {}).get("content", []):
                if block.get("type") == "text" and block.get("text") and event.get("parent_tool_use_id") is None:
                    self.manager.add_line(self.session, "agent", block["text"])
                    self.manager.progress(self.session, "thinking", block["text"])
                elif block.get("type") == "tool_use":
                    if event.get("parent_tool_use_id") is None:
                        self.tools.add(block["id"])
                    self.manager.add_line(self.session, "tool",
                                          f"{block.get('name')}: {tool_summary(block.get('input'), block.get('name'))}")
                    self.manager.progress(self.session, "running_tool", None)
        elif kind == "user" and event.get("isReplay"):
            self.manager.read(self.session, event["message"]["content"])
        elif kind == "user":
            content = event["message"]["content"]
            self.tools -= {block.get("tool_use_id") for block in content if isinstance(block, dict)}
        elif event.get("subtype") == "api_retry" and self.key and event["error_status"] == 401:
            self.client.abort(KEY_REFUSED)  # it would offer the same key for minutes
        elif kind == "result":
            self.tools.clear()
            held = self.result or {}
            # Its turn answers several ends together, and is still to come.
            if held and not event.get("is_error") and not event.get("num_turns") and not event.get("result"):
                event = {**held, "permission_denials": event.get("permission_denials")}
            self.result = {**event, "permission_denials": [*(held.get("permission_denials") or ()), *(event.get("permission_denials") or ())]}
        elif self.session.run.cancelled.is_set() and self.turns.idle and not self.turns.owed:
            self.result = self.result or {"subtype": "cancelled"}  # stopped before the CLI began a turn, which gives no result
        if self.result and (self.session.run.cancelled.is_set() or self.result.get("is_error") and not self.turns.owed or not self.turns.busy):
            event, self.result = self.result, None
            status = "interrupted" if self.session.run.cancelled.is_set() else "failed" if event.get("is_error") else "completed"
            denied = event.get("permission_denials") or () if self.approval == "auto" and not self.asks else ()
            with self.manager.lock:
                if unchecked(denied) and self.manager.run_current(self.session, self.session.run):
                    self.asks = True
                    on_loop(self.client.control(ASK_INSTEAD))
                    self.send(unchecked_words([call_words(call["tool_name"], call["tool_input"]) for call in denied]))
                    return
            self.finish(status, event.get("result"), {
                call_words(call["tool_name"], call["tool_input"]):
                    (call["tool_name"], call_text(call["tool_input"], call["tool_name"]), approval_targets(call["tool_name"], call["tool_input"]), None)
                for call in denied if not self.manager.broker.denied("claude", self.session.native_id, fingerprint(call["tool_input"]))})


class CodexBackend(Backend):
    def __init__(self, manager, session):
        self.turn_id = None  # of a run: only the turn/start reply names it
        self.early = None  # messages in transcript order until that reply arrives
        self.changes = {}
        self.helpers = {}  # live thread -> (run, turn) for interrupts and requests before the transcript catches up
        self.threads = set()  # those of all its sub-agents, the ones at rest too
        self.asked_now = None  # the stricter approval mode its turn is stopped for, to go on in it
        super().__init__(manager, session)
        try:
            # The name its rollouts are told from the user's own by (sessions/codex_log.py).
            on_loop(handshake(self.client, {"name": "agentd", "version": "1"})).result()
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
        return AppServer(argv, env, cwd, self._asked, on_notification=self._told, **options)

    @property
    def at_work(self):
        return bool(self.helpers)

    def _told(self, method, params):
        # Here, so that a stop misses no command and no sub-agent.
        thread, run = params.get("threadId"), self.session.run
        if method == "item/started" and params["item"]["type"] == "commandExecution":
            run, _ = self.helpers.get(thread, (run, None))
            run.commands[params["item"]["id"]] = thread
        elif method == "turn/started" and thread != self.session.native_id:
            self.helpers[thread] = run, params["turn"]["id"]
            self.threads.add(thread)
            if run.cancelled.is_set():
                on_loop(self._end(thread, params["turn"]["id"], run.commands))
        elif method == "turn/completed" and thread != self.session.native_id:
            if thread not in self.helpers or self.helpers[thread][1] != params["turn"]["id"]:
                return
            del self.helpers[thread]
        self.messages.put((method, params, None))

    async def _asked(self, method, params):
        """Its reply waits for a card; the queue keeps it behind the item it is about."""
        reply = concurrent.futures.Future()
        self.messages.put((method, params, reply))
        return await asyncio.wrap_future(reply)

    def request(self, method, params):
        return on_loop(self.client.request(method, params)).result()

    def policy(self, mode):
        config = self.request("config/read", {"includeLayers": False})
        return turn_policy(mode, config.get("config", {}).get("sandbox_workspace_write") or {})

    def send(self, text, policy=None):
        self.session.text, self.turn_id = "", None
        self.untold = policy or self.untold
        run = self.session.run
        self._release(run)
        self.early = []
        started = on_loop(self.client.begin_turn({"threadId": self.session.native_id,
                                                  "input": [{"type": "text", "text": text}], **(policy or {})}))
        started.add_done_callback(lambda result: self.messages.put(("turn/start", (run, policy), result)))

    def steer(self, text):
        return on_loop(self.client.request("turn/steer", {"threadId": self.session.native_id, "expectedTurnId": self.turn_id,
                                                          "input": [{"type": "text", "text": text}]})) if self.turn_id else None

    def _release(self, run):
        """Under lock. What was asked while the run's turn had no name is answered though that turn does not go on: a sub-agent waits for it."""
        if self.session.run is not run:
            return  # what is held belongs to a later turn
        held, self.early = self.early or (), None
        for message in held:
            if message[2] is not None:
                self.handle(message)

    def _started(self, started, run, policy):
        try:
            turn_id = started.result()
        except RunnerFailure as error:
            if self.client.closed:
                return  # its end is told by exited()
            unusable = not isinstance(error, RpcError)
            with self.manager.lock:
                if self.session.backend is not self or self.session.run is not run:
                    # A later turn uses this connection. One that got no answer may still begin, inside that turn.
                    unusable = str(error) == self.client.TIMEOUT
                else:
                    current = self.manager.run_current(self.session, run)
                    if unusable and (current or not self.session.busy):
                        self.session.backend = None  # an immediate retry must not use a process that is about to stop
                        self.manager.cancel_cards(self.session)
                    if current:
                        self.manager.error_line(self.session, self.manager.text("turn_failed", error=type(error).__name__))
                        self.manager.turn_ended(self.session, "failed", None, backend=self.session.backend, run=run)
                    self._release(run)
            if unusable:
                self.stop(0)  # what it may still start would run unseen
            return
        with self.manager.lock:
            if policy is self.untold:
                self.untold = None
            if not self.manager.run_current(self.session, run):
                on_loop(self._end(self.session.native_id, turn_id, run.commands))
                self._release(run)
                if self.session.run is run:
                    self.early = []  # None would take what this turn still says for a turn Codex began by itself
                return
            self.turn_id = turn_id
            early, self.early = self.early, None
        for message in early:
            self.handle(message)

    def interrupt(self):
        commands = self.session.run.commands
        helpers = {thread: turn_id for thread, (run, turn_id) in self.helpers.copy().items() if run is self.session.run}
        for thread, turn_id in {**dict.fromkeys(commands.copy().values()), **helpers, self.session.native_id: self.turn_id}.items():
            on_loop(self._end(thread, turn_id, commands))
        if not self.turn_id and not self.session.run.waiting_for_agents:  # Codex has not named the turn, and may not for long
            self.manager.turn_ended(self.session, "interrupted", None, backend=self)

    async def _end(self, thread, turn_id, commands):
        """turn_id: None for a thread whose turn is over. An interrupt leaves the commands running; a Codex that cannot list them keeps them."""
        try:
            if turn_id:
                await self.client.interrupt(thread, turn_id)
        finally:
            running = await self.client.request("thread/backgroundTerminals/list", {"threadId": thread})
            for terminal in running["data"]:
                if terminal["itemId"] in commands:
                    await self.client.request("thread/backgroundTerminals/terminate", {"threadId": thread, "processId": terminal["processId"]})

    def set_approval_mode(self, mode):
        """As CodexRunner.apply_approval_mode; a later turn starts in the new mode."""
        with self.manager.lock:
            turn_id = self.turn_id
            stops = self.approval == "all" and mode != "all"
            if self.session.busy and (stops or self.asked_now):
                self.asked_now = mode
        on_loop(self._change(mode, stops, turn_id))

    async def _change(self, mode, stops, turn_id):
        # The sub-agents first: the turn the session goes on in may give them work.
        for thread in self.threads.copy():
            try:
                try:
                    sandbox = (await self.client.request("config/read", {"includeLayers": False})).get("config", {}).get("sandbox_workspace_write") or {}
                    await self.client.request("thread/settings/update", {"threadId": thread, **turn_policy(mode, sandbox)})
                finally:
                    if stops and thread in self.helpers:
                        await self.client.interrupt(thread, self.helpers[thread][1])
            except RunnerFailure:  # its turn just ended, or its thread is gone
                pass
        if turn_id and stops:
            await self.client.interrupt(self.session.native_id, turn_id)
        elif turn_id:
            await self._set_reviewer(mode, turn_id)

    async def _set_reviewer(self, mode, turn_id):
        await self.client.request("turn/settings/update", {"threadId": self.session.native_id, "turnId": turn_id,
                                                           "approvalsReviewer": POLICIES[mode]["approvalsReviewer"]})

    def _turn(self, thread):
        if thread == self.session.native_id:
            return self.session.run, self.turn_id
        return self.helpers.get(thread, (None, None))

    def handle(self, message):
        method, params, reply = message
        if method == "turn/start":
            return self._started(reply, *params)
        if self.early is not None and self.session.busy:
            self.early.append(message)
            return
        thread = params.get("threadId")
        main = thread == self.session.native_id
        if reply is not None:
            # The turn it was asked in: a card or an accept once that turn has ended would answer a stale request.
            threading.Thread(target=self._answer, args=(method, params, reply, self._turn(thread)), daemon=True).start()
        elif main and params.get("turnId", self.turn_id) != self.turn_id:
            return
        elif action := refused(method, params):
            run = self.session.run
            if not main and params["turnId"] != run.helpers.get(thread):
                return
            kind, text, files, cwd = action
            run.refused[text] = ({"execute": "command", "edit": "fileChange"}.get(kind, "permissions"), text, files or None, cwd)
        elif method == "item/started" and params.get("item", {}).get("type") in ("commandExecution", "fileChange", "mcpToolCall"):
            item = params["item"]
            if item["type"] == "fileChange":
                self.changes[item.get("id")] = item.get("changes") or []
            self.manager.add_line(self.session, "tool", item.get("command") or
                                  (f"{item.get('server')}/{item.get('tool')}" if item["type"] == "mcpToolCall" else item["type"]))
            self.manager.progress(self.session, "running_tool", None)
        elif not main and method not in ("turn/started", "turn/completed"):
            pass
        elif main and method == "turn/started":
            with self.manager.lock:
                if self.early is None and self.turn_id is None:  # Codex goes on by itself, as after its sub-agents ended
                    self.turn_id = params["turn"]["id"]
                    self.session.run.waiting_for_agents = False
                if params["turn"]["id"] != self.turn_id:
                    return
                if self.asked_now:
                    return on_loop(self.client.interrupt(self.session.native_id, self.turn_id))
            if (mode := self.manager.approval(self.session)) != self.approval:  # chosen before the turn had a name
                on_loop(self._set_reviewer(mode, params["turn"]["id"]))
        elif method == "item/agentMessage/delta":
            self.session.text += params.get("delta", "")
            self.manager.progress(self.session, "thinking", self.session.text)
        elif method == "item/completed" and params.get("item", {}).get("type") == "agentMessage":
            self.session.text = params["item"].get("text") or self.session.text
            if params["item"].get("text"):
                self.manager.add_line(self.session, "agent", params["item"]["text"])
        elif method == "item/completed" and params.get("item", {}).get("type") == "userMessage":
            self.manager.read(self.session, "".join(part.get("text", "") for part in params["item"]["content"]))
        elif method in ("turn/started", "turn/completed"):
            turn = params["turn"]
            with self.manager.lock:
                run = self.session.run
                if main:
                    if turn["id"] != self.turn_id:
                        return
                    self.turn_id = None
                    status = turn["status"]
                else:
                    if method == "turn/started":
                        run.helpers[thread] = turn["id"]
                    else:
                        run.helpers.pop(thread, None)
                        self.manager.broker.cancel_agent(self.session.target, self.session.session_id, thread)
                    if not run.waiting_for_agents:
                        return
                    status = "completed"
                run.waiting_for_agents = status == "completed" and run.job is not None and bool(run.helpers)
                if run.waiting_for_agents:
                    self.manager.progress(self.session, "subagent", None)
                    return
                if status == "completed" and (run.cancelled.is_set() or self.asked_now):
                    status = "interrupted"
                self.changes.clear()
                turned_down, run.refused = run.refused, {}
                asked_now, self.asked_now = self.asked_now, None
            policy = None
            text = self.session.text if status == "completed" else None
            if status == "failed":
                text = (turn.get("error") or {}).get("message")
            elif status == "interrupted" and asked_now and not run.cancelled.is_set():
                try:
                    policy = self.policy(asked_now)
                except RunnerFailure as error:
                    status, text = "failed", self.manager.text("config_failed", error=error)
            with self.manager.lock:
                if self.session.backend is not self or self.session.run is not run or not self.session.busy:
                    return
                if policy and self.manager.run_current(self.session, run):
                    self.approval = asked_now
                    run.replayed = len(self.session.unread)
                    return self.send("\n\n".join([ASKED_NOW, *(words for words, _ in self.session.unread)]), policy)
                if status == "failed" and text:
                    text = self.manager.egress.observed(text)
                    self.manager.error_line(self.session, text)
            if not self.finish(status, text, turned_down):
                # After the end, which keeps a later request of that turn from opening a card.
                self.manager.broker.cancel_session(self.session.target, self.session.session_id)

    def _answer(self, method, params, reply, turn):
        reply.set_running_or_notify_cancel()
        run, turn_id = turn
        thread = params.get("threadId")

        def current():
            return self._current(run) and self._turn(thread) == turn

        try:
            answer = self._decision(method, params, run, turn_id) if matches_turn(method, params, turn_id) and current() else None
            if answer and not current():
                answer = None
        except Exception:  # a request it cannot read is declined, never left unanswered
            log.exception("own session %s: approval request not answered", self.session.session_id)
            answer = None
        if answer is None and method not in DECLINED:
            reply.set_exception(RunnerFailure("not_answered"))
        else:
            reply.set_result(answer or DECLINED[method])

    def _decision(self, method, params, run, turn_id=None):
        """The reply to one of Codex's requests, after a card if it can have one; None declines it."""
        if params.get("serverName") == SERVER_NAME:
            return self._desktop_form(params, run)
        if method == "item/tool/requestUserInput":
            # The answer comes as the user's next words; Codex must not go on with an empty answer it makes up.
            if self._current(run) and run.asks(params["questions"]):
                self.manager.interrupt(self.session.session_id, only=run)
            return None
        accepted = granted(method, params)
        if accepted is None:
            return None
        scope = targets = None
        if method == "mcpServer/elicitation/request":
            tool, meta = QUESTION, params.get("_meta") or {}
            if meta.get("codex_approval_kind") == "mcp_tool_call" and self.manager.approval(self.session) == "all":
                return accepted
            summary = "\n".join(str(params[key]) for key in ("serverName", "message", "url") if params.get(key))
            if meta.get("tool_params"):
                arguments = json.dumps(meta["tool_params"], ensure_ascii=False)
                targets = [summary + "\n" + arguments]
                summary += "\n" + self.manager.egress.without_keys(arguments)
        elif method == "item/permissions/requestApproval":
            tool, shown = "permissions", json.dumps(accepted["permissions"], ensure_ascii=False)
            if len(shown) > DETAIL_MAX:
                return None  # allowing it would grant what the card cannot show
            summary = "\n".join(filter(None, (shown, params.get("reason"))))
        elif method == "item/commandExecution/requestApproval":
            tool, command = "command", command_text(params)
            summary = command or params.get("command") or params.get("reason") or tool
            targets = None if command is None else [command]
            # Codex keeps this yes for the same command with the same permissions, or for the host it asks to reach.
            if command and not grave_command(command) and params.get("kind", "command") == "command":
                scope = {"kind": "rule", "detail": (params.get("networkApprovalContext") or {}).get("host") or command}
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
        thread = params["threadId"]
        decision = self._card(run, tool, summary, session_scope=scope, targets=targets, cwd=params.get("grantRoot") or params.get("cwd"),
                              agent_id=thread if thread != self.session.native_id else None, agent_turn=turn_id)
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
                validate_desktop("desktop_act", tool_params, internal=True)
                status = ComputerControlClient(control, self.session.session_id, timeout=3).call("desktop_status", {})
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
        if decision or not run.waiting_for_agents:
            self.manager.progress(self.session, "running_tool", None)
        return decision

    def _current(self, run):
        with self.manager.lock:
            return self.manager.run_current(self.session, run)


PERMISSION_TIMEOUT = 30 * 86400  # seconds Claude Code waits for the answer to an own session's card, which has no deadline


class SessionManager:
    def __init__(self, broker, announce, state_dir, hook_url, hook_token, *, store,
                 argv=real_argv, computer_control=None, reply_language=lambda: None, egress=None, approval_mode=lambda: "auto",
                 claude_key=lambda: None):
        """reply_language() -> the reply language's code, or None for the Chinese text. approval_mode() -> the user's setting.
        claude_key() -> the settings that have Claude Code run on an API key, None on the user's sign-in."""
        self.broker, self.announce, self.argv = broker, announce, argv
        self.reply_language, self.computer_control = reply_language, computer_control
        self.egress, self.approval_mode, self.claude_key = egress or EgressPolicy(), approval_mode, claude_key
        self.sessions, self.lock, self.store = {}, threading.RLock(), store
        self.on_change = lambda event: None
        self.on_job_turn = lambda session, run_id, status, text, reason: None  # a turn for a run of her work is over
        self.on_codex_done = lambda session_id, cwd: None
        self.closed = False
        # Absolute: claude runs with the project as cwd, where a relative --settings would not resolve.
        self.state_dir = state_dir.resolve()
        self.settings_path, self.key_settings_path = self.state_dir / "own-claude-settings.json", self.state_dir / "own-claude-key-settings.json"
        self.key_sessions_path = self.state_dir / "own-claude-key-sessions"
        hook = {"type": "http", "url": hook_url.rstrip("/") + ENDPOINT, "timeout": 3,
                "headers": {"Authorization": f"Bearer {hook_token}"}}
        self.hooks = {name: [{"hooks": [{**hook, "timeout": PERMISSION_TIMEOUT} if name == APPROVAL_EVENT else hook]}]
                      for name in HOOK_EVENTS}
        write_secret(self.settings_path, json.dumps({"hooks": self.hooks}, indent=2))
        with store.lock:
            managed = {row[0]: row[1:] for row in store.execute(
                "SELECT session_id, pinned, archived, revision FROM session_management")}
            newest = dict(store.execute("SELECT session_id, MAX(seq) FROM own_session_lines GROUP BY session_id"))
            rows = store.execute(f"SELECT {', '.join(COLUMNS)} FROM own_sessions").fetchall()
            unread = store.execute("SELECT session_id, text FROM own_session_lines WHERE role = 'unread' ORDER BY seq").fetchall()
        for row in rows:
            saved = dict(zip(COLUMNS, row))
            session = OwnSession(saved["target"], saved["cwd"], saved["title"])
            vars(session).update(saved)
            pinned, archived, session.revision = managed.get(session.session_id, (False, False, 1))
            session.pinned, session.archived = bool(pinned), bool(archived)
            session.seq = newest.get(session.session_id, session.seq)
            session.unread = [(words, lambda: None) for session_id, words in unread if session_id == session.session_id]
            if session.state in LIVE_STATES:
                session.state = "interrupted"  # agentd ended
            self.sessions[session.session_id] = session
        self._drop_computer_configs()

    def settings(self, key):
        """The file for Claude Code's --settings."""
        if key is None:
            return self.settings_path
        write_secret(self.key_settings_path, json.dumps({"hooks": self.hooks, **key}, indent=2))
        return self.key_settings_path

    def ran_on_key(self, session, key):
        """Whether the session runs on an API key now or ever did."""
        with self.lock:
            try: known = self.key_sessions_path.read_text(encoding="utf-8").split()
            except FileNotFoundError: known = []
            if key and session.session_id not in known:
                write_secret(self.key_sessions_path, "\n".join((*known, session.session_id)))
            return bool(key) or session.session_id in known

    def approval(self, session):
        """What decides about its calls, one of settings.APPROVAL_MODES; None: a read-only session, whose engine's own default
        decides whatever the setting."""
        return None if session.mode == "read_only" else self.approval_mode()

    def approval_mode_changed(self):
        """The user chose another: the turns under way go by it too."""
        with self.lock:
            working = {session: session.backend for session in self.sessions.values()
                       if session.backend and (session.busy or session.backend.at_work) and session.mode != "read_only"}
        for session, backend in working.items():
            backend.set_approval_mode(mode := self.approval(session))
            for card in self.broker.pending() if mode == "all" else ():
                if card["session_id"] in (session.session_id, session.native_id) and card["tool_name"] not in ("desktop_control", QUESTION):
                    self.broker.decide(card["request_id"], card["generation"], "allow", by="setting")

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
            table = "{command=" + json.dumps(config["command"], ensure_ascii=False) + ",args=" + json.dumps(config["args"], ensure_ascii=False) + \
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
            if (session.busy or session.following) and (delete or body.get("archived")): return 409, {"error": "busy"}
            if not delete:
                if "title" in body:
                    session.title = body["title"].strip()
                    with self.store.lock:  # her task has the name too; one whose words were taken back stays without
                        self.store.execute("UPDATE personal_jobs SET title=? WHERE job_id=? AND title!=''",
                                           (self.egress.without_keys(session.title)[:200], session.origin))
                        self.store.commit()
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

    def create(self, target, cwd, prompt, *, title=None, origin=None, mode="read_only", run=None):
        session = OwnSession(target, cwd, title or prompt, mode)
        session.origin = origin
        with self.lock:
            if self.closed:
                return session
            self.sessions[session.session_id] = session
            self.save(session)
        self.message(session.session_id, prompt, run)
        return session

    def message(self, session_id, text, run=None):
        """Begins the session's next turn, or adds the user's words to the one under way ("joined"; "busy" when its engine takes none
        now). run: as SessionRun, of her work: "later" when a turn is still being stopped."""
        with self.lock:
            if self.closed:
                return "closed"
            session = self.sessions.get(session_id)
            if session is None: return "unknown"
            if session.archived: return "archived"
            if session.busy and run is not None:
                session.following = text, run
                return "later"
            if begins := not session.busy:
                self._begin(session, run or SessionRun())
        if not begins:
            return "joined" if self.steer(session, text) else "busy"
        return self._turn(session, text)

    def steer(self, session, text, heard=lambda: None):
        """Whether the engine took the user's words into the turn under way; heard() is called once it has read them. It drops those
        it has not read when that is stopped."""
        with self.lock:
            if not self.run_current(session, session.run) or session.run.phase != "running": return False
            taken = session.backend.steer(text)
            if taken is None: return False
            session.unread.append(joined := (text, heard))
        try:
            taken.result()
        except RunnerFailure:
            with self.lock:
                if joined in session.unread: session.unread.remove(joined)
            return False
        with self.lock:  # "unread": a line of the user's that a restart puts back into session.unread
            self.add_line(session, "unread" if joined in session.unread and session.run.job is None else "user", text)
        return True

    def read(self, session, text):
        """The engine has given its model this message of the user's: words that joined, or a turn's first with the unread before them."""
        with self.lock:
            run, heard, unread, at, count = session.run, [], session.unread, 0, 1
            if run.replayed is not None:  # a turn's first message comes back first
                count, run.replayed, heard = run.replayed, None, [run.heard]
            elif session.target == "codex":
                count = read_count(text, (words for words, _ in unread))
            else:
                at = next((i for i, (words, _) in enumerate(unread) if words.strip() == text.strip()), len(unread))
            read = unread[at:at + count]
            del unread[at:at + count]
            self._not_unread(session, read)
        for tell in (*heard, *(tell for _, tell in read)): tell()

    def _not_unread(self, session, gone):
        """Under lock: a restart does not restore these, which have left session.unread."""
        with self.store.lock:
            self.store.executemany("UPDATE own_session_lines SET role = 'user' WHERE session_id = ?1 AND seq = (SELECT MIN(seq)"
                                   " FROM own_session_lines WHERE session_id = ?1 AND role = 'unread' AND text = ?2)",
                                   [(session.session_id, words) for words, _ in gone])
            self.store.commit()

    def _begin(self, session, run):
        """Under lock: the session is the run's from here on."""
        session.busy, session.run = True, run
        if session.backend is not None and not session.backend.alive():
            # A delayed reader-exit callback belongs to the old process, not this new turn.
            session.backend = None

    def _follow(self, session):
        """The turn that waited for the stopped one to end, unless it was stopped too or another came first."""
        with self.lock:
            if self.closed or session.busy or session.following is None: return
            (text, run), session.following = session.following, None
            if run.cancelled.is_set(): return
            self._begin(session, run)
        self._turn(session, text)

    def of_job(self, job_id):
        """The session that does this work of hers, None without one. It takes no lock: a job's event asks under the jobs' own."""
        return next((session for session in self.sessions.copy().values() if session.origin == job_id), None)

    def _turn(self, session, text):
        run, backend, created = session.run, session.backend, False
        told, run.brief = run.brief + text, ""
        if session.mode == "read_only" and (run.first or session.native_id is None):
            told += LOOK_ONLY
        try:
            policy = None
            run.key = self.claude_key() if session.target == "claude" else None
            if backend is not None and ((mode := self.approval(session)) != backend.approval or backend.untold or backend.key != run.key):
                if isinstance(backend, CodexBackend) and backend.at_work:
                    try:
                        policy = backend.policy(mode)
                    except RunnerFailure as error:
                        line = self.egress.observed(self.text("config_failed", error=error))
                        self.error_line(session, line)
                        self.turn_ended(session, "failed", line, backend=backend, run=run)
                        return "failed"
                else:
                    with self.lock:
                        session.backend = None
                    backend.stop()
                    backend = None
            if backend is None:
                if run.first: session.native_id = None  # an engine keeps no session in which it has read nothing
                backend = (ClaudeBackend if session.target == "claude" else CodexBackend)(self, session)
                created = True
            if not run.shared():
                if created:
                    backend.stop(0)
                self.turn_ended(session, "failed", self.text("source_unavailable"), run=run, reason="source_unavailable")
                return "failed"
            with self.lock:
                if not self.run_current(session, run):
                    raise SessionCancelled()
                if not backend.alive():
                    raise RunnerFailure(backend.client.closed)  # exited() may have run while no session held it
                if not run.sends():
                    raise SessionCancelled()
                session.backend = run.backend = backend
                run.phase = "running"
                self.add_line(session, "user", text)
                self.progress(session, "thinking", None)
                # Claude Code takes a command such as /compact only as the whole message: the words wait for the next one.
                alone = session.target == "claude" and re.fullmatch(r"/[a-z][\w:-]*(\s.*)?", told, re.S)
                waiting = [] if alone else session.unread
                prompt = "\n\n".join([*(words for words, _ in waiting), told])
                run.replayed = len(waiting)
                if policy:
                    backend.approval = mode
                    backend.send(prompt, policy)
                else:
                    backend.send(prompt)
            if backend.approval != (mode := self.approval(session)):  # chosen while it started
                backend.set_approval_mode(mode)
            return "started"
        except SessionCancelled:
            if created:
                backend.stop(0)
            self.turn_ended(session, "interrupted", None, run=run)
            return "interrupted"
        except Exception as e:
            log.info("own session %s did not start: %s", session.session_id, type(e).__name__, extra=slip(e))
            tail = ""
            if backend := backend or run.backend:
                with self.lock:  # its exit is this failure, ended here: exited() leaves a backend no session holds
                    if session.backend is backend:
                        session.backend = None
                    ours = not backend.exit_reported
                backend.stop(0)
                if ours and (tail := backend.stderr_tail()):
                    log.warning("own session %s failed during start: %s", session.session_id, tail)
            with self.lock:
                if not self.run_current(session, run):
                    if session.run is run and not session.busy:
                        return "failed"
                    self.turn_ended(session, "interrupted", None, run=run)
                    return "interrupted"
                cause = e.__cause__ or e
                # On POSIX a cwd that is gone gives this error too.
                missing = isinstance(cause, FileNotFoundError) and Path(session.cwd).is_dir()
                line = self.text("missing" if missing else "key_missing" if str(e) == "missing_provider_api_key" else "start_failed", target=session.target, error=type(cause).__name__)
                self.error_line(session, line)
                self.turn_ended(session, "failed", tail or line, run=run, reason="start_failed")
                return "failed"
        finally:
            run.started.set()

    def run_current(self, session, run):
        """Called under lock: a forgotten, stopped or superseded lease cannot dispatch work."""
        return not self.closed and self.sessions.get(session.session_id) is session and session.busy and \
            session.run is run and run.phase in ("starting", "running") and not run.cancelled.is_set()

    def interrupt(self, session_id, *, only=None, job=None):
        """A question stops only the turn that asked it. The user's answer may already be queued or running.
        job: the run of her work whose turn alone is to stop, under way or waiting (SessionRun.job)."""
        with self.lock:
            session = self.sessions.get(session_id)
            if session is None:
                return "unknown"
            if job is not None:
                if session.following is not None and session.following[1].job == job:
                    session.following[1].cancel()
                    return "interrupted"
                # Not run_current(): a job's stop has set this run's `cancelled` already.
                if (run := session.run) is None or run.job != job or run.phase not in ("starting", "running"):
                    return "idle"
            if only is not None and not self.run_current(session, only):
                return "idle"
            self.cancel_computer(session, "own_interrupt")
            if only is None and job is None and session.following is not None:
                session.following[1].cancel()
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
        elif backend is not None:
            timer = threading.Timer(STOP_WAIT, self._end_unheeding, (session, run, backend))
            timer.daemon = True
            timer.start()
        return "interrupted"

    def _end_unheeding(self, session, run, backend):
        """The program goes when it has not ended its turn since the user's stop; the next turn resumes on a new one."""
        with self.lock:
            if self.closed or not session.busy or session.run is not run: return
        backend.stop()

    def ask(self, session, tool, summary, *, run, session_scope=None, targets=None, cwd=None, agent_id=None, agent_turn=None):
        """The decision on a card for summary; None, and no card, once run is not current. cwd: where it runs, if not where the session does."""
        mask = self.egress.without_keys

        def valid():
            return self.run_current(session, run) and (agent_id is None or run.helpers.get(agent_id) == agent_turn)

        with self.lock:  # the turn's end cannot slip between the check and the card
            if not valid():
                return None
            if self.approval(session) == "all" and tool not in ("desktop_control", QUESTION):
                return "allow"
            self.progress(session, "awaiting_approval", None)
            request = self.broker.open(session.target, session.session_id, tool, agent_id, **card_text(summary, mask),
                                       window=UNTIL_ANSWERED, display=session.session_id, cwd=cwd or session.cwd,
                                       session_scope=session_scope and {**session_scope, "detail": mask(session_scope["detail"])},
                                       targets=[summary] if targets is None else targets)
        self.verdict(session, tool, request.verdict)
        return self.broker.wait(request.request_id, valid=valid)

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
                    if session.seq % LINES_DROP == 0:
                        with self.store.expiring():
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
            rows = self.store.execute("SELECT seq, replace(role, 'unread', 'user'), text, ts FROM own_session_lines"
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
            changed = session.state != state or state == "subagent"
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

    def turn_ended(self, session, status, text, backend=None, run=None, reason=None):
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
            job, dropped = None, []
            if session.run is not None:
                session.run.phase, session.run.backend, job = "idle", None, session.run.job
            if job is not None: dropped, session.unread = session.unread, []  # a job keeps its own (JobStore.resume)
            session.idle_since = time.monotonic()
            try:
                if not self.progress(session, {"completed": "done", "interrupted": "idle"}.get(status, "error"), text,
                                     final=True):
                    self.save(session)
                self._not_unread(session, dropped)
            except sqlite3.Error:
                log.exception("own session %s: end of turn not stored", session.session_id)
        self.cancel_computer(session, "own_turn_end")
        if job is not None:
            self.on_job_turn(session, job, status, text, reason)
        if session.following is not None:  # kept there until it begins, for a stop to reach it
            # Apart from the reader thread this runs on, which the next turn's start waits for.
            threading.Thread(target=self._follow, args=(session,), daemon=True).start()
        if status == "completed" and session.target == "codex":  # a Claude turn's end arrives through its hooks
            self.on_codex_done(session.session_id, session.cwd)
        if status not in ("completed", "interrupted") and job is None:
            self.announce({"ts": time.time(), "level": "P1", "kind": "session_failed",
                           "headline": self.text("session_failed", target=session.target), "project": session.cwd,
                           "session_id": session.session_id, "detail": text[:DETAIL_MAX] if text else None, "origin": None})

    def text(self, key, target=None, **fields):
        return localized(TEXT, self.reply_language())[key].format(target=APPS.get(target), **fields)

    def exited(self, session, backend):
        rc = backend.client.proc.returncode
        with self.lock:  # message() cannot put a successor in between
            if self.closed or session.backend is not backend:
                return
            backend.exit_reported = True
            stopped = session.busy and session.run.cancelled.is_set()
            refused = backend.client.closed == KEY_REFUSED
            tail = "" if stopped else self.text("key_refused") if refused else backend.stderr_tail()
            self.cancel_cards(session)
            if session.busy and tail:
                log.warning("own session %s exited (code=%s): %s", session.session_id, rc, tail)
                self.error_line(session, tail)
        self.turn_ended(session, *(("interrupted", None) if stopped else ("failed", tail or self.text("exited", target=session.target, code=rc))),
                        backend=backend, reason=KEY_REFUSED if refused else None)

    def cancel_cards(self, session):
        # A Claude hook opens cards under the CLI's own session id; Codex cards are opened under the own id.
        for sid in {session.session_id, session.native_id} - {None}:
            self.broker.cancel_session(session.target, sid)

    def reap(self, now=None):
        now = time.monotonic() if now is None else now
        idle = []
        with self.lock:  # a backend taken here is one no message() reuses
            for session in self.sessions.values():
                if not session.busy and session.backend is not None and not session.backend.at_work and now - session.idle_since > IDLE_AFTER:
                    idle.append((session, session.backend))
                    session.backend = None
        for session, backend in idle:
            self.cancel_computer(session, "own_idle")
            backend.stop()

    def native_ids(self):
        with self.lock:
            return {s.native_id: s for s in self.sessions.values() if s.target == "claude" and s.native_id}

    def close(self, timeout=5.0):
        deadline = time.monotonic() + timeout
        with self.lock:
            self.closed = True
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
