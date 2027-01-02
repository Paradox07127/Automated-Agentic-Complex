import asyncio
import logging

from infra.fault import slip

from . import deepseek
from .codex_client import CLIENT_INFO
from .runner import McpRunner
from .stdio import JsonRpcChild, RpcError, RunnerFailure
from .tool_bridge import BridgeServer
from .transport import EFFORT_LEVELS, STARTUP_TIMEOUT, classify_failure, history_prompt

INITIALIZE = {"protocolVersion": 1, "clientInfo": CLIENT_INFO, "clientCapabilities": {
    "fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False, "auth": {"terminal": True}}}
SERVER, TOOL_PREFIX = McpRunner.SERVER, McpRunner.TOOL_PREFIX


def outcome(option):
    """The answer to a permission request; None: cancelled."""
    return {"outcome": {"outcome": "selected", "optionId": option["optionId"]} if option else {"outcome": "cancelled"}}


def result_usage(usage):
    """ACP Usage onto the keys of a result; as in Anthropic's usage, inputTokens excludes cache reads."""
    return {name: usage.get(key) or 0 for name, key in (
        ("input_tokens", "inputTokens"), ("output_tokens", "outputTokens"),
        ("cache_read_input_tokens", "cachedReadTokens"),
        ("cache_creation_input_tokens", "cachedWriteTokens"), ("reasoning_output_tokens", "thoughtTokens"),
        ("total_tokens", "totalTokens"))}


def selects(options, category):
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
    offered = {v["value"] for _, _, values in selects(options, "thought_level") for v in values}
    if effort in offered or effort not in EFFORT_LEVELS:
        return effort
    rank = EFFORT_LEVELS.index
    return min(offered & set(EFFORT_LEVELS), key=lambda level: (abs(rank(level) - rank(effort)), -rank(level)), default=effort)


class AcpAgent(JsonRpcChild):
    UNAVAILABLE, EXITED, INVALID = "acp_agent_unavailable", "acp_agent_exited", "acp_invalid_protocol"
    TOO_LARGE, TIMEOUT, REJECTED = "acp_frame_too_large", "acp_request_timeout", "acp_request_rejected"
    REFUSAL = "Method not found"
    close_session = None

    def error_code(self, error):
        return "acp_auth_required" if error.get("code") == -32000 else self.REJECTED

    async def write(self, message):
        await super().write({"jsonrpc": "2.0", **message})

    async def disconnect(self, *patience):
        if self.close_session:
            try:
                await self.request("session/close", {"sessionId": self.close_session}, timeout=2)
            except RunnerFailure:
                pass
        await super().disconnect(*patience)


class AcpRunner(McpRunner):
    NAME = "ACP agent"

    def __init__(self, *args):
        super().__init__(*args)
        self.bridge = None
        self.dsh = False
        self.prompt_prefix = None
        self.init_reply = None
        self.prompts = 0
        self.context_tokens = None
        self.cost_usd = self.told_cost = 0.0  # of the whole session, and what the results so far told of it

    async def start_client(self):
        command = self.config["agent_command"]
        self.dsh = deepseek.runs(command)
        if self.dsh:
            command = deepseek.keep_in(command, self.own_folder("sessions"))
        self.client = AcpAgent(command, {**self.env, **self.config["agent_env"]}, self.work_dir(),
                               self.agent_request, self.agent_notification, self.exited)
        await self.client.start()
        self.init_reply = await self.client.request("initialize", INITIALIZE, timeout=STARTUP_TIMEOUT)
        if self.init_reply.get("protocolVersion") != 1:
            raise RunnerFailure("acp_protocol_version_unsupported")

    async def initialize(self, message):
        config, init = self.config, self.init_reply
        self.bridge = BridgeServer(self.parse_tools(message["tools"]), self.mcp_call)
        await self.bridge.start(".agentic-complex-acp-")
        command, args = self.bridge.command()
        session_capabilities = (init.get("agentCapabilities") or {}).get("sessionCapabilities") or {}
        capability = session_capabilities.get("systemPrompt")
        params = {"cwd": self.client.cwd, "mcpServers": [{"name": SERVER, "command": command, "args": args, "env": []}]}
        if capability is None:
            self.prompt_prefix = message["system_prompt"]
        elif message["system_prompt"]:
            override = "override" in (capability.get("mode") or {})
            params["systemPrompt"] = {"mode": "override" if override else "append",
                                      "content": [{"type": "text", "text": message["system_prompt"]}]}
        session = await self.client.request("session/new", params, timeout=STARTUP_TIMEOUT)
        self.session_id = session["sessionId"]
        if session_capabilities.get("close") is not None:
            self.client.close_session = self.session_id
        extra, options = {}, await deepseek.known_options(self.client, session) if self.dsh else session.get("configOptions")
        requested, effort = config.get("model"), config.get("effort")
        if requested:
            found = select_option(options, "model", requested)
            if found:
                options = await self.set_option(*found, options)
                self.model = requested
            extra["model_applied"] = found is not None
        if effort:
            found = select_option(options, "thought_level", nearest_effort(options, effort))
            if found:
                options = await self.set_option(*found, options)
            extra["effort_applied"] = found is not None
        if not extra.get("model_applied"):
            self.model = next((v.get("name") or current for _, current, values in selects(options, "model")
                               for v in values if v["value"] == current), "")
        self.emit({"type": "ready", "session_id": self.session_id, "model": self.model,
                   "tool_names": sorted(self.allowed_names), "tool_inventory_verified": False,
                   "prompt_images": bool(((init.get("agentCapabilities") or {}).get("promptCapabilities") or {}).get("image")), **extra})

    async def clean_up(self):
        if self.bridge:
            self.bridge.close()
        await super().clean_up()

    async def set_option(self, config_id, value, options):
        reply = await self.client.request("session/set_config_option",
                                          {"sessionId": self.session_id, "configId": config_id, "value": value})
        return reply.get("configOptions") or options

    async def agent_request(self, method, params):
        if method != "session/request_permission":
            raise RunnerFailure("unsupported_acp_request")
        run, tool_call = self.active, params.get("toolCall") or {}
        if run:  # a request may name only the call, and leave out what the agent told of it before
            tool_call = {**run["calls"].get(tool_call.get("toolCallId"), {}), **{k: v for k, v in tool_call.items() if v is not None}}
        options = {option["optionId"]: option for option in params["options"]}
        allow, always, reject = (next((o for o in options.values() if o.get("kind") == kind), None)
                                 for kind in ("allow_once", "allow_always", "reject_once"))
        allow = allow or always
        # reject_always would keep the denial, so without reject_once the only safe answer is cancelled.
        if params.get("sessionId") != self.session_id or not run:
            return outcome(reject)
        if run["cancelled"]:
            return outcome(None)
        kind, title = tool_call.get("kind"), tool_call.get("title") or ""
        # The title is the agent's display text, so an execute or edit request is never matched by it.
        if allow and kind in (None, "other") and title.startswith(TOOL_PREFIX) and \
                title.removeprefix(TOOL_PREFIX) in self.allowed_names:
            return outcome(allow)
        # ACP's fetch kind is external data; its search kind is also local Grep and Glob.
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
        return outcome(choice if choice and self.active is run else reject)

    def agent_notification(self, method, params):
        run = self.active
        if method != "session/update" or params.get("sessionId") != self.session_id:
            return
        update = params["update"]
        kind = update.get("sessionUpdate")
        if kind == "usage_update":  # also between runs
            self.context_tokens, cost = update["used"], update.get("cost")
            if cost and cost["currency"] == "USD":
                self.cost_usd = cost["amount"]
        if not run or run["cancelled"]:
            return
        # agent_thought_chunk is private thinking, which no event carries.
        if kind == "agent_message_chunk" and update["content"].get("type") == "text":
            text = update["content"]["text"]
            run["text"].append(text)
            fields = {"item_id": update.get("messageId") or f'{run["id"]}:text{self.prompts}', "kind": "assistant_text",
                      "phase": "final"}
            if fields["item_id"] not in run["text_items"]:
                run["text_items"].append(fields["item_id"])
                self.emit({"type": "item", "run_id": run["id"], **fields, "status": "started"})
            self.emit({"type": "text_delta", "run_id": run["id"], **fields, "status": "delta", "text": text})
        elif kind in ("tool_call", "tool_call_update"):
            if self.dsh and kind == "tool_call":
                update = deepseek.described(update)
            call_id, title = update["toolCallId"], update.get("title") or ""
            run["calls"].setdefault(call_id, {}).update(
                {key: update[key] for key in ("title", "kind", "locations", "rawInput") if update.get(key) is not None})
            if kind == "tool_call" and (update.get("name") in self.allowed_names or
                                        title.removeprefix(TOOL_PREFIX) in self.allowed_names):
                run["bridge_calls"].add(call_id)
            if call_id in run["bridge_calls"]:
                return
            if kind == "tool_call" or call_id not in run["tool_names"]:
                run["tool_names"][call_id] = update.get("kind") or "other"
            run["diffs"].setdefault(call_id, set()).update(part["path"] for part in update.get("content") or () if part["type"] == "diff")
            status = update.get("status")
            done = status in ("completed", "failed")
            frame = {"type": "item", "run_id": run["id"], "item_id": call_id, "kind": "tool_call",
                     "name": run["tool_names"][call_id], "status": "completed" if done else "started" if kind == "tool_call" else "delta"}
            if done:
                frame["ok"] = status == "completed"
                files = run["diffs"].pop(call_id)
                if frame["ok"] and run["tool_names"][call_id] != "delete":
                    self.wrote(run, list(files))
            elif title:
                frame["summary"] = title[:200]
            self.emit(frame)
        elif kind == "plan":
            self.emit({"type": "plan", "run_id": run["id"], "title": None, "source": "acp", "steps": [
                {"text": entry["content"], "status": entry.get("status") or "pending"} for entry in update["entries"]]})

    async def run(self, message):
        run, self.prompts = self.active, self.prompts + 1
        run.update(text=[], text_items=[], calls={}, bridge_calls=set(), tool_names={}, diffs={})
        prompt = history_prompt(message["prompt"], message.get("history"))
        if self.prompt_prefix:
            prompt = ("Session instructions from the application (system level):\n"
                      f"<system_instructions>\n{self.prompt_prefix}\n</system_instructions>\n\n" + prompt)
        try:
            try:
                response = await self.client.request("session/prompt", {"sessionId": self.session_id,
                    "prompt": [*({"type": "image", **image} for image in message.get("images", ())), {"type": "text", "text": prompt}]}, timeout=None)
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
            cost, self.told_cost = self.cost_usd - self.told_cost, self.cost_usd
            self.emit({"type": "result", "run_id": run["id"], "session_id": self.session_id, "model": self.model,
                       "success": success, "subtype": subtype, "text": text,
                       "usage": result_usage(response["usage"]) if response.get("usage") else None,
                       "context_tokens": self.context_tokens, "cost_usd": cost or None,
                       "failure": None if success or subtype == "cancelled" else classify_failure(subtype),
                       "error": None if success else subtype})
        except asyncio.CancelledError:
            self.emit({"type": "error", "run_id": run["id"], "code": "cancelled"})
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            logging.getLogger(__name__).info("run failed: %s", code, extra=slip(error))
            if code == AcpAgent.REJECTED:  # the agent answered, so its session goes on
                self.emit({"type": "result", "run_id": run["id"], "success": False, "subtype": "failed", "error": "acp_prompt_failed",
                           "failure": classify_failure("acp_prompt_failed", [error.detail])})
                return
            self.emit({"type": "error", "run_id": run["id"], "code": code,
                       "failure": classify_failure(code, [error.detail] if isinstance(error, RpcError) else None),
                       "message": "ACP character harness failed"})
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
