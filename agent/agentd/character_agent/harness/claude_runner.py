import asyncio
import json
import logging
import os
from pathlib import Path
import uuid

from infra.fault import slip
from infra.mcp_stdio import initialized

from .runner import PERMISSION_OPTIONS, McpRunner, form_declined, unchecked_words
from .stdio import RunnerFailure, StdioChild, open_page, refuse
from .tool_bridge import error_result
from .transport import STARTUP_TIMEOUT, add_usage, classify_failure, history_prompt

SERVER, TOOL_PREFIX = McpRunner.SERVER, McpRunner.TOOL_PREFIX
# Has the CLI say when no turn and no sub-agent of its own is left; an older one says so only when told by the second.
TURN_ENV = {"CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS": "1", "CLAUDE_CODE_BG_TASKS_REPORT_RUNNING": "1"}
CLI_ENV = {**TURN_ENV, "CLAUDE_CODE_SKIP_PROMPT_HISTORY": "1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
           # codex_hook_forward.py reads it: her own requests already open a card, and the user's hook would open a second one.
           "AGENTIC_COMPLEX_OWN_RUN": "1",
           # A request without a network is retried 300 times instead of 10. The two waits (ms) keep a busy service or a
           # used-up plan ending the turn as it does without the watchdog.
           "CLAUDE_CODE_RETRY_WATCHDOG": "1", "CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS": "160000",
           "CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS": "1"}
ISOLATED_ENV = {"ENABLE_TOOL_SEARCH": "false"}
# A chat goes without the user's CLAUDE.md, rules for coding, and without the CLI's tools for coding work alone, whose
# descriptions are longer than all of hers. A task keeps both.
CHAT_ENV = {"CLAUDE_CODE_DISABLE_CLAUDE_MDS": "1"}
CODING_TOOLS = ("Artifact", "Workflow", "ScheduleWakeup", "ReportFindings", "ListAgents")
# A write for an hour costs twice the input, one for 5 minutes 1.25 times. The messages of a session with one question come again only
# within its run. The CLI does not document the setting for them; one that does not know it keeps them as long as the instructions.
CACHE_ENV = {"all": {}, "instructions": {"CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL": "5m"}, "off": {"DISABLE_PROMPT_CACHING": "1"}}
# With its own tools the CLI loads an MCP tool when it is needed, except one marked so.
ALWAYS_LOAD = {"anthropic/alwaysLoad": True}
STREAM_ARGS = ("-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
               "--no-session-persistence", "--no-chrome")
ISOLATED_ARGS = ("--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands")
TOOL_INVENTORY_UNREPORTED = "tool_inventory_unreported"
# The CLI's own tools that can act; one in a restricted run's list means its start arguments did not work.
ACTING_TOOLS = {"Bash", "PowerShell", "Monitor", "REPL", "Read", "Glob", "Grep", "LSP", "Write", "Edit", "NotebookEdit",
                "Task", "Agent", "Workflow", "RemoteTrigger", "WebFetch", "WebSearch", "Artifact", "SendUserFile"}
# The CLI's own tools that write a file -> the argument that names it.
WRITES = {"Write": "file_path", "Edit": "file_path", "MultiEdit": "file_path", "NotebookEdit": "notebook_path"}
# The CLI's own tools that keep its list of steps, which the app shows as the run's plan.
PLAN_TOOLS = {"TodoWrite", "TaskCreate", "TaskUpdate"}
# The CLI's own tool that takes the answer --json-schema asks for.
OUTPUT_TOOL = "StructuredOutput"
# settings.APPROVAL_MODES -> --permission-mode. Where auto cannot run, the CLI starts in default.
PERMISSION_MODES = {"auto": "auto", "ask": "default", "all": "bypassPermissions"}
ASK_INSTEAD = {"subtype": "set_permission_mode", "mode": PERMISSION_MODES["ask"]}

# Each has the CLI run on a cloud's account instead.
CLOUDS = tuple("CLAUDE_CODE_USE_" + name for name in ("ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD", "BEDROCK", "FOUNDRY", "MANTLE", "VERTEX"))


def key_settings(command, address):
    """--settings for a CLI on an API key, which outrank the user's own: it runs `command` for the key, so that neither the key is in
    its environment nor the programs it starts see it."""
    return {"apiKeyHelper": command, "env": {**dict.fromkeys((*CLOUDS, "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"), ""), "ANTHROPIC_BASE_URL": address}}


def key_env(env):
    """env for a CLI with key_settings."""
    # With the entry point of Claude's desktop app, from which agentd may have been started, the CLI takes the sign-in before the key.
    other = (*CLOUDS, "CLAUDE_CODE_ENTRYPOINT")
    return {name: value for name, value in env.items() if not name.startswith("ANTHROPIC_") and name not in other}


def cli_argv(cli, config):
    # The app's gateway decides about its own tools: without the rule auto mode's check judges them too, and may refuse them.
    argv = [cli, *STREAM_ARGS, "--include-partial-messages", "--allowedTools", "mcp__" + SERVER]
    if config.get("native_tools"):
        # Claude's own question tool would reach the user only as an allow/deny card; it asks through ask_user.
        blocked = ["AskUserQuestion", *(("WebSearch", "WebFetch") if config.get("web_access", "off") == "off" else ()),
                   *(() if config.get("awaits_agents") else CODING_TOOLS)]
        # User settings only: a project's could run its hooks without a card, and in a chat override the character persona.
        argv += ["--permission-mode", PERMISSION_MODES[config["approval_mode"]], "--permission-prompt-tool", "stdio",
                 "--setting-sources", "user", "--disallowedTools", ",".join(blocked)]
    else:
        # --setting-sources does not reach plugins CLAUDE_CODE_PLUGIN_DIRS loads; --safe-mode keeps them off.
        argv += [*ISOLATED_ARGS, "--safe-mode", "--permission-mode", "dontAsk", "--permission-prompts", "none"]
    if config.get("settings"):
        argv += ["--settings", json.dumps(config["settings"])]
    if config.get("model"):
        argv.append("--model=" + config["model"])
    if config.get("effort"):
        argv += ["--effort", config["effort"]]
    if config.get("output_schema"):
        argv += ["--json-schema", json.dumps(config["output_schema"], ensure_ascii=False)]
    return argv


def successful(result):
    return (result.get("is_error") is False and result.get("subtype") == "success" and result.get("stop_reason") != "refusal"
            and result.get("terminal_reason") in (None, "completed") and result.get("api_error_status") is None)


def result_usage(usage):
    return {key: usage[key] for key in ("input_tokens", "output_tokens", "cache_read_input_tokens",
                                        "cache_creation_input_tokens", "cache_creation") if usage.get(key) is not None}


def call_card(tool, raw):
    """What an approval card shows of a call of one of the CLI's own tools."""
    if tool == "ExitPlanMode":
        return {"title": "", "kind": "switch_mode", "locations": None, "raw_input": raw.get("plan")}
    path, command = raw.get("file_path"), raw.get("command")
    return {"title": (f"{tool}: {command}" if command else tool)[:500], "kind": None,
            "locations": [path] if isinstance(path, str) else None, "raw_input": raw}


def call_words(tool, raw):
    return f"{tool}: " + (raw["command"] if isinstance(raw.get("command"), str) else json.dumps(raw, ensure_ascii=False))


def unchecked(denied):
    """Whether auto mode refused these calls without judging them, as its check does not run behind a gateway or in an outage. A
    call the user allows is then refused as well."""
    return any(call.get("auto_mode_unchecked") for call in denied)


def user_message(text, session_id=None, images=()):
    pictures = [{"type": "image", "source": {"type": "base64", "media_type": image["mimeType"], "data": image["data"]}} for image in images]
    return {"type": "user", "message": {"role": "user", "content": [*pictures, {"type": "text", "text": text}] if pictures else text},
            "parent_tool_use_id": None, "session_id": session_id or "default"}


class Turns:
    """What a CLI still does: the messages it has to answer, its sub-agents, and the turns it begins by itself."""

    def __init__(self):
        self.owed = {}  # uuid of a message without an answer -> whose it is
        self.taken = set()  # those of them it has read, or dropped, which the end of the turn answers
        self.beside = []  # ids of the commands and agents it runs beside its turns
        self.agents = []  # the sub-agents among them
        self.idle = True  # an older CLI does not tell
        self.tells = True  # whether it says which message it reads, answers or drops

    def give(self, message, owner=None):
        ident = str(uuid.uuid4())
        self.owed[ident] = owner
        return {**message, "uuid": ident}

    @property
    def busy(self):
        """Whether it goes on without another word. A command left running, such as a server, does not count."""
        return bool(self.owed or self.agents or not self.idle)

    def hear(self, message):
        """Whose messages this one of the CLI is about: at a turn's end those it answers. Empty in a turn that it began by itself."""
        kind, subtype, owed = message["type"], message.get("subtype"), list(self.owed)
        named = message.get("user_message_uuids") or [message.get("user_message_uuid")]
        if subtype == "background_tasks_changed":
            self.beside = [task["task_id"] for task in message["tasks"]]
            self.agents = [task["task_id"] for task in message["tasks"] if task["task_type"] == "local_agent" and not task.get("ambient")]
        elif subtype == "session_state_changed":
            self.idle = message["state"] == "idle"
        elif kind == "command_lifecycle" and message["state"] not in ("queued", "started"):
            self.taken.add(message["command_uuid"])
        elif subtype == "init":
            self.tells = "msg_lifecycle_v1" in message.get("capabilities", ())
        if subtype == "init" and not self.tells or kind == "result" and not message.get("origin") and (not self.tells or named == [None]):
            # It answers in order, and what else that run gave it with it.
            owner = next((self.owed[ident] for ident in (*named, *owed) if ident in self.owed), None)
            named = [ident for ident in owed if self.owed[ident] == owner]
        if kind != "result" and not (subtype == "session_state_changed" and self.idle):
            return {self.owed[ident] for ident in owed if ident in named}
        ended, self.taken = self.taken, set()
        return {self.owed.pop(ident) for ident in owed if ident in named or ident in ended}


class ClaudeCli(StdioChild):
    UNAVAILABLE, EXITED, INVALID = "claude_cli_unavailable", "claude_cli_exited", "claude_invalid_protocol"
    TOO_LARGE, TIMEOUT = "claude_frame_too_large", "claude_control_timeout"

    def __init__(self, argv, env, cwd, on_message, *args, on_request=refuse, **options):
        """on_request(request) answers what the CLI asks: a tool call of the app's own server, or a permission."""
        super().__init__(argv, env, cwd, *args, **options)
        self.on_message, self.on_request = on_message, on_request
        self.asked = {}  # request id -> the task that answers it

    async def control(self, request, timeout=30):
        self.next_id += 1
        request_id = "req_" + str(self.next_id)
        return await self.ask(request_id, {"type": "control_request", "request_id": request_id, "request": request},
                              timeout)

    def abort(self, failure):
        self.closed = failure
        for future in self.pending.values():
            if not future.done():
                future.set_exception(RunnerFailure(failure))
        self.signal()

    def dispatch(self, message):
        if self.closed:
            return
        kind = message.get("type")
        if kind == "control_response":
            response = message["response"]
            future = self.pending.get(response.get("request_id"))
            if future is None or future.done():
                return
            if response.get("subtype") == "success":
                future.set_result(response.get("response") or {})
            else:
                future.set_exception(RunnerFailure("claude_control_rejected"))
        elif kind == "control_request":
            self.asked[message["request_id"]] = self.serve(self.answer(message["request_id"], message["request"]))
        elif kind == "control_cancel_request":
            if task := self.asked.get(message["request_id"]):
                task.cancel()
        else:
            self.on_message(message)

    async def answer(self, request_id, request):
        try:
            answer = {"subtype": "success", "response": await self.on_request(request)}
        except Exception as error:
            logging.getLogger(__name__).info("request not answered: %s", type(error).__name__, extra=slip(error))
            answer = {"subtype": "error", "error": "Agentic Complex does not answer this request"}
        finally:
            self.asked.pop(request_id, None)
        try:
            await self.write({"type": "control_response", "response": {**answer, "request_id": request_id}})
        except RunnerFailure:
            pass


class ClaudeRunner(McpRunner):
    NAME = "Claude Code"

    def __init__(self, *args):
        super().__init__(*args)
        self.native = bool(self.config.get("native_tools"))
        self.tools = []
        self.extra_tools = []
        self.permission_mode = None  # what the CLI says it runs in
        self.bypasses = self.config.get("approval_mode") == "all"  # only a CLI started so can run in that mode
        self.seen_tool_ids = set()
        self.turns = Turns()
        self.turn = None  # the run whose message the CLI's turn answers; None for one that it began by itself, until it reads a message
        self.alone = []  # what it said in such a turn
        self.writes, self.alone_files, self.alone_tools = {}, [], set()
        self.asker = None  # the id of the last run whose message the CLI read, which its own turns go on from
        self.notice = None  # what the CLI last told the user aside: why a hook of theirs blocked a message, among others
        self.steps = {}  # of its plan: id -> {text, status}
        self.capabilities = ()  # as the CLI's init lists them
        self.untold = []  # what her model is told with the next message
        self.total_cost_usd = 0.0

    @property
    def at_work(self):
        return bool(self.turns.agents) or not self.turns.idle

    async def start_client(self):
        env = {**self.env, **CLI_ENV, **(ISOLATED_ENV if not self.native else {} if self.config.get("awaits_agents") else CHAT_ENV),
               **CACHE_ENV[self.config.get("cache", "all")]}
        self.client = ClaudeCli(cli_argv(str(Path(self.config["cli_path"]).resolve()), self.config), env, self.work_dir(),
                                self.cli_message, self.exited, on_request=self.cli_request)
        await self.client.start()

    async def initialize(self, message):
        config = self.config
        self.model = config.get("model") or ""
        self.tools = [tool if definition.get("deferred") else {**tool, "_meta": ALWAYS_LOAD}
                      for definition, tool in zip(message["tools"], self.parse_tools(message["tools"]))]
        request = {"subtype": "initialize"}
        if message["system_prompt"]:
            request["systemPrompt"] = message["system_prompt"]
        info = await self.client.control(request, timeout=STARTUP_TIMEOUT)
        servers = await self.client.control({"subtype": "mcp_set_servers", "servers": {
            SERVER: {"type": "sdk", "name": SERVER}}}, timeout=STARTUP_TIMEOUT)
        if SERVER not in (servers.get("added") or []) or (servers.get("errors") or {}).get(SERVER):
            raise RunnerFailure("claude_mcp_unavailable")
        extra = {"effort_applied": True} if config.get("effort") else {}
        self.emit({"type": "ready", "session_id": self.session_id, "model": self.model, "effort": config.get("effort"),
                   "tool_names": sorted(self.allowed_names), "tool_inventory_verified": False,
                   "cli_version": info.get("claude_code_version"), **extra})

    async def cli_request(self, request):
        if request["subtype"] == "can_use_tool":
            allowed, reason = await self.permission(request)
            if not allowed and self.active and "declined" in self.active:
                self.active["declined"].add(request["tool_use_id"])
            return {"behavior": "allow", "updatedInput": request["input"]} if allowed else \
                {"behavior": "deny", "message": reason or "The user did not allow this"}
        if request["subtype"] == "elicitation":
            return await self.elicitation(request)
        if request["subtype"] != "mcp_message" or request["server_name"] != SERVER:
            raise RunnerFailure("not_answered")
        message = request["message"]
        method, params = message.get("method"), message.get("params") or {}
        if method == "tools/call":
            result = await self.mcp_call(params["name"], params.get("arguments") or {},
                                         (params.get("_meta") or {}).get("claudecode/toolUseId"))
        else:
            result = initialized(SERVER, params) if method == "initialize" else {"tools": self.tools} if method == "tools/list" else {}
        return {"mcp_response": {"jsonrpc": "2.0", "id": message.get("id", 0), "result": result}}

    async def mcp_call(self, name, args, call_id=None):
        run = self.active
        if self.astray() or run and "done" not in run:
            return error_result("run_cancelled")
        if run and not run["cancelled"] and not run["inventory"]:
            self.abort_turn(TOOL_INVENTORY_UNREPORTED)
            return error_result(TOOL_INVENTORY_UNREPORTED)
        return await super().mcp_call(name, args, call_id)

    async def elicitation(self, request):
        """The answer to what one of the user's MCP servers asks them during a call."""
        run, server, message, url = self.active, request["mcp_server_name"], request["message"], request.get("url")
        if not self.native or self.astray() or not run or run["cancelled"] or "done" not in run:
            raise RunnerFailure("not_answered")
        if (request.get("requested_schema") or {}).get("properties"):
            if self.steerable(run):
                run["steered"] = True
                await self.client.write(self.turns.give(user_message(form_declined(server, message), self.session_id), run["id"]))
            else:  # an agent that runs beside the turn called the server
                self.untold.append(form_declined(server, message))
            return {"action": "decline"}
        option_id, _ = await self.permission_answer(run, {
            "title": ": ".join(filter(None, (server, message, url)))[:500], "kind": "other", "locations": None,
            "raw_input": {"serverName": server, "message": message, **({"url": url} if url else {})}, "options": PERMISSION_OPTIONS,
            "for_user": True})
        if option_id != "allow_once" or run["cancelled"] or self.active is not run or url and not await open_page(url):
            return {"action": "decline"}
        return {"action": "accept"} if url else {"action": "accept", "content": {}}

    async def permission(self, request):
        run, tool, raw = self.active, request["tool_name"], request["input"]
        # In a chat, a sub-agent that works on beside its turns and a turn it began by itself outlive the run they come from.
        beside = not (run and run.get("awaits_agents")) and (self.turn is None or request.get("agent_id") in self.turns.agents)
        if not self.native or not beside and (self.astray() or not run or "done" not in run) or run and run["cancelled"]:
            return False, None
        if tool == "ExitPlanMode" and self.config["approval_mode"] != "ask":
            return True, None
        if tool.startswith(TOOL_PREFIX) and tool.removeprefix(TOOL_PREFIX) in self.allowed_names:
            return True, None
        card = {**call_card(tool, raw), "options": PERMISSION_OPTIONS}
        if beside:
            option_id, reason = await self.permission_answer({"id": self.asker}, {**card, "beside": True})
            return option_id == "allow_once", reason
        option_id, reason = await self.permission_answer(run, card)
        return option_id == "allow_once" and not run["cancelled"] and self.active is run, reason

    def astray(self):
        """Whether the CLI still works on the message of a run that is over."""
        return self.turn is not None and self.turn != (self.active or {}).get("id")

    def runs_in(self, permission_mode):
        if permission_mode != self.permission_mode:
            self.permission_mode = permission_mode
            self.emit({"type": "approval_mode", "mode": next(
                (mode for mode, flag in PERMISSION_MODES.items() if flag == permission_mode), "ask")})

    async def apply_approval_mode(self):
        if not self.native:
            return
        mode = self.config["approval_mode"]
        # One that cannot let all through asks about all, and the app says yes to it.
        flag = PERMISSION_MODES["ask" if mode == "all" and not self.bypasses else mode]
        try:
            await self.client.control({"subtype": "set_permission_mode", "mode": flag})
        except RunnerFailure:  # not a mode for its model or company
            if self.client.closed:
                return
            mode, flag = "ask", ASK_INSTEAD["mode"]
            await self.client.control(ASK_INSTEAD)
        self.permission_mode = flag
        self.emit({"type": "approval_mode", "mode": mode})

    def cli_message(self, message):
        kind, run, about = message.get("type"), self.active, self.turns.hear(message)
        subtype, run = kind == "system" and message.get("subtype"), run if run and "done" in run else None
        if subtype == "init":
            self.turn, self.alone = None, []
            self.start_turn(message, run)
        if about and (subtype == "init" or kind in ("stream_event", "assistant")) and self.turn not in about:
            self.tell_alone()  # it read the message inside a turn of its own, whose words end here
            self.turn = run["id"] if run and run["id"] in about else next(iter(about))
        if run and run["id"] in about:
            self.asker = run["id"]
        if kind == "result":
            self.turn_over(message, run, about)
        elif subtype == "informational":
            self.notice = message.get("content")
        elif subtype == "api_retry":
            if self.config.get("settings") and message["error_status"] == 401:  # it would offer the same key for minutes
                if run and not run["done"].done():
                    run["done"].set_exception(RunnerFailure("credentials_rejected"))
                self.client.abort("credentials_rejected")
            elif run and message["error_status"] is None:  # no HTTP response came
                self.network(run, False)
        elif run and (run["awaits_agents"] or self.turn == run["id"]):
            self.follow(run, message)
        elif self.turn is None and kind in ("assistant", "user"):
            content = message["message"]["content"]
            self.files(None, content)
            if kind == "assistant" and message.get("parent_tool_use_id") is None and not message.get("error"):
                self.alone += [block["text"] for block in content if block["type"] == "text"]
        if run:
            self.settle(run)

    def start_turn(self, message, run):
        """The init that each turn of the CLI starts with."""
        self.session_id = message.get("session_id") or self.session_id
        self.model = message.get("model") or self.model
        self.capabilities = message.get("capabilities") or ()
        if self.native:
            self.runs_in(message["permissionMode"])
            return
        tools = message.get("tools")
        if not isinstance(tools, list):
            self.abort_turn(TOOL_INVENTORY_UNREPORTED)
            return
        if ACTING_TOOLS.intersection(tools):
            self.abort_turn("tool_inventory_mismatch")
            return
        expected = {TOOL_PREFIX + name for name in self.allowed_names}
        if self.config.get("output_schema"):
            expected.add(OUTPUT_TOOL)
        extra = sorted({*tools, *(message.get("slash_commands") or ()), *(message.get("skills") or ())} - expected)
        if extra != self.extra_tools:
            self.extra_tools = extra
            self.emit({"type": "extra_tools", "names": extra})
        # The CLI takes messages in order: while it owes one of an earlier run, an init is that run's.
        if run and {*self.turns.owed.values()} <= {run["id"]}:
            run["inventory"] = True

    def follow(self, run, message):
        """What the CLI says and does in a turn of the run."""
        kind = message["type"]
        if kind not in ("stream_event", "assistant", "user"):
            return
        if kind in ("assistant", "user"):
            self.files(run, message["message"]["content"])
        if message.get("parent_tool_use_id") is not None:
            return
        if kind == "user":
            self.tool_results(run, message)
        # Each turn of the CLI starts with its init, so a restricted turn's output before that init's check is refused.
        elif not run["inventory"]:
            self.abort_turn(TOOL_INVENTORY_UNREPORTED)
        elif kind == "stream_event":
            self.network(run, True)
            self.stream_event(run, message["event"])
        else:
            self.assistant(run, message["message"], message.get("error"))

    def turn_over(self, message, run, about):
        mine = run is not None and (run["awaits_agents"] or run["id"] in about)
        if mine and not run["inventory"]:
            self.abort_turn(TOOL_INVENTORY_UNREPORTED)
            return
        if self.turn is None and not (run and run["awaits_agents"]):
            blocked = mine and message.get("origin")  # a hook of the user's kept the message from the model, in a turn that was not its own
            if blocked or not mine:
                self.tell_alone(message)
                message = {"subtype": "success", "is_error": False, "result": self.notice}
        self.turn = None
        if mine:
            self.hold(run, message)

    def tell_alone(self, result=None):
        """What the CLI said in a turn that it began by itself; result: the turn's own, None where it goes on for a run."""
        text, self.alone, spent = "\n\n".join(self.alone), [], {}
        if result:
            spent = {"usage": result_usage(result.get("usage") or {}), "cost_usd": self.cost(result)}
            text = "" if result.get("is_error") else text
        files, tools = self.alone_files, self.alone_tools
        self.alone_files, self.alone_tools = [], set()
        if text or files or result and result.get("num_turns"):
            self.emit({"type": "own_turn", "run_id": self.asker, "text": text, "files": files, "tools": list(tools),
                       "folder": self.config.get("workspace_dir"),
                       "model": self.model, "usage": {}, "cost_usd": None, **spent})

    def cost(self, result):
        """What this result adds to what the session has cost."""
        total = result.get("total_cost_usd")
        if total is None:
            return None
        cost, self.total_cost_usd = total - self.total_cost_usd, total
        return cost

    def hold(self, run, message):
        """Keeps a result until the run ends: the last turn's, with what all of them used and were refused."""
        held = run["result"] or {}
        if held and successful(message) and not message.get("num_turns") and not message.get("result"):
            message = {**held, "usage": message.get("usage"), "permission_denials": message.get("permission_denials")}
        run["result"] = {**message, "usage": add_usage(result_usage(held.get("usage") or {}), result_usage(message.get("usage") or {})),
                         "permission_denials": [*(held.get("permission_denials") or ()), *(message.get("permission_denials") or ())]}
        run["turn_over"] = run["awaits_agents"]

    def settle(self, run):
        """Ends the run once it has its result and nothing of it goes on: at once when it was stopped, or failed with no word left to read."""
        if run["cancelled"] and self.turns.idle and run["id"] not in self.turns.owed.values():
            run["result"] = run["result"] or {"subtype": "cancelled"}
        result = run["result"]
        if result is None or run["done"].done():
            return
        unread = run["id"] in self.turns.owed.values()
        if run["cancelled"] or not unread and (result.get("is_error") is not False or not run["awaits_agents"] or not self.turns.busy):
            run["done"].set_result(result)

    def abort_turn(self, failure):
        self.client.abort(failure)
        run = self.active
        if run and "done" in run and not run["done"].done():
            self.cancel_active(run["id"])
            run["done"].set_exception(RunnerFailure(failure))

    def stream_event(self, run, event):
        kind = event.get("type")
        if kind == "message_start":
            native = event["message"]
            run["message"] = native["id"]
            usage = native.get("usage") or {}
            run["context_tokens"] = sum(usage.get(k) or 0 for k in (
                "input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
        elif kind == "content_block_delta" and event["delta"].get("type") == "text_delta":
            self.text(run, run["message"], event["delta"]["text"])
        elif kind == "message_stop":
            self.complete(run, run["message"])

    def assistant(self, run, native, error):
        text = "".join(block["text"] for block in native["content"] if block["type"] == "text")
        if error:
            run["errors"].extend([error, text])
            return
        if not (native.get("model") or "<").startswith("<"):
            self.model = native["model"]
        for block in native["content"]:
            if block["type"] != "tool_use" or block["id"] in self.seen_tool_ids:
                continue
            name = block["name"].removeprefix(TOOL_PREFIX)
            self.seen_tool_ids.add(block["id"])
            if name in PLAN_TOOLS:
                run["planned"][block["id"]] = block["input"]
                continue
            if (name == block["name"] or name not in self.allowed_names) and not run["cancelled"]:
                run["tools"][block["id"]] = block["name"]
                summary = next((block["input"][key] for key in ("command", "file_path", "pattern")
                                if isinstance(block["input"].get(key), str)), None)
                self.emit({"type": "item", "run_id": run["id"], "item_id": block["id"], "kind": "tool_call",
                           "name": block["name"], "status": "started", **({"summary": summary[:200]} if summary else {})})
        if text and native["id"] not in run["text_items"]:
            self.text(run, native["id"], text)

    def files(self, run, content):
        """A subagent's too."""
        for block in content if isinstance(content, list) else ():
            if block["type"] == "tool_use":
                if run is None:
                    self.alone_tools.add(block["name"])
                if block["name"] in WRITES:
                    self.writes[block["id"]] = block["input"].get(WRITES[block["name"]])
            elif block["type"] == "tool_result":
                file = self.writes.pop(block["tool_use_id"], None)
                if file and not block.get("is_error"):
                    if run is None:
                        self.alone_files.append(os.path.join(self.config["workspace_dir"], file))
                    else:
                        self.wrote(run, [file])

    def tool_results(self, run, message):
        content = message["message"]["content"]
        for block in content if isinstance(content, list) else ():
            planned = run["planned"].pop(block.get("tool_use_id"), None)
            if planned is not None and not block.get("is_error"):
                self.plan(run, planned, message["tool_use_result"])
            name = run["tools"].pop(block.get("tool_use_id"), None)
            if name and not run["cancelled"]:
                ok = not block.get("is_error")
                self.emit({"type": "item", "run_id": run["id"], "item_id": block["tool_use_id"], "kind": "tool_call",
                           "name": name, "status": "completed", "ok": ok})

    def plan(self, run, call, result):
        """Takes over a call of PLAN_TOOLS that went through."""
        if "todos" in call:
            self.steps = {place: {"text": todo["content"], "status": todo["status"]} for place, todo in enumerate(call["todos"])}
        elif "taskId" not in call:
            self.steps[result["task"]["id"]] = {"text": call["subject"], "status": "pending"}
        elif call.get("status") == "deleted":
            self.steps.pop(call["taskId"], None)
        else:
            step = self.steps.setdefault(call["taskId"], {"text": "", "status": "pending"})
            step.update({key: call[name] for key, name in (("text", "subject"), ("status", "status")) if call.get(name)})
        if not run["cancelled"]:
            self.emit({"type": "plan", "run_id": run["id"], "title": None, "steps": [*map(dict, self.steps.values())], "source": "claude"})

    def text(self, run, item_id, text):
        if run["cancelled"]:
            return
        if run["turn_over"]:
            run["text"].clear()
            run["turn_over"] = False
        fields = {"item_id": item_id, "kind": "assistant_text", "phase": "final"}
        if item_id not in run["text_items"]:
            run["text_items"].append(item_id)
            self.emit({"type": "item", "run_id": run["id"], **fields, "status": "started"})
        run["text"].append(text)
        self.emit({"type": "text_delta", "run_id": run["id"], **fields, "status": "delta", "text": text})

    def complete(self, run, item_id):
        if item_id in run["text_items"] and item_id not in run["completed"] and not run["cancelled"]:
            run["completed"].add(item_id)
            self.emit({"type": "item", "run_id": run["id"], "item_id": item_id, "kind": "assistant_text",
                       "phase": "final", "status": "completed"})

    def exited(self, failure):
        super().exited(failure)
        done = (self.active or {}).get("done")
        if done and not done.done():
            done.set_exception(RunnerFailure(failure))

    async def run(self, message):
        run = self.active
        run.update(text=[], text_items=[], completed=set(), errors=[], message=None, tools={}, inventory=self.native,
                   declined=set(), steered=False, planned={}, awaits_agents=bool(self.config.get("awaits_agents")), result=None, turn_over=False,
                   done=asyncio.get_running_loop().create_future())
        self.seen_tool_ids.clear()
        if self.asker != run["id"]:
            self.steps = {ident: step for ident, step in self.steps.items() if step["status"] != "completed"}
        try:
            words = "\n\n".join([*self.untold, history_prompt(message["prompt"], message.get("history"))])
            self.untold.clear()
            await self.client.write(self.turns.give(user_message(words, self.session_id, message.get("images", ())), run["id"]))
            result = await run["done"]
            usage = result_usage(result.get("usage") or {})
            while True:
                denied = [call for call in (result.get("permission_denials") or () if self.permission_mode == "auto" else ())
                          if call["tool_use_id"] not in run["declined"]]
                calls = {call_words(call["tool_name"], call["tool_input"]): call_card(call["tool_name"], call["tool_input"]) for call in denied}
                if unchecked(denied):
                    await self.client.control(ASK_INSTEAD)
                    self.runs_in(ASK_INSTEAD["mode"])
                    words = None if run["cancelled"] else unchecked_words(calls)
                else:
                    words = await self.allowed_after_all(run, calls)
                if not words:
                    break
                run["done"], run["result"] = asyncio.get_running_loop().create_future(), None
                await self.client.write(self.turns.give(user_message(words, self.session_id), run["id"]))
                result = await run["done"]
                usage = add_usage(usage, result_usage(result.get("usage") or {}))
            for item_id in run["text_items"]:
                self.complete(run, item_id)
            subtype, stop = result.get("subtype") or "failed", result.get("stop_reason")
            terminal = result.get("terminal_reason")
            status, said = result.get("api_error_status"), result.get("result") or ""
            success = successful(result) and not run["cancelled"]
            cost = self.cost(result)
            # Every message streams as the final answer, so the reply is all of them; result.result is only the last.
            text = (said if self.config.get("output_schema") else "".join(run["text"]) or said) if success else "".join(run["text"])
            errors = [*run["errors"], *(result.get("errors") or []), *([said] if result.get("is_error") else [])]
            outcome = "success" if success else "cancelled" if run["cancelled"] else \
                subtype if subtype != "success" else "failed"
            self.emit({"type": "result", "run_id": run["id"], "session_id": self.session_id, "model": self.model,
                       "success": success, "subtype": outcome, "text": text,
                       "usage": usage, "context_tokens": run.get("context_tokens"),
                       "cost_usd": cost,
                       "stop_reason": stop,
                       "failure": None if success or run["cancelled"] else classify_failure(
                           " ".join(filter(None, (terminal, stop, subtype))), errors, status, auth_source=self.config.get("auth_mode")),
                       "error": None if success else outcome})
        except asyncio.CancelledError:
            self.emit({"type": "error", "run_id": run["id"], "code": "cancelled"})
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            logging.getLogger(__name__).info("run failed: %s", code, extra=slip(error))
            self.emit({"type": "error", "run_id": run["id"], "code": code, "failure": classify_failure(code),
                       "message": "Claude Code character harness failed"})
        finally:
            if self.active is run:
                self.active = None

    def steerable(self, run):
        """Whether the CLI reads a word soon: at the end of a tool call that runs, or at once while only a sub-agent works."""
        return not run["done"].done() and bool(run["tools"] or run["result"] or any(
            owner == run["id"] and not future.done() for owner, future in [*self.pending.values(), *self.permissions.values()]))

    async def steer(self, message):
        run = self.active
        if not run or run["id"] != message.get("run_id") or run["cancelled"]:
            return self.steer_result(message, "no_active_run")
        if not self.steerable(run):
            return self.steer_result(message, "not_steerable_now")
        run["steered"] = True
        try:
            await self.client.write(self.turns.give(user_message(message.get("text"), self.session_id), run["id"]))
        except RunnerFailure:
            return self.steer_result(message, "steer_failed")
        self.steer_result(message)

    async def interrupt(self, run_id):
        """run_id None: the user stops what goes on after a run. It ends the sub-agents, not a server left running."""
        if run_id is None and not self.active:
            self.withdraw_permissions()
            await self.client.control({"subtype": "interrupt", "cancel_queued": True}, timeout=2)
            return
        if not self.cancel_active(run_id):
            return
        # What it still has queued, the end of a task too, would get a turn of its own, and an older CLI cannot drop it; and while only a
        # sub-agent works there is no turn to interrupt. The session ends then.
        if self.active["steered"] and "interrupt_cancel_queued_v1" not in self.capabilities \
                or self.active["awaits_agents"] and self.active["result"]:
            return self.abort_turn("cancelled")
        # By the time the request fails, run_task may be the next run's.
        task = self.run_task
        try:
            await self.client.control({"subtype": "interrupt", "cancel_queued": True}, timeout=2)
        except RunnerFailure:
            task.cancel()
        # The interrupt ends the sub-agents. The CLI would begin a turn of its own about one that was stopped before it.
        await asyncio.gather(*(self.client.control({"subtype": "stop_task", "task_id": ident}, timeout=2) for ident in self.turns.beside),
                             return_exceptions=True)
