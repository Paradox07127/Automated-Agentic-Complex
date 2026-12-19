"""C8 runner for the local Claude Code CLI over its headless stream-json protocol.

Endfield's tools reach `claude -p` through tool_bridge.py, a stdio MCP server the CLI
launches itself, which calls back into this process over a private IPC endpoint guarded
by a per-process token. With config native_tools the CLI keeps its own tools, the user's
user-level settings and MCP servers, works in config workspace_dir, ignores project/local
settings and auto-memory, keeps the character's system prompt authoritative, and asks the
bridge's permission tool, which becomes a permission_request frame. Without it the CLI has
no built-in tools, settings sources or MCP server but Endfield's, only the bridge's tools
are allowed and nothing that would prompt for permission is asked.
The CLI owns its login.
"""
import asyncio
from collections import OrderedDict, deque
import json
import logging
import os
from pathlib import Path
import secrets
import shutil
import sys

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from character_agent.harness.acp_runner import WEB_DISALLOWED, ask_user_prompt, mcp_result
    from character_agent.harness.codex_runner import Runner, RunnerFailure, TOOL_NAME, end_child, preview_input
    from character_agent.harness.tool_bridge import BridgeServer
    from character_agent.harness.transport import MAX_FRAME, classify_failure, history_prompt
else:
    from .acp_runner import WEB_DISALLOWED, ask_user_prompt, mcp_result
    from .codex_runner import Runner, RunnerFailure, TOOL_NAME, end_child, preview_input
    from .tool_bridge import BridgeServer
    from .transport import MAX_FRAME, classify_failure, history_prompt
from infra.platform import new_group_options, release_group, signal_group, track_group

SERVER = "agentic_complex"
TOOL_PREFIX = f"mcp__{SERVER}__"
MAX_SEEN_TOOL_IDS = 4096
CLI_EXITED = "claude_cli_exited"
CLI_ENV = {"CLAUDE_CODE_SKIP_PROMPT_HISTORY": "1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"}
ISOLATED_ENV = {"ENABLE_TOOL_SEARCH": "false"}
PERMISSION_TOOL = "endfield_permission"
# --permission-prompt-tool is called with {tool_name, input, tool_use_id} and answers one text block of
# {"behavior": "allow"} or {"behavior": "deny", "message": ...}.
PERMISSION_SCHEMA = {"type": "object", "properties": {"tool_name": {"type": "string"}, "input": {"type": "object"},
                                                      "tool_use_id": {"type": "string"}}, "required": ["tool_name", "input"]}
PERMISSION_OPTIONS = [{"option_id": "allow_once", "name": "Allow", "kind": "allow_once"},
                      {"option_id": "reject_once", "name": "Reject", "kind": "reject_once"}]
USAGE_KEYS = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")


def cli_argv(cli, config):
    """Without the system prompt and Endfield's MCP server: initialize and mcp_set_servers give those, so a CLI can
    start before its first init."""
    native = config.get("native_tools") is True
    argv = [cli, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--include-partial-messages"]
    if native:
        # User settings only: project/local CLAUDE.md and settings must not override the character persona.
        argv += ["--permission-prompt-tool", TOOL_PREFIX + PERMISSION_TOOL, "--setting-sources", "user",
                 "--no-session-persistence", "--no-chrome"]
        # Claude's own question and plan tools would reach the user only as an allow/deny card; it asks through ask_user.
        blocked = ("AskUserQuestion", "ExitPlanMode", *WEB_DISALLOWED[config.get("web_access", "off")])
        argv += ["--disallowedTools", ",".join(blocked)]
    else:
        # The server serves only the init's tools.
        argv += ["--tools", "", "--strict-mcp-config",
                 "--permission-mode", "dontAsk", "--permission-prompts", "none", "--setting-sources", "",
                 "--no-session-persistence", "--no-chrome", "--disable-slash-commands", "--allowedTools", "mcp__" + SERVER]
    if config.get("model"):
        argv.append("--model=" + config["model"])
    if config.get("effort"):
        argv += ["--effort", config["effort"]]
    return argv


def result_usage(usage):
    return {key: usage[key] for key in USAGE_KEYS if isinstance(usage, dict) and
            isinstance(usage.get(key), int) and not isinstance(usage.get(key), bool)}


def tool_key(name, args):
    return name, json.dumps(args, sort_keys=True, ensure_ascii=False)


class ClaudeCli:
    """stream-json over the CLI's stdio, one JSON message per line each way; control requests carry a request_id."""

    def __init__(self, argv, env, cwd, on_message, on_exit):
        self.argv, self.env, self.cwd = argv, env, cwd
        self.on_message, self.on_exit = on_message, on_exit
        self.proc = None
        self.pending = {}
        self.write_lock = asyncio.Lock()
        self.next_id = 0
        self.reader = None
        self.closed = None

    async def start(self):
        try:
            self.proc = await asyncio.create_subprocess_exec(*self.argv, cwd=self.cwd, env=self.env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                limit=MAX_FRAME, **new_group_options())
        except OSError:
            raise RunnerFailure("claude_cli_unavailable") from None
        track_group(self.proc)
        self.reader = asyncio.create_task(self.read())

    async def write(self, message):
        if self.closed:
            raise RunnerFailure(self.closed)
        raw = json.dumps(message, ensure_ascii=False, allow_nan=False).encode() + b"\n"
        if len(raw) > MAX_FRAME:
            raise RunnerFailure("claude_frame_too_large")
        async with self.write_lock:
            try:
                self.proc.stdin.write(raw)
                await self.proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                raise RunnerFailure(CLI_EXITED) from None

    async def control(self, request, timeout=30):
        self.next_id += 1
        request_id = "req_" + str(self.next_id)
        future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        try:
            await self.write({"type": "control_request", "request_id": request_id, "request": request})
            return await asyncio.wait_for(future, timeout)
        except asyncio.TimeoutError:
            raise RunnerFailure("claude_control_timeout") from None
        finally:
            self.pending.pop(request_id, None)

    async def read(self):
        failure = CLI_EXITED
        try:
            while True:
                raw = await self.proc.stdout.readline()
                if not raw:
                    break
                message = json.loads(raw)
                if not isinstance(message, dict):
                    raise ValueError("not an object")
                kind = message.get("type")
                if kind == "control_response":
                    response = message.get("response") if isinstance(message.get("response"), dict) else {}
                    future = self.pending.get(response.get("request_id"))
                    if future is None or future.done():
                        continue
                    if response.get("subtype") == "success":
                        future.set_result(response.get("response") if isinstance(response.get("response"), dict) else {})
                    else:
                        future.set_exception(RunnerFailure("claude_control_rejected"))
                elif kind == "control_request":
                    # Permission prompts are off and the runner registers no hook; anything the CLI asks is refused.
                    asyncio.create_task(self.refuse(message.get("request_id")))
                elif kind != "control_cancel_request":
                    self.on_message(message)
        except ValueError:
            failure = "claude_invalid_protocol"
        finally:
            self.closed = failure
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(RunnerFailure(failure))
            self.on_exit(failure)

    async def refuse(self, request_id):
        try:
            await self.write({"type": "control_response", "response": {"subtype": "error", "request_id": request_id,
                                                                       "error": "Agentic Complex does not answer this request"}})
        except RunnerFailure:
            pass

    def end_tree(self, force=False):
        if not self.proc:
            return
        try:
            signal_group(self.proc, force)
        except (ProcessLookupError, PermissionError):
            pass
        if force:
            release_group(self.proc)

    async def disconnect(self):
        if self.proc:
            await end_child(self.proc, self.end_tree)
            # What the CLI started, such as its MCP servers, may outlive it.
            self.end_tree(force=True)
        if self.reader and not self.reader.done():
            self.reader.cancel()


class ClaudeRunner(Runner):
    def __init__(self):
        super().__init__()
        self.session_id = None
        self.model = ""
        self.tools = []
        self.inventory_verified = False
        self.ready_sent = False
        # (tool name, canonical args) -> tool_use ids the CLI announced and has not yet called through the bridge.
        self.tool_ids = {}
        self.seen_tool_ids = OrderedDict()
        # Cancelled turns the CLI did not stop and has not yet sent the result of; their output belongs to no run.
        self.abandoned = 0
        self.total_cost_usd = 0.0
        self.workspace = None
        self.bridge = None
        self.native = False

    def capabilities(self):
        return {"cancel": "native", "tool_injection": "mcp_stdio", "builtin_tools": "unverified",
                "system_prompt": "native", "usage": "usd", "event_scope": "session", "native_questions": False,
                "steer": "native"}

    async def prewarm(self, message):
        """Start the CLI for this config; the init that follows gives it that init's system prompt and tools."""
        if self.client is not None:
            raise RunnerFailure("already_initialized")
        await self.start_cli(message.get("config", {}))

    async def start_cli(self, config):
        self.config = config
        cli, state_dir = config.get("cli_path"), config.get("state_dir")
        self.native = config.get("native_tools") is True
        if not isinstance(cli, str) or not os.path.isabs(cli):
            raise RunnerFailure("local_cli_path_required")
        if not isinstance(state_dir, str) or not os.path.isabs(state_dir):
            raise RunnerFailure("invalid_state_dir")
        if self.native and (not isinstance(config.get("workspace_dir"), str) or not os.path.isabs(config["workspace_dir"])):
            raise RunnerFailure("invalid_workspace_dir")
        if self.native:
            # The user's Workspace outlives this runner.
            cwd = Path(config["workspace_dir"]).resolve()
        else:
            cwd = self.workspace = Path(state_dir).resolve() / "workspace" / secrets.token_hex(8)
            cwd.mkdir(mode=0o700, parents=True)
        env = {**os.environ, **CLI_ENV, **({} if self.native else ISOLATED_ENV)}
        self.client = ClaudeCli(cli_argv(str(Path(cli).resolve()), config), env, str(cwd), self.cli_message,
                                self.cli_exited)
        await self.client.start()

    async def initialize(self, message):
        if self.bridge is not None:
            raise RunnerFailure("already_initialized")
        if self.client is None:
            await self.start_cli(message.get("config", {}))
        elif message.get("config", {}) != self.config:
            raise RunnerFailure("prewarm_config_mismatch")
        config = self.config
        definitions = message.get("tools", [])
        if not isinstance(definitions, list) or len(definitions) > 128:
            raise RunnerFailure("invalid_tool_definitions")
        for definition in definitions:
            name = definition.get("name") if isinstance(definition, dict) else None
            if not isinstance(name, str) or not TOOL_NAME.fullmatch(name) or name in self.allowed_names or \
                    name == PERMISSION_TOOL:
                raise RunnerFailure("invalid_tool_name")
            schema = definition.get("input_schema", definition.get("inputSchema"))
            if not isinstance(schema, dict) or schema.get("type") != "object":
                raise RunnerFailure("invalid_tool_schema")
            self.allowed_names.add(name)
            self.tools.append({"name": name, "description": definition.get("description", name), "inputSchema": schema})
        self.model = config.get("model") or ""

        bridged = self.tools + ([{"name": PERMISSION_TOOL, "description": "Ask the Agentic Complex user to approve a tool call",
                                  "inputSchema": PERMISSION_SCHEMA}] if self.native else [])
        self.bridge = BridgeServer(bridged, self.mcp_call)
        await self.bridge.start("efclaude-")
        command, args = self.bridge.command()
        request = {"subtype": "initialize"}
        if message.get("system_prompt"):
            request["systemPrompt"] = message["system_prompt"]
        info = await self.client.control(request, timeout=120)
        # Answered once the server is connected and its tools listed.
        servers = await self.client.control({"subtype": "mcp_set_servers", "servers": {
            SERVER: {"type": "stdio", "command": command, "args": args, "env": {}}}}, timeout=120)
        if SERVER not in (servers.get("added") or []) or (servers.get("errors") or {}).get(SERVER):
            raise RunnerFailure("claude_mcp_unavailable")
        extra = {"effort_applied": True} if config.get("effort") else {}
        self.emit({"type": "ready", "session_id": self.session_id, "model": self.model, "effort": config.get("effort"),
                   "tool_names": sorted(self.allowed_names), "tool_inventory_verified": self.inventory_verified,
                   "native_tools": self.native, "capabilities": self.capabilities(), "protocol": "claude-stream-json",
                   "cli_version": info.get("claude_code_version") if isinstance(info.get("claude_code_version"), str) else None,
                   "cli_pid": self.client.proc.pid, **extra})
        self.ready_sent = True

    async def mcp_call(self, name, args):
        if self.native and name == PERMISSION_TOOL and isinstance(args, dict):
            allowed, reason = (False, None) if self.abandoned else await self.permission(args)
            decision = {"behavior": "allow"} if allowed else \
                {"behavior": "deny", "message": reason or "The user did not allow this"}
            return {"content": [{"type": "text", "text": json.dumps(decision)}]}
        if name not in self.allowed_names or not isinstance(args, dict):
            return {"isError": True, "content": [{"type": "text", "text": "unknown_tool"}]}
        if self.abandoned:
            return {"isError": True, "content": [{"type": "text", "text": "run_cancelled"}]}
        key = tool_key(name, args)
        ids = self.tool_ids.get(key)
        tool_id = ids.popleft() if ids else None
        if ids is not None and not ids:
            self.tool_ids.pop(key, None)
        # The tool_use id names the call, so its tool_request lines up with the model's own item.
        return mcp_result(await self.tool(name, args, tool_id))

    async def permission(self, args):
        """(allowed, agentd's deny reason or None)."""
        run, tool, raw = self.active, args.get("tool_name"), args.get("input")
        if not run or run["cancelled"] or "done" not in run or not isinstance(tool, str):
            return False, None
        # The bridge's own tools carry their own product approvals.
        if tool.startswith(TOOL_PREFIX) and tool.removeprefix(TOOL_PREFIX) in self.allowed_names:
            return True, None
        path = raw.get("file_path") if isinstance(raw, dict) else None
        # The card shows title and locations, not raw_input.
        command = raw.get("command") if isinstance(raw, dict) else None
        option_id, reason = await self.permission_answer(run, {
            "title": (f"{tool}: {command}" if isinstance(command, str) else tool)[:500],  # the whole command is in raw_input
            "kind": None, "locations": [path] if isinstance(path, str) else None,
            "raw_input": preview_input(raw) if isinstance(raw, dict) else None, "options": PERMISSION_OPTIONS})
        return option_id == "allow_once" and not run["cancelled"] and self.active is run, \
            reason if isinstance(reason, str) else None

    def cli_message(self, message):
        kind = message.get("type")
        if kind == "system" and message.get("subtype") == "init":
            if isinstance(message.get("session_id"), str):
                self.session_id = message["session_id"]
            if isinstance(message.get("model"), str) and message["model"]:
                self.model = message["model"]
            # Built-in tools and the user's own MCP servers are expected with native tools.
            if self.native:
                return
            tools = message.get("tools") if isinstance(message.get("tools"), list) else []
            expected = {TOOL_PREFIX + name for name in self.allowed_names}
            # MCP tools may still be connecting at init; warn on unexpected CLI/meta tools rather than failing closed.
            unexpected = [name for name in tools if name not in expected]
            if unexpected:
                logging.getLogger(__name__).warning("claude_unexpected_tools: %s", ", ".join(map(str, unexpected)))
            self.inventory_verified = set(tools) == expected
            return
        if self.abandoned and kind in ("stream_event", "assistant", "result"):
            if kind == "result":
                self.abandoned -= 1
            return
        run = self.active
        # A subagent's messages carry the tool_use id that started it; there is no subagent tool here.
        if not run or "done" not in run or message.get("parent_tool_use_id") is not None:
            return
        if kind == "stream_event" and isinstance(message.get("event"), dict):
            self.stream_event(run, message["event"])
        elif kind == "assistant" and isinstance(message.get("message"), dict):
            self.assistant(run, message["message"], message.get("error"))
        elif kind == "result" and not run["done"].done():
            run["done"].set_result(message)

    def stream_event(self, run, event):
        kind = event.get("type")
        if kind == "message_start":
            native = event.get("message") if isinstance(event.get("message"), dict) else {}
            run["message"] = native["id"] if isinstance(native.get("id"), str) else run["id"] + ":" + str(len(run["text_items"]))
            usage = native.get("usage") if isinstance(native.get("usage"), dict) else {}
            run["context_tokens"] = sum(usage[k] for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
                                        if isinstance(usage.get(k), int) and not isinstance(usage[k], bool))
        elif kind == "content_block_delta":
            delta = event.get("delta") if isinstance(event.get("delta"), dict) else {}
            if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                self.text(run, run["message"] or run["id"] + ":text", delta["text"])
        elif kind == "message_stop" and run["message"]:
            self.complete(run, run["message"])

    def assistant(self, run, native, error):
        content = native.get("content") if isinstance(native.get("content"), list) else []
        text = "".join(b["text"] for b in content if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))
        if isinstance(error, str):
            # The CLI's own API error notice, not an answer.
            run["errors"].extend([error, text])
            return
        if isinstance(native.get("model"), str) and native["model"] and not native["model"].startswith("<"):
            self.model = native["model"]
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use" or not isinstance(block.get("id"), str):
                continue
            name = block.get("name")
            if isinstance(name, str) and name.removeprefix(TOOL_PREFIX) in self.allowed_names and \
                    name.startswith(TOOL_PREFIX) and block["id"] not in self.seen_tool_ids and isinstance(block.get("input"), dict):
                self.seen_tool_ids[block["id"]] = None
                while len(self.seen_tool_ids) > MAX_SEEN_TOOL_IDS:
                    self.seen_tool_ids.popitem(last=False)
                self.tool_ids.setdefault(tool_key(name.removeprefix(TOOL_PREFIX), block["input"]), deque()).append(block["id"])
        message_id = native["id"] if isinstance(native.get("id"), str) else None
        # Streamed text has already gone out; this covers a reply the CLI got without streaming.
        if text and message_id and message_id not in run["text_items"]:
            self.text(run, message_id, text)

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

    def _accept(self, message):
        # The CLI heads its own tree, so a stop before ready ends it here; initialize() may be blocked on it.
        if message.get("type") == "close" and not self.ready_sent and self.client and self.client.proc:
            self.client.end_tree()
        super()._accept(message)

    def cli_exited(self, code):
        if self.shutdown:
            return
        if not self.ready_sent:
            # A prewarmed CLI that ends before its first init takes the runner with it, so the next query starts both.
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
        run.update(text=[], text_items=[], completed=set(), errors=[], message=None,
                   done=asyncio.get_running_loop().create_future())
        prompt = message["prompt"]
        if isinstance(message.get("ask_user_result"), dict):
            prompt = ask_user_prompt(prompt, message["ask_user_result"])
        prompt = history_prompt(prompt, message.get("history"))
        try:
            await self.client.write({"type": "user", "message": {"role": "user", "content": prompt},
                                     "parent_tool_use_id": None, "session_id": self.session_id or "default"})
            result = await run["done"]
            for item_id in run["text_items"]:
                self.complete(run, item_id)
            subtype = result.get("subtype") if isinstance(result.get("subtype"), str) else "failed"
            stop, terminal = result.get("stop_reason"), result.get("terminal_reason")
            status = result.get("api_error_status")
            success = result.get("is_error") is False and subtype == "success" and not run["cancelled"] and \
                stop != "refusal" and terminal in (None, "completed") and status is None
            total = result.get("total_cost_usd")
            cost = None
            if isinstance(total, (int, float)) and not isinstance(total, bool):
                cost, self.total_cost_usd = total - self.total_cost_usd, total
            # Every message streams as the final answer, so the reply is all of them; result.result is only the last.
            text = "".join(run["text"]) or (result["result"] if success and isinstance(result.get("result"), str) else "")
            errors = [*run["errors"], *(e for e in result.get("errors") or [] if isinstance(e, str))]
            if result.get("is_error") and isinstance(result.get("result"), str):
                errors.append(result["result"])
            outcome = "success" if success else "cancelled" if run["cancelled"] else \
                subtype if subtype != "success" else "failed"
            self.emit({"type": "result", "run_id": run["id"], "session_id": self.session_id, "model": self.model,
                       "success": success, "subtype": outcome, "text": text, "final_text": text,
                       "usage": result_usage(result.get("usage")), "context_tokens": run.get("context_tokens"),
                       "total_cost_usd": total if cost is not None else None,
                       "cost_usd": cost, "cost_source": "sdk_estimate" if cost is not None else None,
                       "num_turns": result.get("num_turns") if isinstance(result.get("num_turns"), int) else None,
                       "model_usage": result.get("modelUsage") if isinstance(result.get("modelUsage"), dict) else {},
                       "stop_reason": stop if isinstance(stop, str) else None,
                       "failure": None if success or run["cancelled"] else classify_failure(
                           " ".join(v for v in (terminal, stop, subtype) if isinstance(v, str)), errors,
                           status if isinstance(status, int) else None),
                       "error": None if success else outcome})
        except asyncio.CancelledError:
            # Cancelled while it waited for the result, which the CLI still sends.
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
        # The CLI hands a user message to the model once the running tool call ends; with none running it would start
        # a turn of its own, whose output would reach the next run.
        if not any(owner == run["id"] and not future.done()
                   for owner, future in [*self.pending.values(), *self.permissions.values()]):
            return self.steer_result(message, "not_steerable_now")
        try:
            await self.client.write({"type": "user", "message": {"role": "user", "content": message.get("text")},
                                     "parent_tool_use_id": None, "session_id": self.session_id or "default"})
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
            if task:
                task.cancel()

    async def main(self):
        try:
            await super().main()
        finally:
            if self.bridge:
                self.bridge.close()
            if self.workspace:
                shutil.rmtree(self.workspace, ignore_errors=True)


if __name__ == "__main__":
    try:
        asyncio.run(ClaudeRunner().main())
        sys.stdout.flush()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    # The stdin reader thread may still block in readline; interpreter shutdown would abort on its lock.
    os._exit(0)
