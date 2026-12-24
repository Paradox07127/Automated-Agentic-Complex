import asyncio
from collections import deque
import json
import os
from pathlib import Path
import sys

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from character_agent.harness.acp_runner import (CLAUDE_TOOL_ENV, SERVER, TOOL_PREFIX, WEB_DISALLOWED, BridgedRunner,
                                                full_prompt)
from character_agent.harness.codex_runner import RunnerFailure, StdioChild, run_main
from character_agent.harness.tool_bridge import error_result
from character_agent.harness.transport import classify_failure

CLI_ENV = {**CLAUDE_TOOL_ENV, "CLAUDE_CODE_SKIP_PROMPT_HISTORY": "1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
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
# The CLI's own tool that takes the answer --json-schema asks for.
OUTPUT_TOOL = "StructuredOutput"
PERMISSION_TOOL = "agentic_complex_permission"
# --permission-prompt-tool is called with {tool_name, input, tool_use_id} and answers one text block of
# {"behavior": "allow"} or {"behavior": "deny", "message": ...}.
PERMISSION_DEFINITION = {"name": PERMISSION_TOOL, "description": "Ask the Agentic Complex user to approve a tool call",
                         "inputSchema": {"type": "object", "properties": {
                             "tool_name": {"type": "string"}, "input": {"type": "object"},
                             "tool_use_id": {"type": "string"}},
                             "required": ["tool_name", "input"]}}
PERMISSION_OPTIONS = [{"option_id": "allow_once", "name": "Allow", "kind": "allow_once"},
                      {"option_id": "reject_once", "name": "Reject", "kind": "reject_once"}]


def cli_argv(cli, config):
    argv = [cli, *STREAM_ARGS, "--include-partial-messages"]
    if config.get("native_tools"):
        # User settings only: project/local CLAUDE.md and settings must not override the character persona.
        # Claude's own question and plan tools would reach the user only as an allow/deny card; it asks through ask_user.
        blocked = ("AskUserQuestion", "ExitPlanMode", *WEB_DISALLOWED[config.get("web_access", "off")])
        argv += ["--permission-prompt-tool", TOOL_PREFIX + PERMISSION_TOOL, "--setting-sources", "user",
                 "--disallowedTools", ",".join(blocked)]
    else:
        # --setting-sources does not reach plugins CLAUDE_CODE_PLUGIN_DIRS loads; --safe-mode keeps them off.
        argv += [*ISOLATED_ARGS, "--safe-mode", "--permission-mode", "dontAsk", "--permission-prompts", "none",
                 "--allowedTools", "mcp__" + SERVER]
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


def tool_key(name, args):
    return name, json.dumps(args, sort_keys=True, ensure_ascii=False)


def user_message(text, session_id):
    return {"type": "user", "message": {"role": "user", "content": text}, "parent_tool_use_id": None,
            "session_id": session_id or "default"}


class ClaudeCli(StdioChild):
    UNAVAILABLE, EXITED, INVALID = "claude_cli_unavailable", "claude_cli_exited", "claude_invalid_protocol"
    TOO_LARGE, TIMEOUT = "claude_frame_too_large", "claude_control_timeout"

    def __init__(self, argv, env, cwd, on_message, on_exit):
        super().__init__(argv, env, cwd, on_exit)
        self.on_message = on_message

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
        self.end_tree()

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
            # Permission prompts are off and the runner registers no hook; anything the CLI asks is refused.
            asyncio.create_task(self.refuse(message.get("request_id")))
        elif kind != "control_cancel_request":
            self.on_message(message)

    async def refuse(self, request_id):
        try:
            await self.write({"type": "control_response", "response": {"subtype": "error", "request_id": request_id,
                                                                       "error": "Agentic Complex does not answer this request"}})
        except RunnerFailure:
            pass


class ClaudeRunner(BridgedRunner):
    def __init__(self):
        super().__init__()
        self.inventory_verified = False
        self.extra_tools = []
        self.aborted = False
        self.tool_ids = {}
        self.seen_tool_ids = set()
        self.abandoned = 0
        self.total_cost_usd = 0.0
        self.native = False

    async def start_client(self, config):
        self.config, self.native = config, bool(config.get("native_tools"))
        env = {**os.environ, **CLI_ENV, **({} if self.native else ISOLATED_ENV)}
        self.client = ClaudeCli(cli_argv(str(Path(config["cli_path"]).resolve()), config), env, self.work_dir(config),
                                self.cli_message, self.cli_exited)
        await self.client.start()

    async def initialize(self, message):
        config = self.config
        self.model = config.get("model") or ""
        command, args = await self.start_bridge(
            [tool if definition.get("deferred") else {**tool, "_meta": ALWAYS_LOAD}
             for definition, tool in zip(message["tools"], self.parse_tools(message["tools"]))] + ([PERMISSION_DEFINITION] if self.native else []),
            ".agentic-complex-claude-")
        request = {"subtype": "initialize"}
        if message["system_prompt"]:
            request["systemPrompt"] = message["system_prompt"]
        info = await self.client.control(request, timeout=120)
        servers = await self.client.control({"subtype": "mcp_set_servers", "servers": {
            SERVER: {"type": "stdio", "command": command, "args": args, "env": {}}}}, timeout=120)
        if SERVER not in (servers.get("added") or []) or (servers.get("errors") or {}).get(SERVER):
            raise RunnerFailure("claude_mcp_unavailable")
        extra = {"effort_applied": True} if config.get("effort") else {}
        self.emit({"type": "ready", "session_id": self.session_id, "model": self.model, "effort": config.get("effort"),
                   "tool_names": sorted(self.allowed_names), "tool_inventory_verified": self.inventory_verified,
                   "native_tools": self.native, "cli_version": info.get("claude_code_version"), **extra})
        self.ready_sent = True

    async def mcp_call(self, name, args):
        run = self.active
        if self.native and name == PERMISSION_TOOL and isinstance(args, dict):
            allowed, reason = (False, None) if self.abandoned else await self.permission(args)
            decision = {"behavior": "allow"} if allowed else \
                {"behavior": "deny", "message": reason or "The user did not allow this"}
            return {"content": [{"type": "text", "text": json.dumps(decision)}]}
        if self.abandoned or run and "done" not in run:
            return error_result("run_cancelled")
        if run and not run["cancelled"] and not run["inventory"]:
            self.abort_turn(TOOL_INVENTORY_UNREPORTED)
            return error_result(TOOL_INVENTORY_UNREPORTED)
        ids = self.tool_ids.get(tool_key(name, args))
        return await super().mcp_call(name, args, ids.popleft() if ids else None)

    async def permission(self, args):
        run, tool, raw = self.active, args.get("tool_name"), args.get("input")
        if not run or run["cancelled"] or "done" not in run or not isinstance(tool, str):
            return False, None
        if tool.startswith(TOOL_PREFIX) and tool.removeprefix(TOOL_PREFIX) in self.allowed_names:
            return True, None
        raw = raw if isinstance(raw, dict) else {}
        path, command = raw.get("file_path"), raw.get("command")
        option_id, reason = await self.permission_answer(run, {
            "title": (f"{tool}: {command}" if command else tool)[:500], "kind": None,
            "locations": [path] if isinstance(path, str) else None, "raw_input": raw, "options": PERMISSION_OPTIONS})
        return option_id == "allow_once" and not run["cancelled"] and self.active is run, reason

    def cli_message(self, message):
        kind, run = message.get("type"), self.active
        if kind == "system" and message.get("subtype") == "init":
            self.session_id = message.get("session_id") or self.session_id
            self.model = message.get("model") or self.model
            if self.native:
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
        retry = kind == "system" and message.get("subtype") == "api_retry"
        if not retry and kind not in ("stream_event", "assistant", "user", "result"):
            return
        if self.abandoned:
            if kind == "result":
                self.abandoned -= 1
            return
        if not run or "done" not in run or message.get("parent_tool_use_id") is not None:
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
        self.aborted = True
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
            if name != block["name"] and name in self.allowed_names:
                self.tool_ids.setdefault(tool_key(name, block["input"]), deque()).append(block["id"])
            elif not run["cancelled"]:
                run["tools"][block["id"]] = block["name"]
                summary = next((block["input"][key] for key in ("command", "file_path", "pattern")
                                if isinstance(block["input"].get(key), str)), None)
                self.emit({"type": "item", "run_id": run["id"], "item_id": block["id"], "kind": "tool_call",
                           "name": block["name"], "status": "started", **({"summary": summary[:200]} if summary else {})})
        if text and native["id"] not in run["text_items"]:
            self.text(run, native["id"], text)

    def tool_results(self, run, content):
        for block in content if isinstance(content, list) else ():
            name = run["tools"].pop(block.get("tool_use_id"), None)
            if name and not run["cancelled"]:
                ok = not block.get("is_error")
                self.emit({"type": "item", "run_id": run["id"], "item_id": block["tool_use_id"], "kind": "tool_call",
                           "name": name, "status": "completed", "ok": ok, "summary": "Tool completed" if ok else "Tool failed"})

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

    def cli_exited(self, code):
        if self.shutdown or self.aborted:
            return
        if not self.ready_sent:
            if self.bridge is None:
                self._accept({"type": "close"})
            return
        if self.active:
            done = self.active.get("done")
            if done and not done.done():
                done.set_exception(RunnerFailure(code))
            return
        self.emit({"type": "error", "code": code, "failure": classify_failure(code), "message": "Claude Code exited"})
        self._accept({"type": "close"})

    async def run(self, message):
        run = self.active
        run.update(text=[], text_items=[], completed=set(), errors=[], message=None, tools={}, inventory=self.native,
                   done=asyncio.get_running_loop().create_future())
        self.tool_ids.clear()
        self.seen_tool_ids.clear()
        try:
            await self.client.write(user_message(full_prompt(message), self.session_id))
            result = await run["done"]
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
                       "usage": result_usage(result.get("usage") or {}), "context_tokens": run.get("context_tokens"),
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
            if self.client.closed:
                self._accept({"type": "close"})
        finally:
            if self.active is run:
                self.active = None

    async def steer(self, message):
        run = self.active
        if not run or run["id"] != message.get("run_id") or run["cancelled"]:
            return self.steer_result(message, "no_active_run")
        # With no tool call running the CLI would start a turn of its own, whose output would reach the next run.
        if not run["tools"] and not any(owner == run["id"] and not future.done()
                                        for owner, future in [*self.pending.values(), *self.permissions.values()]):
            return self.steer_result(message, "not_steerable_now")
        try:
            await self.client.write(user_message(message.get("text"), self.session_id))
        except RunnerFailure:
            return self.steer_result(message, "steer_failed")
        self.steer_result(message)

    async def interrupt(self, run_id):
        if not self.cancel_active(run_id):
            return
        # By the time the request fails, run_task may be the next run's.
        task = self.run_task
        try:
            await self.client.control({"subtype": "interrupt"}, timeout=2)
        except RunnerFailure:
            task.cancel()


if __name__ == "__main__":
    run_main(ClaudeRunner())
