"""The one connection to Codex's app-server: her chat, her coding sessions, sign-in and the model list all use it."""
import asyncio
from collections import defaultdict
import json
import shlex

from .stdio import JsonRpcChild, RunnerFailure, open_page

CLIENT_INFO = {"name": "agentic_complex_personal_agent", "version": "1"}
DECLINED = {"item/commandExecution/requestApproval": {"decision": "decline"},
            "item/fileChange/requestApproval": {"decision": "decline"},
            "item/permissions/requestApproval": {"permissions": {}, "scope": "turn"},
            "mcpServer/elicitation/request": {"action": "decline", "content": None}}

# settings.APPROVAL_MODES -> what thread/start takes. auto: Codex's own reviewer answers what the sandbox does not allow.
POLICIES = {
    "ask": {"approvalPolicy": "on-request", "approvalsReviewer": "user", "sandbox": "workspace-write"},
    "auto": {"approvalPolicy": "on-request", "approvalsReviewer": "auto_review", "sandbox": "workspace-write"},
    "all": {"approvalPolicy": "never", "approvalsReviewer": "user", "sandbox": "danger-full-access"}}


def read_count(text, unread):
    """A userMessage can join several steers. Consume only whole messages, in order."""
    text = text.strip()
    for count, words in enumerate(unread, 1):
        words = words.strip()
        if not text.startswith(words):
            break
        text = text[len(words):].lstrip()
        if not text:
            return count
    return 0


def turn_policy(approval_mode, sandbox):
    """What turn/start takes to change a thread to the mode. sandbox: the user's sandbox_workspace_write, which a thread starts with by itself."""
    policy = POLICIES[approval_mode]
    return {"approvalPolicy": policy["approvalPolicy"], "approvalsReviewer": policy["approvalsReviewer"],
            "sandboxPolicy": {"type": "dangerFullAccess"} if approval_mode == "all" else {
                "type": "workspaceWrite", "writableRoots": sandbox.get("writable_roots", []), "networkAccess": sandbox.get("network_access", False),
                "excludeTmpdirEnvVar": sandbox.get("exclude_tmpdir_env_var", False), "excludeSlashTmp": sandbox.get("exclude_slash_tmp", False)}}


def toml_value(value):
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(k) + "=" + toml_value(v) for k, v in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ",".join(toml_value(v) for v in value) + "]"
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def app_server_argv(cli, settings):
    argv = [cli]
    for key, value in settings.items():
        argv += ["-c", key + "=" + toml_value(value)]
    return argv + ["app-server", "--listen", "stdio://"]


class AppServer(JsonRpcChild):
    UNAVAILABLE, EXITED, INVALID = "codex_runtime_unavailable", "codex_exited", "codex_invalid_protocol"
    TOO_LARGE, TIMEOUT, REJECTED = "codex_frame_too_large", "codex_request_timeout", "codex_request_rejected"
    REFUSAL = "Agentic Complex denied this request"

    def __init__(self, argv, env, cwd, on_request, on_exit=lambda failure: None, on_notification=None, **options):
        # (method, params) of each notification on_notification does not take, then None once the reader has stopped.
        self.events = asyncio.Queue()
        self.ask_user = on_request
        self.thread = None  # a notification without a thread id is for the main thread
        self.begun = defaultdict(asyncio.Event)  # (thread, turn) -> turn/started has come
        self.starting = {}  # each turn/start can receive both notifications before its reply

        def exited(failure):
            for ready in self.begun.values():
                ready.set()
            self.begun.clear()
            self.events.put_nowait(None)
            on_exit(failure)

        super().__init__(argv, env, cwd, self.reply, on_notification or (lambda *event: self.events.put_nowait(event)),
                         exited, **options)

    def _turn_id(self, payload):
        turn = payload.get("turn") if isinstance(payload, dict) else None
        ident = turn.get("id") if isinstance(turn, dict) else None
        if not isinstance(ident, str) or not ident:
            raise RunnerFailure(self.INVALID)
        return ident

    async def begin_turn(self, params):
        self.thread = params["threadId"]
        task = asyncio.current_task()
        ended = self.starting[task] = set()
        try:
            ident = self._turn_id(await self.request("turn/start", params))
            key = params["threadId"], ident
            if not self.closed and key not in ended:
                self.begun.setdefault(key, asyncio.Event())
            return ident
        finally:
            del self.starting[task]

    def dispatch(self, message):
        if message.get("method") in ("turn/started", "turn/completed"):
            params = message["params"]
            if params.get("threadId") is None:
                params["threadId"] = self.thread
            key = params["threadId"], self._turn_id(params)
            if message["method"] == "turn/started":
                self.begun[key].set()
            else:
                if ready := self.begun.pop(key, None):
                    ready.set()
                for ended in self.starting.values():
                    ended.add(key)
        super().dispatch(message)

    async def interrupt(self, thread_id, turn_id, timeout=30):
        """Codex answers turn/start before the turn runs, and refuses to interrupt it until it has said that it started."""
        key = thread_id, turn_id
        ready = self.begun.get(key)
        if ready is None:
            return
        try:
            async with asyncio.timeout(timeout):
                await ready.wait()
        except TimeoutError:
            raise RunnerFailure(self.TIMEOUT) from None
        if self.begun.get(key) is ready:
            await self.request("turn/interrupt", {"threadId": thread_id, "turnId": turn_id}, timeout)

    async def reply(self, method, params):
        reply = await self.ask_user(method, params)
        # Codex leaves it to its client to open the page an MCP server asks for.
        if method == "mcpServer/elicitation/request" and params.get("mode") == "url" and reply["action"] == "accept" and not (
                await open_page(params["url"])):
            return DECLINED[method]
        return reply

    async def next_event(self):
        event = await self.events.get()
        if event is None:
            raise RunnerFailure(self.closed)
        return event


async def handshake(server, client_info=CLIENT_INFO, *, experimental=True, **options):
    await server.request("initialize", {"clientInfo": client_info,
                                        **({"capabilities": {"experimentalApi": True}} if experimental else {})}, **options)
    await server.write({"method": "initialized"})


def refused(method, params):
    """(kind, what it was to do, its files, its folder) of an action Codex's own reviewer did not let through, else None."""
    if method != "item/autoApprovalReview/completed" or params["review"]["status"] not in ("denied", "timedOut"):
        return None
    action = params["action"]
    kind, files = action["type"], action.get("files") or []
    if kind in ("command", "execve"):
        return "execute", action["command"] if kind == "command" else shlex.join(action["argv"]), files, action.get("cwd")
    if kind == "applyPatch":
        return "edit", "Edit " + ", ".join(files), files, action.get("cwd")
    told = {"networkAccess": ("target",), "mcpToolCall": ("server", "toolName"), "writeStdin": ("stdin",)}.get(kind, ("reason", "permissions"))
    return "other", kind + ": " + " ".join(value if isinstance(value, str) else json.dumps(value) for key in told
                                           if (value := action.get(key))), files, None


def matches_turn(method, params, turn_id):
    """Codex cannot always say which turn an MCP server's question belongs to."""
    asked = params.get("turnId")
    return turn_id is not None and (asked == turn_id or method == "mcpServer/elicitation/request" and not asked)


def granted(method, params):
    """The reply that allows what Codex asks for with this request; None: it gets no card and is declined."""
    if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
        return {"decision": "accept"}
    if method == "item/permissions/requestApproval":
        return {"permissions": params.get("permissions") or {}, "scope": "turn"}
    if method == "mcpServer/elicitation/request":
        if params.get("mode") == "url":
            return {"action": "accept", "content": None}
        # A card has no fields to fill in.
        if not (params.get("requestedSchema") or {}).get("properties"):
            return {"action": "accept", "content": {}}
    return None
