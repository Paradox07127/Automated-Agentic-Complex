"""The link of a session to an engine whose program agentd speaks to itself: it runs on the engines' loop."""
import asyncio
import json
import logging
import os
from pathlib import Path
import secrets
import shutil
import threading

from infra.fault import slip

from .stdio import RunnerFailure, on_loop
from .tool_bridge import error_result
from .transport import HarnessError, classify_failure, unlocked


PERMISSION_OPTIONS = [{"option_id": "allow_once", "name": "Allow", "kind": "allow_once"},
                      {"option_id": "reject_once", "name": "Reject", "kind": "reject_once"}]


def allowed_words(calls):
    """What the user's yes says to an engine whose own check refused these calls: it then lets them through."""
    return "I allow this, one time. Do it now, and tell me the result in the language we speak:\n" + "\n".join(calls)


def unchecked_words(calls):
    """The same where that check did not run and the engine now asks the user about each call itself."""
    return ("The automatic check is not available, so nobody judged these calls and none ran. Make the ones you still need again: "
            "the user is asked about each. Go on in the language we speak:\n" + "\n".join(calls))


def form_declined(server, message):
    """What tells her model that the app, not the user, declined an MCP server's form."""
    return (f"<system-reminder>\nThe MCP server {server} asked the user to fill in a form during a tool call: {message}\n"
            "This app cannot show a form, so it declined for the user, who has not seen it. If the call needs those values, ask the user for "
            "them in your reply, or say what did not work.\n</system-reminder>")


# What an engine that did all unasked hears when the user now wants to be asked, which its turn could not take up.
ASKED_NOW = ("The user has just changed what you may do without asking, so your turn was stopped. A command that was running then was not "
             "ended: it may still run or be done, so look before you run it again. Agents working for you were stopped too: have those you "
             "still need go on. Nothing else changed: go on from where you were, without a "
             "word about this.")


class Runner:
    NAME = None
    at_work = False  # whether the engine goes on without a run: closing it would lose that

    def __init__(self, config, env):
        """config: HarnessConfig.wire(); env: the program's own."""
        self.config, self.env = config, env
        self.queue = asyncio.Queue()
        self.client = None
        self.started = False  # start_client is done, and the end has not begun
        self.active = None
        self.run_task = None
        self.pending = {}
        self.permissions = {}
        self.allowed_names = set()
        self.serving = None
        self.ended = threading.Event()
        self.running = True

    def start(self, receive):
        self.emit = receive
        on_loop(self.live())

    def send(self, message):
        if not self.running:
            raise HarnessError("runner_not_running")
        on_loop(self.queue.put(message))

    def stop_run(self, run_id):
        on_loop(self.queue.put({"type": "interrupt", "run_id": run_id}))

    def close(self):
        async def stop():
            self.serving.cancel()
        on_loop(stop())
        self.ended.wait()

    async def live(self):
        self.serving = asyncio.create_task(self.serve())
        try:
            await asyncio.wait({self.serving})
            self.running = self.started = False
            if self.active:
                self.active["cancelled"] = True
            for _, future in self.pending.values():
                future.cancel()
            if self.run_task:
                self.run_task.cancel()
                await asyncio.wait({self.run_task}, timeout=2)
            if self.client is not None:
                await self.client.disconnect()
            await self.clean_up()
        finally:
            self.ended.set()
            self.emit(None)

    async def clean_up(self):
        pass

    async def serve(self):
        try:
            await self.start_client()
            self.started = True
            while (message := await self.queue.get()) is not None:
                kind = message["type"]
                if kind == "init":
                    await self.initialize(message)
                elif kind == "query":
                    self.active = {"id": message["run_id"], "cancelled": False}
                    self.run_task = asyncio.create_task(self.run(message))
                elif kind == "tool_result":
                    match = self.pending.get(message["tool_call_id"])
                    if match and match[0] == message["run_id"] and not match[1].done():
                        match[1].set_result(message)
                elif kind == "permission_result":
                    match = self.permissions.get(message["request_id"])
                    if match and match[0] == message["run_id"] and not match[1].done():
                        match[1].set_result((message["option_id"], message.get("message")))
                elif kind == "interrupt":
                    self.client.serve(self.interrupt(message["run_id"]))
                elif kind == "steer":
                    self.client.serve(self.steer(message))
                elif kind == "approval_mode":
                    self.config["approval_mode"] = message["mode"]
                    self.client.serve(self.apply_approval_mode())
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            logging.getLogger(__name__).info("engine link failed: %s", code, extra=slip(error))
            self.emit({"type": "error", "code": code, "failure": classify_failure(code),
                       "message": "Character harness could not start"})

    def exited(self, failure):
        """The program is gone. A start or a run hears it from what it waits for."""
        if self.started and self.active is None:
            self.emit({"type": "error", "code": failure, "failure": classify_failure(failure),
                       "message": f"{self.NAME} exited"})
            self.queue.put_nowait(None)

    async def apply_approval_mode(self):
        """config["approval_mode"] changed while the engine lives."""

    async def tool(self, name, args, call_id=None, *, item_id=None, kind="tool_call"):
        run = self.active
        if run is None or run["cancelled"]:
            return error_result("run_cancelled")
        call_id = call_id or secrets.token_hex(12)
        future = asyncio.get_running_loop().create_future()
        self.pending[call_id] = (run["id"], future)
        try:
            self.emit({"type": "tool_request", "run_id": run["id"], "tool_call_id": call_id,
                       "name": name, "args": args, "item_id": item_id or call_id, "kind": kind, "status": "started"})
            answer = await future
            if self.active is not run or run["cancelled"]:
                return error_result("run_cancelled")
            result, failed = answer["result"], answer["is_error"]
            if isinstance(result, dict) and isinstance(result.get("content"), list):
                return {**result, "isError": bool(failed or result.get("isError"))}
            return {**error_result(json.dumps(result, ensure_ascii=False, allow_nan=False)), "isError": failed}
        except asyncio.CancelledError:
            return error_result("run_cancelled")
        finally:
            self.pending.pop(call_id, None)

    def network(self, run, ok):
        """Tells the session once that the engine retries without a network, and once that it is back."""
        if run.get("offline", False) == ok:
            run["offline"] = not ok
            self.emit({"type": "network", "run_id": run["id"], "ok": ok})

    def wrote(self, run, files):
        """Tells of the files a call of the engine's own tools wrote."""
        if files and not run["cancelled"]:
            self.emit({"type": "files", "run_id": run["id"], "files": [os.path.join(self.config["workspace_dir"], file) for file in files]})

    async def permission_answer(self, run, card):
        """(None, None) after cancel_active. Cancelled when the engine takes its request back. Both close the card."""
        request_id = secrets.token_hex(12)
        future = asyncio.get_running_loop().create_future()
        self.permissions[request_id] = (run["id"], future)
        try:
            self.emit({"type": "permission_request", "run_id": run["id"], "request_id": request_id, **card})
            return await future
        except asyncio.CancelledError:
            self.emit({"type": "permission_withdrawn", "run_id": run["id"], "request_id": request_id})
            raise
        finally:
            self.permissions.pop(request_id, None)

    async def allowed_after_all(self, run, refused):
        """The words that make the engine do what its own check refused in this run, {call: card}, once the user has allowed it on
        its card; None when they allowed none. A call is asked about once a run."""
        asked = run.setdefault("asked", set())
        allowed = []
        for call, card in refused.items():
            if call not in asked and not run["cancelled"]:
                asked.add(call)
                option_id, _ = await self.permission_answer(run, {**card, "options": PERMISSION_OPTIONS})
                if option_id == "allow_once":
                    allowed.append(call)
        return allowed_words(allowed) if allowed and not run["cancelled"] else None

    def cancel_active(self, run_id):
        if not self.active or self.active["id"] != run_id:
            return False
        self.active["cancelled"] = True
        for _, future in self.pending.values():
            future.cancel()
        self.withdraw_permissions()
        return True

    def withdraw_permissions(self):
        for request_id, (asker, future) in self.permissions.items():
            if not future.done():
                future.set_result((None, None))
                self.emit({"type": "permission_withdrawn", "run_id": asker, "request_id": request_id})

    def steer_result(self, message, code=None):
        self.emit({"type": "steer_result", "run_id": message["run_id"], "steer_id": message["steer_id"],
                   "accepted": code is None, "code": code})

    def parse_tools(self, definitions):
        self.allowed_names = {definition["name"] for definition in definitions}
        return [{"name": definition["name"], "description": definition["description"],
                 "inputSchema": definition["input_schema"]} for definition in definitions]


class McpRunner(Runner):
    """An engine that calls the app's tools over MCP and works in a directory of its own unless it has its own tools."""
    SERVER = "agentic_complex"
    TOOL_PREFIX = f"mcp__{SERVER}__"

    def __init__(self, *args):
        super().__init__(*args)
        self.session_id = None
        self.model = ""
        self.folders = []  # removed at the end

    def work_dir(self):
        if self.config.get("native_tools"):
            return self.config["workspace_dir"]
        return str(self.own_folder("workspace"))

    def own_folder(self, kind):
        folder = Path(self.config["state_dir"]).resolve() / kind / secrets.token_hex(8)
        folder.mkdir(mode=0o700, parents=True)
        self.folders.append(folder)
        return folder

    async def mcp_call(self, name, args, call_id=None):
        if name not in self.allowed_names or not isinstance(args, dict):
            return error_result("unknown_tool")
        result = await self.tool(name, args, call_id)
        return {"content": [block if block.get("type") in ("text", "image") else
                            {"type": "text", "text": json.dumps(block, ensure_ascii=False, allow_nan=False)}
                            for block in result["content"]], "isError": result["isError"]}

    async def clean_up(self):
        # On Windows an ended tree's processes release their files a moment after TerminateJobObject returns.
        for folder in self.folders:
            for _ in range(20):
                try:
                    await asyncio.to_thread(shutil.rmtree, folder, onexc=unlocked)
                    break
                except OSError:
                    await asyncio.sleep(.1)
