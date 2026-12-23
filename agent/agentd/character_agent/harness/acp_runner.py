"""C8 runner for an Agent Client Protocol (v1) agent over stdio, and what it shares with the Claude Code runner.

Agentic Complex's tools reach the agent through tool_bridge.py; the agent gets no fs or terminal capability. With
config native_tools it keeps its own tools and the user's own configuration and works in config workspace_dir, and every
permission request except those for the bridge's own tools goes to agentd. Without them each one is rejected."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import shutil
import sys

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from character_agent.harness.codex_runner import CLIENT_INFO, JsonRpcChild, RpcError, Runner, RunnerFailure, run_main
from character_agent.harness.tool_bridge import BridgeServer, error_result
from character_agent.harness.transport import EFFORT_LEVELS, classify_failure, history_prompt
from infra.platform import stop_own_group

# auth.terminal: agents list their terminal sign-in commands, which KernelLogin runs.
INITIALIZE = {"protocolVersion": 1, "clientInfo": CLIENT_INFO, "clientCapabilities": {
    "fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False, "auth": {"terminal": True}}}
SERVER = "agentic_complex"
TOOL_PREFIX = f"mcp__{SERVER}__"
# web_access -> Claude Code's own web tools a native turn turns off (claude_runner's CLI flag, claude-agent-acp's _meta).
WEB_DISALLOWED = {"off": ("WebSearch", "WebFetch"), "search": ("WebFetch",), "search_and_fetch": ()}


def full_prompt(message):
    """The query's prompt after its history. An answered ask_user is restated: no tool result can be replayed."""
    prompt, pending = message["prompt"], message.get("ask_user_result")
    if pending:
        question, answer = (json.dumps(pending[key], ensure_ascii=False).replace("</", "<\\/")
                            for key in ("args", "result"))
        prompt = ("Earlier in this conversation you asked the user a question with the ask_user tool, "
                  "and the user has answered it.\n"
                  f"<ask_user_question>\n{question}\n</ask_user_question>\n"
                  f"<ask_user_answer>\n{answer}\n</ask_user_answer>\n\n"
                  + prompt)
    return history_prompt(prompt, message.get("history"))


def outcome(option):
    """The answer to a permission request; None: cancelled."""
    return {"outcome": {"outcome": "selected", "optionId": option["optionId"]} if option else {"outcome": "cancelled"}}


def result_usage(usage):
    """ACP Usage onto the C8 result keys; as in Anthropic's usage, inputTokens excludes cache reads."""
    return {name: usage.get(key) or 0 for name, key in (
        ("input_tokens", "inputTokens"), ("output_tokens", "outputTokens"),
        ("cache_read_input_tokens", "cachedReadTokens"),
        ("cache_creation_input_tokens", "cachedWriteTokens"), ("reasoning_output_tokens", "thoughtTokens"),
        ("total_tokens", "totalTokens"))}


def selects(options, category):
    """Each select option of this category as (id, current value, its values with groups flattened)."""
    return [(option["id"], option.get("currentValue"),
             [value for entry in option["options"] for value in (entry["options"] if "group" in entry else [entry])])
            for option in options or [] if option.get("category") == category and option.get("type") == "select"]


def select_option(options, category, value):
    """(id, value) of a select option of this category that offers value by id, else by display name; else None."""
    for key in ("value", "name"):
        for option_id, _, values in selects(options, category):
            for offered in values:
                if offered.get(key) == value:
                    return option_id, offered["value"]
    return None


def nearest_effort(options, effort):
    """The offered thought_level value nearest to effort in EFFORT_LEVELS, the higher one on a tie; else effort."""
    offered = {v["value"] for _, _, values in selects(options, "thought_level") for v in values} & set(EFFORT_LEVELS)
    rank = EFFORT_LEVELS.index
    return min(offered, key=lambda level: (abs(rank(level) - rank(effort)), -rank(level)), default=effort)


class AcpAgent(JsonRpcChild):
    UNAVAILABLE, EXITED, INVALID = "acp_agent_unavailable", "acp_agent_exited", "acp_invalid_protocol"
    TOO_LARGE, TIMEOUT, REJECTED = "acp_frame_too_large", "acp_request_timeout", "acp_request_rejected"
    REFUSAL = "Method not found"
    close_session = None

    def error_code(self, error):
        return "acp_auth_required" if error.get("code") == -32000 else self.REJECTED

    async def write(self, message):
        await super().write({"jsonrpc": "2.0", **message})

    async def disconnect(self):
        if self.close_session:
            try:
                await self.request("session/close", {"sessionId": self.close_session}, timeout=2)
            except RunnerFailure:
                pass
        await super().disconnect()


class BridgedRunner(Runner):
    """A runner whose native client heads its own tree and reaches the init's tools through a BridgeServer."""
    def __init__(self):
        super().__init__()
        self.session_id = None
        self.model = ""
        self.ready_sent = False
        self.workspace = None
        self.bridge = None

    def work_dir(self, config):
        if config.get("native_tools"):
            return config["workspace_dir"]
        self.workspace = Path(config["state_dir"]).resolve() / "workspace" / secrets.token_hex(8)
        self.workspace.mkdir(mode=0o700, parents=True)
        return str(self.workspace)

    async def start_bridge(self, tools, prefix):
        self.bridge = BridgeServer(tools, self.mcp_call)
        await self.bridge.start(prefix)
        return self.bridge.command()

    async def mcp_call(self, name, args, call_id=None):
        if name not in self.allowed_names or not isinstance(args, dict):
            return error_result("unknown_tool")
        result = await self.tool(name, args, call_id)
        return {"content": [block if block.get("type") in ("text", "image") else
                            {"type": "text", "text": json.dumps(block, ensure_ascii=False, allow_nan=False)}
                            for block in result["content"]], "isError": result["isError"]}

    def _accept(self, message):
        # The client heads its own tree, so a stop before ready ends it here; initialize() may be blocked on it.
        if message.get("type") == "close" and not self.ready_sent and self.client and self.client.proc:
            self.client.end_tree()
        super()._accept(message)

    async def main(self):
        try:
            await super().main()
        finally:
            if self.bridge:
                self.bridge.close()
            if self.workspace:
                # On Windows an ended tree's processes release their files a moment after TerminateJobObject returns.
                for _ in range(20):
                    try:
                        shutil.rmtree(self.workspace)
                        break
                    except OSError:
                        await asyncio.sleep(.1)


class AcpRunner(BridgedRunner):
    def __init__(self):
        super().__init__()
        self.prompt_prefix = None
        self.init_reply = None

    def stdin_closed(self):
        """Once a session exists the end of stdin is a plain close, so the agent still gets session/close instead of
        a SIGTERM to the whole process group."""
        if not self.ready_sent:
            stop_own_group()

    async def start_client(self, config):
        self.config = config
        self.client = AcpAgent(config["agent_command"], {**os.environ, **config["agent_env"]}, self.work_dir(config),
                               self.agent_request, self.agent_notification, self.agent_exited)
        await self.client.start()
        self.init_reply = await self.client.request("initialize", INITIALIZE)
        if self.init_reply.get("protocolVersion") != 1:
            raise RunnerFailure("acp_protocol_version_unsupported")

    async def initialize(self, message):
        config, init = self.config, self.init_reply
        command, args = await self.start_bridge(self.parse_tools(message["tools"]), ".agentic-complex-acp-")
        session_capabilities = (init.get("agentCapabilities") or {}).get("sessionCapabilities") or {}
        capability = session_capabilities.get("systemPrompt")
        params = {"cwd": self.client.cwd, "mcpServers": [{"name": SERVER, "command": command, "args": args, "env": []}]}
        blocked = config.get("native_tools") and WEB_DISALLOWED[config.get("web_access", "off")]
        # claude-agent-acp takes them as its options; another agent ignores the key.
        meta = {**(config.get("session_meta") or {}),
                **({"claudeCode": {"options": {"disallowedTools": list(blocked)}}} if blocked else {})}
        if meta:
            params["_meta"] = meta
        if capability is None:
            self.prompt_prefix = message["system_prompt"]
        elif message["system_prompt"]:
            override = "override" in (capability.get("mode") or {})
            params["systemPrompt"] = {"mode": "override" if override else "append",
                                      "content": [{"type": "text", "text": message["system_prompt"]}]}
        session = await self.client.request("session/new", params, timeout=60)
        self.session_id = session["sessionId"]
        if session_capabilities.get("close") is not None:
            self.client.close_session = self.session_id
        extra, options = {}, session.get("configOptions")
        requested, mode, effort = config.get("model"), config.get("mode"), config.get("effort")
        if requested:
            found = select_option(options, "model", requested)
            if found:
                options = await self.set_option(*found, options)
                self.model = requested
            extra["model_applied"] = found is not None
        if mode:
            found = select_option(options, "mode", mode)
            if found:
                options = await self.set_option(*found, options)
            elif not selects(options, "mode") and any(
                    m["id"] == mode for m in (session.get("modes") or {}).get("availableModes") or []):
                await self.client.request("session/set_mode", {"sessionId": self.session_id, "modeId": mode})
            else:
                # The mode is a lock's (acp_agents.LOCKS): without it the agent may use its own tools.
                raise RunnerFailure("acp_mode_not_applied")
            extra["mode_applied"] = True
        if effort:
            found = select_option(options, "thought_level", nearest_effort(options, effort))
            if found:
                options = await self.set_option(*found, options)
            extra["effort_applied"] = found is not None
        if not requested:
            self.model = next((v.get("name") or current for _, current, values in selects(options, "model")
                               for v in values if v["value"] == current), "")
        self.emit({"type": "ready", "session_id": self.session_id, "model": self.model,
                   "tool_names": sorted(self.allowed_names), "tool_inventory_verified": False,
                   "capabilities": {"cancel": "native", "tool_injection": "mcp_stdio", "builtin_tools": "unverified",
                                    "system_prompt": "prompt_prefix" if capability is None else "native",
                                    "usage": "none", "event_scope": "session", "native_questions": False,
                                    "steer": "unsupported"},
                   "agent_info": init.get("agentInfo"),
                   "auth_methods": init.get("authMethods", []), "protocol": "acp-stdio", "agent_pid": self.client.proc.pid,
                   **extra})
        self.ready_sent = True

    async def set_option(self, config_id, value, options):
        reply = await self.client.request("session/set_config_option",
                                          {"sessionId": self.session_id, "configId": config_id, "value": value})
        return reply.get("configOptions") or options

    async def agent_request(self, method, params):
        if method != "session/request_permission":
            raise RunnerFailure("unsupported_acp_request")
        run, tool_call = self.active, params.get("toolCall") or {}
        options = {option["optionId"]: option for option in params["options"]}
        allow, reject = (next((o for o in options.values() if o.get("kind") == kind), None)
                         for kind in ("allow_once", "reject_once"))
        # reject_always would keep the denial, so without reject_once the only safe answer is cancelled.
        if params.get("sessionId") != self.session_id or not run:
            return outcome(reject)
        if run["cancelled"]:
            return outcome(None)
        kind, title = tool_call.get("kind"), tool_call.get("title") or ""
        # The bridge's own tools carry their own product approvals; claude-agent-acp names them TOOL_PREFIX + tool with
        # no kind. The title is the agent's display text, so an execute or edit request is never matched by it.
        if allow and kind in (None, "other") and title.startswith(TOOL_PREFIX) and \
                title.removeprefix(TOOL_PREFIX) in self.allowed_names:
            return outcome(allow)
        # Without native tools the agent has only Agentic Complex's, so a request for any other tool is refused unasked.
        # ACP's fetch kind is external data (claude-agent-acp: WebSearch and WebFetch); its search kind is also local Grep and Glob.
        if not self.config.get("native_tools") or kind == "fetch" and self.config.get("web_access", "off") == "off":
            return outcome(reject)
        locations, raw_input = tool_call.get("locations"), tool_call.get("rawInput")
        option_id, _ = await self.permission_answer(run, {
            "title": title, "kind": kind,
            "locations": None if locations is None else [entry["path"] for entry in locations],
            "raw_input": raw_input if isinstance(raw_input, dict) else None,
            "options": [{"option_id": o["optionId"], "name": o.get("name") or "", "kind": o.get("kind") or ""}
                        for o in options.values()]})
        # ACP: after session/cancel every pending permission request is answered cancelled.
        if run["cancelled"]:
            return outcome(None)
        choice = options.get(option_id)
        if choice and choice.get("kind") == "allow_always":
            choice = allow
        return outcome(choice if choice and self.active is run else reject)

    def agent_notification(self, method, params):
        run = self.active
        if method != "session/update" or params.get("sessionId") != self.session_id or not run or run["cancelled"]:
            return
        update = params["update"]
        kind = update.get("sessionUpdate")
        # agent_thought_chunk is private thinking, which no C8 frame carries.
        if kind == "agent_message_chunk" and update["content"].get("type") == "text":
            text = update["content"]["text"]
            run["text"].append(text)
            # The whole reply is final_text, so every message streams as the final answer.
            fields = {"item_id": update.get("messageId") or run["id"] + ":text", "kind": "assistant_text",
                      "phase": "final"}
            if fields["item_id"] not in run["text_items"]:
                run["text_items"].append(fields["item_id"])
                self.emit({"type": "item", "run_id": run["id"], **fields, "status": "started"})
            self.emit({"type": "text_delta", "run_id": run["id"], **fields, "status": "delta", "text": text})
        elif kind in ("tool_call", "tool_call_update"):
            call_id, title = update["toolCallId"], update.get("title") or ""
            if kind == "tool_call" and (update.get("name") in self.allowed_names or
                                        title.removeprefix(TOOL_PREFIX) in self.allowed_names):
                # The bridge's own tools are reported by the transport's tool_request.
                run["bridge_calls"].add(call_id)
            if call_id in run["bridge_calls"]:
                return
            if kind == "tool_call" or call_id not in run["tool_names"]:
                run["tool_names"][call_id] = update.get("kind") or "other"
            status = update.get("status")
            done = status in ("completed", "failed")
            frame = {"type": "item", "run_id": run["id"], "item_id": call_id, "kind": "tool_call",
                     "name": run["tool_names"][call_id], "status": "completed" if done else "started" if kind == "tool_call" else "delta"}
            if done:
                frame["summary"] = "Tool failed" if status == "failed" else "Tool completed"
            elif title:
                frame["summary"] = title[:200]
            self.emit(frame)
        elif kind == "plan":
            self.emit({"type": "plan", "run_id": run["id"], "title": None, "source": "acp", "steps": [
                {"text": entry["content"], "status": entry.get("status") or "pending"} for entry in update["entries"]]})

    def agent_exited(self, code):
        # During startup the failed request reports it; during a run, run() does.
        if self.shutdown or self.active:
            return
        if not self.ready_sent:
            # A prewarmed agent that exits before its first init takes the runner with it, so the next query starts both.
            if self.init_reply is not None and self.bridge is None:
                self._accept({"type": "close"})
            return
        self.emit({"type": "error", "code": code, "failure": classify_failure(code),
                   "message": "ACP agent exited"})
        self._accept({"type": "close"})

    async def run(self, message):
        run = self.active
        run.update(text=[], text_items=[], bridge_calls=set(), tool_names={})
        prompt = full_prompt(message)
        if self.prompt_prefix:
            prompt = ("Session instructions from the application (system level):\n"
                      f"<system_instructions>\n{self.prompt_prefix}\n</system_instructions>\n\n" + prompt)
        try:
            try:
                response = await self.client.request("session/prompt", {"sessionId": self.session_id,
                    "prompt": [{"type": "text", "text": prompt}]}, timeout=None)
            except RpcError:
                if not run["cancelled"]:
                    raise
                response = {"stopReason": "cancelled"}
            stop = response.get("stopReason") or "failed"
            # A cancelled prompt may not have reached the model, so the next one carries the instructions again.
            if stop != "cancelled":
                self.prompt_prefix = None
            for item_id in run["text_items"]:
                self.emit({"type": "item", "run_id": run["id"], "item_id": item_id, "kind": "assistant_text",
                           "phase": "final", "status": "completed"})
            text = "".join(run["text"])
            subtype = "cancelled" if run["cancelled"] else "success" if stop == "end_turn" else stop
            success = subtype == "success"
            self.emit({"type": "result", "run_id": run["id"], "session_id": self.session_id, "model": self.model,
                       "success": success, "subtype": subtype, "text": text, "final_text": text,
                       "usage": result_usage(response["usage"]) if response.get("usage") else None,
                       "total_cost_usd": None, "cost_usd": None,
                       "failure": None if success or subtype == "cancelled" else classify_failure(subtype),
                       "error": None if success else subtype})
        except asyncio.CancelledError:
            self.emit({"type": "result", "run_id": run["id"], "success": False, "subtype": "cancelled"})
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            if code == AcpAgent.REJECTED:
                code = "acp_prompt_failed"
            self.emit({"type": "error", "run_id": run["id"], "code": code,
                       "failure": classify_failure(code, [error.detail] if isinstance(error, RpcError) else None),
                       "message": "ACP character harness failed"})
            if self.client.closed:
                self._accept({"type": "close"})
        finally:
            if self.active is run:
                self.active = None

    async def steer(self, message):
        self.steer_result(message, "unsupported")

    async def interrupt(self, run_id):
        if not self.cancel_active(run_id):
            return
        # By the time the notification fails, run_task may be the next run's.
        task = self.run_task
        try:
            await self.client.write({"method": "session/cancel", "params": {"sessionId": self.session_id}})
        except RunnerFailure:
            task.cancel()


if __name__ == "__main__":
    run_main(AcpRunner())
