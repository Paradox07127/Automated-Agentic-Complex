import asyncio
import json
from pathlib import Path

from infra.mcp_stdio import initialized

from .runner import PERMISSION_OPTIONS, McpRunner, form_declined, unchecked_words
from .stdio import RunnerFailure, StdioChild, open_page, refuse
from .tool_bridge import error_result
from .transport import add_usage, classify_failure, history_prompt

SERVER, TOOL_PREFIX = McpRunner.SERVER, McpRunner.TOOL_PREFIX
CLI_ENV = {"CLAUDE_CODE_SKIP_PROMPT_HISTORY": "1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
           # A request without a network is retried 300 times instead of 10. The two waits (ms) keep a busy service or a
           # used-up plan ending the turn as it does without the watchdog.
           "CLAUDE_CODE_RETRY_WATCHDOG": "1", "CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS": "160000",
           "CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS": "1"}
ISOLATED_ENV = {"ENABLE_TOOL_SEARCH": "false"}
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
# The CLI's own tool that takes the answer --json-schema asks for.
OUTPUT_TOOL = "StructuredOutput"
# settings.APPROVAL_MODES -> --permission-mode. Where auto cannot run, the CLI starts in default.
PERMISSION_MODES = {"auto": "auto", "ask": "default", "all": "bypassPermissions"}
ASK_INSTEAD = {"subtype": "set_permission_mode", "mode": PERMISSION_MODES["ask"]}


def cli_argv(cli, config):
    # The app's gateway decides about its own tools: without the rule auto mode's check judges them too, and may refuse them.
    argv = [cli, *STREAM_ARGS, "--include-partial-messages", "--allowedTools", "mcp__" + SERVER]
    if config.get("native_tools"):
        # Claude's own question tool would reach the user only as an allow/deny card; it asks through ask_user.
        blocked = ["AskUserQuestion", *(("WebSearch", "WebFetch") if config.get("web_access", "off") == "off" else ())]
        # User settings only: a project's could run its hooks without a card, and in a chat override the character persona.
        argv += ["--permission-mode", PERMISSION_MODES[config["approval_mode"]], "--permission-prompt-tool", "stdio",
                 "--setting-sources", "user", "--disallowedTools", ",".join(blocked)]
    else:
        # --setting-sources does not reach plugins CLAUDE_CODE_PLUGIN_DIRS loads; --safe-mode keeps them off.
        argv += [*ISOLATED_ARGS, "--safe-mode", "--permission-mode", "dontAsk", "--permission-prompts", "none"]
    if config.get("model"):
        argv.append("--model=" + config["model"])
    if config.get("effort"):
        argv += ["--effort", config["effort"]]
    if config.get("output_schema"):
        argv += ["--json-schema", json.dumps(config["output_schema"], ensure_ascii=False)]
    return argv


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


def user_message(text, session_id=None):
    return {"type": "user", "message": {"role": "user", "content": text}, "parent_tool_use_id": None,
            "session_id": session_id or "default"}


class ClaudeCli(StdioChild):
    UNAVAILABLE, EXITED, INVALID = "claude_cli_unavailable", "claude_cli_exited", "claude_invalid_protocol"
    TOO_LARGE, TIMEOUT = "claude_frame_too_large", "claude_control_timeout"

    def __init__(self, argv, env, cwd, on_message, *args, on_request=refuse, **options):
        """on_request(request) answers what the CLI asks: a tool call of the app's own server, or a permission."""
        super().__init__(argv, env, cwd, *args, **options)
        self.on_message, self.on_request = on_message, on_request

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
            self.serve(self.answer(message["request_id"], message["request"]))
        elif kind != "control_cancel_request":
            self.on_message(message)

    async def answer(self, request_id, request):
        try:
            answer = {"subtype": "success", "response": await self.on_request(request)}
        except Exception:
            answer = {"subtype": "error", "error": "Agentic Complex does not answer this request"}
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
        self.inventory_verified = False
        self.extra_tools = []
        self.permission_mode = None  # what the CLI says it runs in
        self.bypasses = self.config.get("approval_mode") == "all"  # only a CLI started so can run in that mode
        self.seen_tool_ids = set()
        self.abandoned = 0
        self.capabilities = ()  # as the CLI's init lists them
        self.untold = []  # what her model is told with the next message
        self.background = []  # ids of the commands and agents the CLI runs beside its turns
        self.total_cost_usd = 0.0

    async def start_client(self):
        env = {**self.env, **CLI_ENV, **({} if self.native else ISOLATED_ENV)}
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
        info = await self.client.control(request, timeout=120)
        servers = await self.client.control({"subtype": "mcp_set_servers", "servers": {
            SERVER: {"type": "sdk", "name": SERVER}}}, timeout=120)
        if SERVER not in (servers.get("added") or []) or (servers.get("errors") or {}).get(SERVER):
            raise RunnerFailure("claude_mcp_unavailable")
        extra = {"effort_applied": True} if config.get("effort") else {}
        self.emit({"type": "ready", "session_id": self.session_id, "model": self.model, "effort": config.get("effort"),
                   "tool_names": sorted(self.allowed_names), "tool_inventory_verified": self.inventory_verified,
                   "native_tools": self.native, "cli_version": info.get("claude_code_version"), **extra})

    async def cli_request(self, request):
        if request["subtype"] == "can_use_tool":
            allowed, reason = (False, None) if self.abandoned else await self.permission(request)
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
        if self.abandoned or run and "done" not in run:
            return error_result("run_cancelled")
        if run and not run["cancelled"] and not run["inventory"]:
            self.abort_turn(TOOL_INVENTORY_UNREPORTED)
            return error_result(TOOL_INVENTORY_UNREPORTED)
        return await super().mcp_call(name, args, call_id)

    async def elicitation(self, request):
        """The answer to what one of the user's MCP servers asks them during a call."""
        run, server, message, url = self.active, request["mcp_server_name"], request["message"], request.get("url")
        if not self.native or self.abandoned or not run or run["cancelled"] or "done" not in run:
            raise RunnerFailure("not_answered")
        if (request.get("requested_schema") or {}).get("properties"):
            if self.steerable(run):
                run["steered"] = True
                await self.client.write(user_message(form_declined(server, message), self.session_id))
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
        if not self.native or not run or run["cancelled"] or "done" not in run:
            return False, None
        if tool == "ExitPlanMode" and self.config["approval_mode"] != "ask":
            return True, None
        if tool.startswith(TOOL_PREFIX) and tool.removeprefix(TOOL_PREFIX) in self.allowed_names:
            return True, None
        option_id, reason = await self.permission_answer(run, {**call_card(tool, raw), "options": PERMISSION_OPTIONS})
        return option_id == "allow_once" and not run["cancelled"] and self.active is run, reason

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
        kind, run = message.get("type"), self.active
        if kind == "system" and message.get("subtype") == "init":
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
            self.inventory_verified = set(tools) == expected
            extra = sorted({*tools, *(message.get("slash_commands") or ()), *(message.get("skills") or ())} - expected)
            if extra != self.extra_tools:
                self.extra_tools = extra
                self.emit({"type": "extra_tools", "names": extra})
            # The CLI takes turns in order: while a cancelled turn's result is due, an init is that turn's.
            if run and "done" in run and not self.abandoned:
                run["inventory"] = True
            return
        if kind == "system" and message.get("subtype") == "background_tasks_changed":
            self.background = [task["task_id"] for task in message["tasks"]]
            return
        retry = kind == "system" and message.get("subtype") == "api_retry"
        if not retry and kind not in ("stream_event", "assistant", "user", "result"):
            return
        if self.abandoned:
            if kind == "result":
                self.abandoned -= 1
            return
        if not run or "done" not in run:
            return
        if kind in ("assistant", "user"):
            self.files(run, message["message"]["content"])
        if message.get("parent_tool_use_id") is not None:
            return
        if retry:
            if message["error_status"] is None:  # no HTTP response came
                self.network(run, False)
        elif kind == "user":
            self.tool_results(run, message["message"]["content"])
        # Each turn of the CLI starts with its init, so a restricted turn's output before that init's check is refused.
        elif not run["inventory"]:
            self.abort_turn(TOOL_INVENTORY_UNREPORTED)
        elif kind == "stream_event":
            self.network(run, True)
            self.stream_event(run, message["event"])
        elif kind == "assistant":
            self.assistant(run, message["message"], message.get("error"))
        elif not run["done"].done():
            run["done"].set_result(message)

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
            if block["type"] == "tool_use" and block["name"] in WRITES:
                run["writes"][block["id"]] = block["input"].get(WRITES[block["name"]])
            elif block["type"] == "tool_result":
                file = run["writes"].pop(block["tool_use_id"], None)
                if file and not block.get("is_error"):
                    self.wrote(run, [file])

    def tool_results(self, run, content):
        for block in content if isinstance(content, list) else ():
            name = run["tools"].pop(block.get("tool_use_id"), None)
            if name and not run["cancelled"]:
                ok = not block.get("is_error")
                self.emit({"type": "item", "run_id": run["id"], "item_id": block["tool_use_id"], "kind": "tool_call",
                           "name": name, "status": "completed", "ok": ok})

    def text(self, run, item_id, text):
        if run["cancelled"]:
            return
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
        run.update(text=[], text_items=[], completed=set(), errors=[], message=None, tools={}, writes={}, inventory=self.native,
                   declined=set(), steered=False, done=asyncio.get_running_loop().create_future())
        self.seen_tool_ids.clear()
        try:
            words = "\n\n".join([*self.untold, history_prompt(message["prompt"], message.get("history"))])
            self.untold.clear()
            await self.client.write(user_message(words, self.session_id))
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
                run["done"] = asyncio.get_running_loop().create_future()
                await self.client.write(user_message(words, self.session_id))
                result = await run["done"]
                usage = add_usage(usage, result_usage(result.get("usage") or {}))
            for item_id in run["text_items"]:
                self.complete(run, item_id)
            subtype, stop = result.get("subtype") or "failed", result.get("stop_reason")
            terminal = result.get("terminal_reason")
            status, said = result.get("api_error_status"), result.get("result") or ""
            success = result.get("is_error") is False and subtype == "success" and not run["cancelled"] and \
                stop != "refusal" and terminal in (None, "completed") and status is None
            total, cost = result.get("total_cost_usd"), None
            if total is not None:
                cost, self.total_cost_usd = total - self.total_cost_usd, total
            # Every message streams as the final answer, so the reply is all of them; result.result is only the last.
            text = (said if self.config.get("output_schema") else "".join(run["text"]) or said) if success else "".join(run["text"])
            errors = [*run["errors"], *(result.get("errors") or []), *([said] if result.get("is_error") else [])]
            outcome = "success" if success else "cancelled" if run["cancelled"] else \
                subtype if subtype != "success" else "failed"
            self.emit({"type": "result", "run_id": run["id"], "session_id": self.session_id, "model": self.model,
                       "success": success, "subtype": outcome, "text": text,
                       "usage": usage, "context_tokens": run.get("context_tokens"),
                       "cost_usd": cost,
                       "cost_source": None if cost is None else "sdk_estimate",
                       "stop_reason": stop,
                       "failure": None if success or run["cancelled"] else classify_failure(
                           " ".join(filter(None, (terminal, stop, subtype))), errors, status),
                       "error": None if success else outcome})
        except asyncio.CancelledError:
            if run["done"].cancelled():
                self.abandoned += 1
            self.emit({"type": "result", "run_id": run["id"], "success": False, "subtype": "cancelled"})
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            self.emit({"type": "error", "run_id": run["id"], "code": code, "failure": classify_failure(code),
                       "message": "Claude Code character harness failed"})
        finally:
            if self.active is run:
                self.active = None

    def steerable(self, run):
        """Whether a tool call of this turn runs: without one the CLI would start a turn of its own, whose output would reach the
        next run."""
        return not run["done"].done() and bool(run["tools"] or any(
            owner == run["id"] and not future.done() for owner, future in [*self.pending.values(), *self.permissions.values()]))

    async def steer(self, message):
        run = self.active
        if not run or run["id"] != message.get("run_id") or run["cancelled"]:
            return self.steer_result(message, "no_active_run")
        if not self.steerable(run):
            return self.steer_result(message, "not_steerable_now")
        run["steered"] = True
        try:
            await self.client.write(user_message(message.get("text"), self.session_id))
        except RunnerFailure:
            return self.steer_result(message, "steer_failed")
        self.steer_result(message)

    async def interrupt(self, run_id):
        if not self.cancel_active(run_id):
            return
        # What it still has queued, the end of a task too, would get a turn of its own, whose answer the next run would take for its own.
        # An older CLI cannot drop it: its session ends.
        if self.active["steered"] and "interrupt_cancel_queued_v1" not in self.capabilities:
            return self.abort_turn("cancelled")
        # By the time the request fails, run_task may be the next run's.
        task = self.run_task
        *_, answer = await asyncio.gather(*(self.client.control(request, timeout=2) for request in (
            *({"subtype": "stop_task", "task_id": ident} for ident in self.background),
            {"subtype": "interrupt", "cancel_queued": True})), return_exceptions=True)
        if isinstance(answer, RunnerFailure):
            task.cancel()
