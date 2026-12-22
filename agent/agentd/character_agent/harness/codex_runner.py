"""Capability-checked Codex app-server adapter, with tools owned by Agentic Complex.

The stable Python SDK does not expose the dynamic-tool/async approval surface
needed here. This small stdio adapter uses the official, experimental protocol.
No native credential file is parsed or copied: Codex owns its existing login.
"""
import asyncio
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import sys
import threading

if __package__ in (None, ""):
    # Insert the package parent, not this directory: personal HTTP helpers must
    # never shadow Python's standard-library http package.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from character_agent.harness.transport import MAX_FRAME, PROTOCOL_VERSION, classify_failure
else:
    from .transport import MAX_FRAME, PROTOCOL_VERSION, classify_failure
from infra.platform import new_group_options, on_stop_signals, release_group, signal_group, stop_own_group, track_group
from tool_gateway.policy import WINDOWS

TOOL_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
# What every native client of this app initializes with; Codex records the name as a thread's originator.
CLIENT_INFO = {"name": "agentic_complex_personal_agent", "version": "1"}


class RunnerFailure(Exception):
    pass


def steer_refusal(error):
    """turn/steer's JSON-RPC error -> the steer_result code. app-server names the reason only in its message."""
    error = error if isinstance(error, dict) else {}
    message = error.get("message") if isinstance(error.get("message"), str) else ""
    info = error.get("data", {}).get("codexErrorInfo") if isinstance(error.get("data"), dict) else None
    if isinstance(info, dict) and "activeTurnNotSteerable" in info or message.startswith("cannot steer"):
        return "not_steerable_now"
    if message.startswith(("no active turn", "expected active turn id")):
        return "no_active_run"
    return "steer_failed"


async def end_child(proc, stop):
    """Closes the child's stdin, gives it 1 s to exit, then calls stop(False) and 2 s later stop(True).
    proc.wait() also waits for the child's pipes, which a descendant may hold open, so the exit is read from
    returncode, and the pipes are closed at the end."""
    if proc.stdin:
        proc.stdin.close()
    loop = asyncio.get_running_loop()
    for grace, force in ((1, None), (2, False), (2, True)):
        if force is not None and proc.returncode is None:
            try:
                stop(force)
            except (ProcessLookupError, PermissionError):
                pass
        deadline = loop.time() + grace
        while proc.returncode is None and loop.time() < deadline:
            await asyncio.sleep(.05)
    proc._transport.close()


class StdioChild:
    """A native client that heads its own process tree, one JSON message per line each way; the subclass names its
    failure codes and dispatches each message it reads."""
    UNAVAILABLE = EXITED = INVALID = TOO_LARGE = None

    def __init__(self, argv, env, cwd, on_exit):
        self.argv, self.env, self.cwd, self.on_exit = argv, env, cwd, on_exit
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
            raise RunnerFailure(self.UNAVAILABLE) from None
        track_group(self.proc)
        self.reader = asyncio.create_task(self.read())

    async def write(self, message):
        if self.closed:
            raise RunnerFailure(self.closed)
        raw = json.dumps(message, ensure_ascii=False, allow_nan=False).encode() + b"\n"
        if len(raw) > MAX_FRAME:
            raise RunnerFailure(self.TOO_LARGE)
        async with self.write_lock:
            try:
                self.proc.stdin.write(raw)
                await self.proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                raise RunnerFailure(self.EXITED) from None

    async def read(self):
        failure = self.EXITED
        try:
            while True:
                raw = await self.proc.stdout.readline()
                if not raw:
                    break
                message = json.loads(raw)
                if not isinstance(message, dict):
                    raise ValueError("not an object")
                self.dispatch(message)
        except ValueError:
            failure = self.INVALID
        finally:
            self.closed = failure
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(RunnerFailure(failure))
            self.on_exit(failure)

    def end_tree(self, force=False):
        try:
            signal_group(self.proc, force)
        except (ProcessLookupError, PermissionError):
            pass
        if force:
            release_group(self.proc)

    async def disconnect(self):
        if self.proc:
            await end_child(self.proc, self.end_tree)
            # What the child started, such as its MCP servers, may outlive it.
            self.end_tree(force=True)
        if self.reader and not self.reader.done():
            self.reader.cancel()


class Runner:
    """C8 stdio loop: frames, tool round-trips and shutdown; the subclass owns the native client."""
    def __init__(self):
        self.queue = asyncio.Queue(maxsize=512)
        self.seq = 0
        self.client = None
        self.active = None
        self.run_task = None
        self.pending = {}
        # request_id -> (run id, future of the option_id and deny message agentd answers).
        self.permissions = {}
        self.allowed_names = set()
        self.shutdown = False
        self.config = {}

    def emit(self, event):
        self.seq += 1
        raw = json.dumps({"v": PROTOCOL_VERSION, "seq": self.seq, **event},
                         ensure_ascii=False, allow_nan=False).encode() + b"\n"
        if len(raw) > MAX_FRAME:
            raise RunnerFailure("frame_too_large")
        sys.stdout.buffer.write(raw)
        sys.stdout.buffer.flush()

    def _accept(self, message):
        if message.get("type") == "permission_result":
            match = self.permissions.get(message.get("request_id"))
            if match and match[0] == message.get("run_id") and not match[1].done():
                match[1].set_result((message.get("option_id"), message.get("message")))
            return
        try:
            self.queue.put_nowait(message)
        except asyncio.QueueFull:
            self.shutdown = True
            if self.run_task:
                self.run_task.cancel()

    def read(self, loop):
        try:
            while True:
                raw = sys.stdin.buffer.readline(MAX_FRAME + 1)
                if not raw:
                    break
                if len(raw) > MAX_FRAME or not raw.endswith(b"\n"):
                    raise ValueError("frame_too_large")
                message = json.loads(raw)
                if not isinstance(message, dict) or message.get("v") != PROTOCOL_VERSION:
                    raise ValueError("invalid_protocol")
                loop.call_soon_threadsafe(self._accept, message)
        except (ValueError, OSError):
            loop.call_soon_threadsafe(self._accept, {"type": "protocol_error"})
        finally:
            loop.call_soon_threadsafe(self._accept, {"type": "close"})
            self.stdin_closed()

    def stdin_closed(self):
        """A dead agentd can close the pipe while initialize() is still waiting for the native runtime. Signal this
        dedicated process group as well, so its CLI cannot survive waiting for the main queue to be serviced."""
        stop_own_group()

    async def tool(self, name, args, call_id=None, *, item_id=None, kind="tool_call"):
        if self.active is None or self.active["cancelled"]:
            return {"isError": True, "content": [{"type": "text", "text": "run_cancelled"}]}
        run = self.active
        call_id = call_id or secrets.token_hex(12)
        if call_id in self.pending:
            return {"isError": True, "content": [{"type": "text", "text": "duplicate_tool_call"}]}
        future = asyncio.get_running_loop().create_future()
        self.pending[call_id] = (run["id"], future)
        try:
            self.emit({"type": "tool_request", "run_id": run["id"], "tool_call_id": call_id,
                       "name": name, "args": args, "item_id": item_id or call_id, "kind": kind, "status": "started"})
            answer = await asyncio.wait_for(future, timeout=self.config["tool_timeout"])
            if self.active is not run or run["cancelled"]:
                return {"isError": True, "content": [{"type": "text", "text": "run_cancelled"}]}
            result = answer.get("result")
            if isinstance(result, dict) and isinstance(result.get("content"), list):
                return {**result, "isError": bool(answer.get("is_error") or result.get("isError"))}
            return {"isError": bool(answer.get("is_error")), "content": [
                {"type": "text", "text": json.dumps(result, ensure_ascii=False, allow_nan=False)}]}
        except (asyncio.TimeoutError, asyncio.CancelledError):
            return {"isError": True, "content": [{"type": "text", "text": "tool_cancelled_or_timeout"}]}
        except (RunnerFailure, ValueError):
            # A request too large for a frame, or arguments JSON cannot carry (NaN).
            return {"isError": True, "content": [{"type": "text", "text": "tool_failed"}]}
        finally:
            self.pending.pop(call_id, None)

    async def permission_answer(self, run, card):
        """Emit a permission_request frame of run with card's title, kind, locations, raw_input and options; the
        (option_id, message) agentd answers, (None, None) on timeout or after cancel_active. message is agentd's reason
        for a deny it decided without a card."""
        request_id = secrets.token_hex(12)
        future = asyncio.get_running_loop().create_future()
        self.permissions[request_id] = (run["id"], future)
        frame = {"type": "permission_request", "run_id": run["id"], "request_id": request_id, **card}
        try:
            try:
                self.emit(frame)
            except RunnerFailure:
                self.emit({**frame, "raw_input": {"truncated": True}})
            return await asyncio.wait_for(future, self.config.get("permission_timeout", WINDOWS["exact_call"]))
        except asyncio.TimeoutError:
            return None, None
        finally:
            self.permissions.pop(request_id, None)

    def cancel_active(self, run_id):
        """Marks run_id cancelled and ends its tool calls and permission cards; False when it is not the active run."""
        if not self.active or self.active["id"] != run_id:
            return False
        self.active["cancelled"] = True
        for pending_run, future in list(self.pending.values()):
            if pending_run == run_id and not future.done():
                future.cancel()
        for pending_run, future in list(self.permissions.values()):
            if pending_run == run_id and not future.done():
                future.set_result((None, None))
        return True

    def steer_result(self, message, code=None):
        """The one answer to a steer frame: accepted without a code, refused with one."""
        self.emit({"type": "steer_result", "run_id": message.get("run_id"), "steer_id": message.get("steer_id"),
                   "accepted": code is None, "code": code})

    def parse_tools(self, definitions, reserved=()):
        """init's tool definitions as {name, description, inputSchema}, their names added to allowed_names; none may
        be named one of reserved."""
        if not isinstance(definitions, list) or len(definitions) > 128:
            raise RunnerFailure("invalid_tool_definitions")
        tools = []
        for definition in definitions:
            name = definition.get("name") if isinstance(definition, dict) else None
            if not isinstance(name, str) or not TOOL_NAME.fullmatch(name) or name in self.allowed_names or name in reserved:
                raise RunnerFailure("invalid_tool_name")
            schema = definition.get("input_schema", definition.get("inputSchema"))
            if not isinstance(schema, dict) or schema.get("type") != "object":
                raise RunnerFailure("invalid_tool_schema")
            self.allowed_names.add(name)
            tools.append({"name": name, "description": definition.get("description", name), "inputSchema": schema})
        return tools

    async def prewarm(self, message):
        """Start the native client for this config ahead of the init, which gives it that init's system prompt and tools."""
        if self.client is not None:
            raise RunnerFailure("already_initialized")
        await self.start_client(message.get("config", {}))

    async def main(self):
        loop = asyncio.get_running_loop()
        threading.Thread(target=self.read, args=(loop,), daemon=True).start()
        on_stop_signals(loop, self._accept, {"type": "close"})
        try:
            while not self.shutdown:
                message = await self.queue.get()
                kind = message.get("type")
                if kind == "prewarm":
                    await self.prewarm(message)
                elif kind == "init":
                    await self.initialize(message)
                elif kind == "query":
                    if self.client is None or self.active is not None:
                        raise RunnerFailure("runner_busy_or_uninitialized")
                    if not isinstance(message.get("prompt"), str) or not isinstance(message.get("run_id"), str):
                        raise RunnerFailure("invalid_query")
                    self.active = {"id": message["run_id"], "cancelled": False}
                    self.run_task = asyncio.create_task(self.run(message))
                elif kind == "tool_result":
                    match = self.pending.get(message.get("tool_call_id"))
                    if match and match[0] == message.get("run_id") and not match[1].done():
                        match[1].set_result(message)
                elif kind == "interrupt":
                    asyncio.create_task(self.interrupt(message.get("run_id")))
                elif kind == "steer":
                    asyncio.create_task(self.steer(message))
                elif kind == "close":
                    break
                else:
                    raise RunnerFailure("invalid_protocol")
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            self.emit({"type": "error", "code": code, "failure": classify_failure(code),
                       "message": "Character harness could not start"})
        finally:
            self.shutdown = True
            if self.active:
                self.active["cancelled"] = True
            for _, future in list(self.pending.values()):
                if not future.done():
                    future.cancel()
            if self.run_task and not self.run_task.done():
                self.run_task.cancel()
                try:
                    await asyncio.wait_for(self.run_task, 2)
                except (asyncio.CancelledError, asyncio.TimeoutError):
                    pass
            if self.client is not None:
                await self.client.disconnect()


def run_main(runner):
    """A runner script's entry: serve agentd until close, then exit at once."""
    try:
        asyncio.run(runner.main())
        sys.stdout.flush()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    # The stdin reader thread may still block in readline; interpreter shutdown would abort on its lock.
    os._exit(0)


DISABLED_FEATURES = ("shell_tool", "view_image", "apps", "plugins", "memories", "multi_agent",
                     "multi_agent_v2", "browser_use", "browser_use_external", "computer_use",
                     "request_permissions_tool", "code_mode", "code_mode_host", "shell_snapshot",
                     "workspace_dependencies", "skill_search", "skill_mcp_dependency_install",
                     "goals", "sleep_tool", "chronicle", "hooks", "plugin_hooks", "external_migration",
                     "enable_request_compression",
                     # Off by default, but each adds a tool when the user's Codex config turns it on.
                     "code_mode_only", "current_time_reminder", "deferred_executor", "executor_capability_discovery_v2",
                     "multi_env_copy_file", "send_message_to_user_async", "token_budget")


def toml_value(value):
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(k) + "=" + toml_value(v) for k, v in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ",".join(toml_value(v) for v in value) + "]"
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def restricted_catalog(catalog, selected):
    """Model metadata also chooses tools, independent of the feature flags."""
    models = catalog.get("models", [])
    if selected not in (None, "default") and not any(m.get("slug") == selected for m in models):
        raise RunnerFailure("model_catalog_not_verified")
    result = json.loads(json.dumps(catalog))
    for model in result["models"]:
        model["apply_patch_tool_type"] = None
        model["experimental_supported_tools"] = []
        model["supports_search_tool"] = False
        model["node_repl_disabled"] = True
        for key in ("tool_mode", "multi_agent_version", "multi_agent_reasoning_effort"):
            model.pop(key, None)
        for key in ("include_skills_usage_instructions", "include_plugin_usage_instructions", "include_apps_usage_instructions"):
            model[key] = False
    return result


def policy_settings(root, catalog, config, mcp_names=()):
    """mcp_names: the MCP servers of the user's Codex config, which a restricted session turns off one by one;
    an empty mcp_servers table does not replace the user's."""
    if config.get("native_tools"):
        # Native tools follow the user's Codex config, but for web search; only keep role sessions out of the user's history and logs.
        settings = {"model": config["model"], "history.persistence": "none", "check_for_update_on_startup": False,
                    "analytics.enabled": False, "log_dir": str(root / "logs"),
                    "sqlite_home": str(root / "isolated-state-v1" / "sqlite"),
                    # web_access decides over the user's config; live searches the web now, not a cached index.
                    "web_search": "disabled" if config["web_access"] == "off" else "live"}
    else:
        settings = {
            "model": config["model"], "model_catalog_json": str(catalog), "web_search": "disabled",
            "approval_policy": "on-request", "approvals_reviewer": "user", "sandbox_mode": "read-only",
            "project_doc_max_bytes": 0, "skills.bundled.enabled": False, "skills.include_instructions": False,
            "developer_instructions": "",
            "history.persistence": "none", "check_for_update_on_startup": False,
            "notify": [], "orchestrator.skills.enabled": False, "orchestrator.mcp.enabled": False,
            "analytics.enabled": False, "log_dir": str(root / "logs"), "sqlite_home": str(root / "isolated-state-v1" / "sqlite"),
            "features": {**{name: False for name in DISABLED_FEATURES}, "skip_host_skill_discovery": True},
            "mcp_servers": {name: {"enabled": False} for name in mcp_names},
        }
    if config["auth_mode"] == "api_key":
        settings.update(api_provider_settings(config["base_url"]))
    if config["model"] == "default":
        settings.pop("model", None)
    if config.get('effort') is not None:
        settings['model_reasoning_effort'] = config['effort']
    return settings


def api_provider_settings(base_url):
    """The -c settings of the API-key provider at base_url, whose key app-server reads from AAC_CODEX_API_KEY."""
    return {"model_provider": "agentic_complex_api", "model_providers.agentic_complex_api": {
        "name": "Agentic Complex API", "base_url": base_url, "wire_api": "responses", "env_key": "AAC_CODEX_API_KEY",
        "supports_websockets": False}}


def discard_log_db(root):
    """Codex always writes a TRACE log database holding tool output; keep it to one runner process."""
    try:
        entries = list((root / "logs").iterdir())
    except FileNotFoundError:
        return
    for entry in entries:
        if entry.match("logs_*.sqlite*") and (entry.is_symlink() or entry.is_file()):
            entry.unlink(missing_ok=True)


# An empty CODEX_HOME has no sessions to scan, so its app-server answers initialize in well under a second; this is
# the budget of the runner's other codex commands (_command).
PRESEED_TIMEOUT = 10


def backfill_complete(sqlite_home):
    """Whether Codex's newest state database in sqlite_home (state_<schema>.sqlite) has finished its one-time copy of
    CODEX_HOME's sessions; until it has, every app-server start scans all of them before answering initialize."""
    databases = [path for path in Path(sqlite_home).glob("state_*.sqlite") if re.fullmatch(r"state_[0-9]+\.sqlite", path.name)]
    if not databases:
        return False
    newest = max(databases, key=lambda path: int(path.name[6:-7]))
    try:
        db = sqlite3.connect(newest.as_uri() + "?mode=ro", uri=True, timeout=1)
    except sqlite3.Error:
        return False
    try:
        return db.execute("SELECT status FROM backfill_state WHERE id = 1").fetchone() == ("complete",)
    except sqlite3.Error:
        return False
    finally:
        db.close()


async def preseed_backfill(cli, env, settings, home):
    """Starts app-server once on an empty CODEX_HOME (home, removed afterwards) and the runner's sqlite_home, so its
    state database is marked backfilled without the user's sessions. None, or why it is still not."""
    async def refuse(_method, _params):
        raise RunnerFailure("not_answered")
    shutil.rmtree(home, ignore_errors=True)
    home.mkdir(mode=0o700)
    argv = [cli]
    for key in ("sqlite_home", "log_dir", "check_for_update_on_startup", "analytics.enabled"):
        argv.extend(["-c", key + "=" + toml_value(settings[key])])
    server = AppServer(argv + ["app-server", "--listen", "stdio://"], {**env, "CODEX_HOME": str(home)}, str(home), refuse)
    try:
        await server.start()
        # app-server answers initialize only once its startup backfill has finished.
        await server.request("initialize", {"clientInfo": CLIENT_INFO, "capabilities": {"experimentalApi": True}},
                             timeout=PRESEED_TIMEOUT)
    except (OSError, RunnerFailure, asyncio.TimeoutError) as error:
        return str(error) or type(error).__name__
    finally:
        await server.disconnect()
        shutil.rmtree(home, ignore_errors=True)
    return None if backfill_complete(settings["sqlite_home"]) else "backfill_not_complete"


class AppServer:
    def __init__(self, argv, env, cwd, handler):
        self.argv, self.env, self.cwd, self.handler = argv, env, cwd, handler
        self.proc = None
        self.pending = {}
        self.events = asyncio.Queue(maxsize=512)
        # Why the reader stopped, set once it has; kept out of the full queue it may have stopped on.
        self.failed = None
        self.exit_code = None  # app-server's, once it closed its stdout and exited
        self.stopped = asyncio.Event()
        self.write_lock = asyncio.Lock()
        self.next_id = 0
        self.reader = None
        self.handlers = set()

    async def next_event(self):
        """The next notification; RunnerFailure(failed) once the reader has stopped and the queue is empty."""
        get = asyncio.ensure_future(self.events.get())
        stopped = asyncio.ensure_future(self.stopped.wait())
        try:
            await asyncio.wait((get, stopped), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stopped.cancel()
            get.cancel()
        if get.done() and not get.cancelled():
            return get.result()
        if not self.events.empty():
            return self.events.get_nowait()
        raise RunnerFailure(self.failed)

    async def start(self):
        self.proc = await asyncio.create_subprocess_exec(*self.argv, cwd=self.cwd, env=self.env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            limit=MAX_FRAME)
        self.reader = asyncio.create_task(self.read())

    async def write(self, message):
        raw = json.dumps(message, ensure_ascii=False, allow_nan=False).encode() + b"\n"
        if len(raw) > MAX_FRAME:
            raise RunnerFailure("codex_frame_too_large")
        async with self.write_lock:
            self.proc.stdin.write(raw)
            await self.proc.stdin.drain()

    async def request(self, method, params=None, timeout=15):
        self.next_id += 1
        request_id = self.next_id
        future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        try:
            await self.write({"id": request_id, "method": method, "params": params or {}})
            return await asyncio.wait_for(future, timeout)
        finally:
            self.pending.pop(request_id, None)

    async def read(self):
        failure = "codex_disconnected"
        try:
            while True:
                raw = await self.proc.stdout.readline()
                if not raw:
                    for _ in range(20):  # its exit is reaped a moment after its stdout closes
                        if self.proc.returncode is not None:
                            break
                        await asyncio.sleep(.05)
                    failure, self.exit_code = "codex_exited", self.proc.returncode
                    break
                if len(raw) > MAX_FRAME:
                    raise RunnerFailure("codex_frame_too_large")
                message = json.loads(raw)
                if not isinstance(message, dict):
                    raise RunnerFailure("codex_invalid_protocol")
                if "method" in message and "id" in message:
                    if len(self.handlers) >= 32:
                        raise RunnerFailure("codex_request_overflow")
                    task = asyncio.create_task(self.answer(message))
                    self.handlers.add(task)
                    task.add_done_callback(self.handlers.discard)
                elif "method" in message:
                    self.events.put_nowait(message)
                elif message.get("id") in self.pending:
                    future = self.pending[message["id"]]
                    if future.done():
                        continue
                    if "error" in message:
                        rejected = RunnerFailure("codex_request_rejected")
                        rejected.error = message["error"]
                        future.set_exception(rejected)
                    else:
                        future.set_result(message.get("result", {}))
        except (ValueError, asyncio.QueueFull, RunnerFailure) as error:
            failure = str(error) if isinstance(error, RunnerFailure) else \
                "codex_notification_overflow" if isinstance(error, asyncio.QueueFull) else "codex_invalid_protocol"
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(RunnerFailure(failure))
            self.failed = failure
            self.stopped.set()

    async def answer(self, message):
        try:
            result = await self.handler(message["method"], message.get("params", {}))
            # A failed native question must not become Codex's synthesized empty answer.
            if result is not None:
                await self.write({"id": message["id"], "result": result})
        except (Exception, asyncio.CancelledError):
            try:
                await self.write({"id": message["id"], "error": {"code": -32601, "message": "Agentic Complex denied this request"}})
            except Exception:
                pass

    async def disconnect(self):
        for task in list(self.handlers):
            task.cancel()
        if self.proc:
            # app-server shares the runner's process group, which agentd ends.
            await end_child(self.proc, lambda force: self.proc.kill() if force else self.proc.terminate())
        if self.reader and not self.reader.done():
            self.reader.cancel()


class CodexRunner(Runner):
    def __init__(self):
        super().__init__()
        self.thread_id = None
        self.turn_id = None
        self.model = None
        self.token_usage = {}
        # What start_client found for self.config: the CLI's version (None when unknown), its -c settings and the
        # config app-server read back.
        self.cli_version, self.settings, self.effective = None, {}, {}

    async def _command(self, *argv, env=None):
        root = Path(self.config['state_dir']).resolve()
        process = await asyncio.create_subprocess_exec(*argv, cwd=str(root / 'workspace'), stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, env=env)
        async def collect():
            chunks, total = [], 0
            while True:
                chunk = await process.stdout.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_FRAME:
                    raise RunnerFailure("codex_frame_too_large")
                chunks.append(chunk)
            await process.wait()
            return b"".join(chunks)
        try:
            out = await asyncio.wait_for(collect(), 10)
        except (asyncio.TimeoutError, RunnerFailure) as error:
            if process.returncode is None:
                process.kill(); await process.wait()
            if isinstance(error, RunnerFailure):
                raise
            raise RunnerFailure("codex_command_timeout") from None
        if process.returncode:
            raise RunnerFailure("codex_runtime_unavailable")
        return out.decode()

    async def start_client(self, config):
        """Start app-server for this config; the init that follows only starts the thread."""
        self.config = config
        root = Path(config["state_dir"]).resolve()
        for part in ("codex", "logs", "sqlite"):
            (root / part).mkdir(mode=0o700, exist_ok=True)
        discard_log_db(root)
        env = dict(os.environ)
        env.pop("CLAUDE_CONFIG_DIR", None)
        if config["auth_mode"] == "api_key":
            env["CODEX_HOME"] = str(root / "codex")
            env["AAC_CODEX_API_KEY"] = config["api_key"]
        cli = config.get("cli_path")
        if not cli:
            raise RunnerFailure("local_cli_path_required")
        cli = str(Path(cli).resolve())
        native = bool(config.get("native_tools"))
        catalog = None
        mcp_names = []
        if native:
            try:
                diagnostic_version = await self._command(cli, '--version', env=env)
            except (RunnerFailure, OSError):
                diagnostic_version = ''
        else:
            # The three startup probes are independent; running them concurrently cuts restricted cold-start latency.
            ver_res, models_res, mcp_res = await asyncio.gather(
                self._command(cli, '--version', env=env),
                self._command(cli, "debug", "models", "--bundled", env=env),
                self._command(cli, "-c", "features.plugins=false", "mcp", "list", "--json", env=env),
                return_exceptions=True,
            )
            if isinstance(ver_res, (RunnerFailure, OSError)):
                diagnostic_version = ''
            elif isinstance(ver_res, BaseException):
                raise ver_res
            else:
                diagnostic_version = ver_res
            try:
                if isinstance(models_res, BaseException):
                    raise models_res
                original = json.loads(models_res)
            except (ValueError, RunnerFailure) as error:
                raise RunnerFailure('codex_model_catalog_unavailable') from error
            catalog = root / "codex-model-catalog.json"
            catalog.write_text(json.dumps(restricted_catalog(original, config["model"])), encoding="utf-8")
            catalog.chmod(0o600)
            try:
                # Plugins are off in the session, so only the user's own servers are there to turn off: an override
                # of a plugin's server has no transport and Codex refuses to start.
                if isinstance(mcp_res, BaseException):
                    raise mcp_res
                servers = json.loads(mcp_res)
                mcp_names = [server["name"] for server in servers]
                if not isinstance(servers, list) or not all(isinstance(name, str) for name in mcp_names):
                    raise ValueError("invalid mcp list")
            except (ValueError, TypeError, KeyError, RunnerFailure) as error:
                raise RunnerFailure("codex_mcp_list_unavailable") from error
        version_match = re.match(r"codex-cli (\S+)", diagnostic_version.strip())
        version = version_match.group(1) if version_match else None
        settings = policy_settings(root, catalog, config, mcp_names)
        # The user's own CODEX_HOME would copy all of its sessions into a new state database first.
        if config["auth_mode"] == "existing_login" and not backfill_complete(settings["sqlite_home"]):
            failure = await preseed_backfill(cli, env, settings, root / "codex-preseed-home")
            if failure:
                print(f"codex runner could not preseed its state database: {failure}", file=sys.stderr)

        argv = [cli]
        for key, value in settings.items():
            argv.extend(["-c", key + "=" + toml_value(value)])
        argv += ["app-server", "--listen", "stdio://"]
        self.client = AppServer(argv, env, str(root / "workspace"), self.server_request)
        await self.client.start()
        await self.client.request("initialize", {"clientInfo": CLIENT_INFO, "capabilities": {"experimentalApi": True}})
        await self.client.write({"method": "initialized"})
        effective = (await self.client.request("config/read", {"includeLayers": False})).get("config", {})
        servers = effective.get("mcp_servers") or {}
        if not native and (not isinstance(servers, dict) or any(
                not isinstance(server, dict) or server.get("enabled", True) for server in servers.values())):
            raise RunnerFailure("codex_mcp_servers_not_disabled")
        selected_model = config["model"]
        if selected_model == "default":
            available = (await self.client.request("model/list", {"includeHidden": False})).get("data", [])
            selected = next((model for model in available if model.get("isDefault")), None)
            if not selected:
                raise RunnerFailure("codex_default_model_unavailable")
            selected_model = selected.get("model", selected.get("id"))
            if not native:
                restricted_catalog(original, selected_model)
        self.model = selected_model
        self.cli_version, self.settings, self.effective = version, settings, effective

    async def initialize(self, message):
        if self.thread_id is not None:
            raise RunnerFailure("already_initialized")
        if self.client is None:
            await self.start_client(message.get("config", {}))
        elif message.get("config", {}) != self.config:
            raise RunnerFailure("prewarm_config_mismatch")
        config, settings, effective, selected_model = self.config, self.settings, self.effective, self.model
        root, native = Path(config["state_dir"]).resolve(), bool(config.get("native_tools"))
        dynamic = [{"type": "function", **tool} for tool in self.parse_tools(message.get("tools", []))]
        if native:
            # Sandbox, approvals and environments come from the user's config; Codex keeps its own base instructions.
            workspace = config["workspace_dir"]
            start = {"cwd": workspace, "model": selected_model, "developerInstructions": message.get("system_prompt", ""),
                     "modelProvider": settings.get("model_provider"), "ephemeral": True,
                     "runtimeWorkspaceRoots": [workspace], "dynamicTools": dynamic}
        else:
            start = {"cwd": str(root / "workspace"), "model": selected_model, "baseInstructions": message.get("system_prompt", ""),
                     "developerInstructions": "",
                     "modelProvider": settings.get("model_provider"), "ephemeral": True, "sandbox": "read-only",
                     "approvalPolicy": "on-request", "approvalsReviewer": "user", "environments": [],
                     "runtimeWorkspaceRoots": [], "dynamicTools": dynamic}
        thread = await self.client.request("thread/start", start)
        self.thread_id = thread["thread"]["id"]
        self.token_usage = {}
        # The thread's own model and effort; an older app-server's reply has neither.
        model = thread.get("model") or selected_model
        effort = thread["reasoningEffort"] if "reasoningEffort" in thread else effective.get("model_reasoning_effort")
        applied = {**({"model_applied": model == config["model"]} if config["model"] != "default" else {}),
                   **({"effort_applied": effort == config["effort"]} if config.get("effort") and "reasoningEffort" in thread else {})}
        self.emit({"type": "ready", "session_id": self.thread_id, "cli_pid": self.client.proc.pid,
                   "sdk_version": None, "cli_version": self.cli_version, "protocol": "app-server-stdio",
                   "experimental": True, "model": model, "effort": effort, **applied,
                   "tool_names": sorted(self.allowed_names),
                   "tool_inventory_verified": not native,
                   "additional_tools": ["codex_builtin"] if native else ["request_user_input"],
                   "capabilities": self.capabilities()})

    async def main(self):
        try:
            await super().main()
        finally:
            # Runner.main has already waited for the app-server to exit.
            if self.config.get("state_dir"):
                discard_log_db(Path(self.config["state_dir"]).resolve())

    def capabilities(self):
        return {"cancel": "native", "tool_injection": "dynamic_tools",
                "builtin_tools": "unverified" if self.config.get("native_tools") else "disabled_verified",
                "system_prompt": "native", "usage": "tokens", "event_scope": "global",
                "native_questions": "ask_user" in self.allowed_names, "steer": "native"}

    async def approval(self, method, params):
        """Ask the user's approval card; anything but allow_once declines."""
        run = self.active
        allowed = False
        if run and not run["cancelled"] and params.get("threadId") == self.thread_id and params.get("turnId") == self.turn_id:
            if method == "item/commandExecution/requestApproval":
                title, kind = params.get("command") or params.get("reason") or "", "execute"
            elif method == "item/fileChange/requestApproval":
                title, kind = params.get("reason") or "", "edit"
            else:
                title, kind = params.get("reason") or "", "other"
            location = params.get("grantRoot") if kind == "edit" else params.get("cwd")
            option_id, _ = await self.permission_answer(run, {
                "title": title[:500] if isinstance(title, str) else "", "kind": kind,
                "locations": [location] if isinstance(location, str) else None, "raw_input": params,
                "options": [{"option_id": "allow_once", "name": "Allow once", "kind": "allow_once"},
                            {"option_id": "reject_once", "name": "Reject", "kind": "reject_once"}]})
            allowed = option_id == "allow_once" and self.active is run and not run["cancelled"]
        if method == "item/permissions/requestApproval":
            return {"permissions": params.get("permissions", {}) if allowed else {}, "scope": "turn"}
        return {"decision": "accept" if allowed else "decline"}

    async def elicitation(self, params):
        """An MCP server's elicitation: Codex's MCP tool approval, a fieldless form marked mcp_tool_call, becomes an
        approval card naming the tool and its arguments and is accepted once the user allows it. Anything else is
        declined with no card: a question card answers in a later turn, after this request must already be answered."""
        run = self.active
        schema = params.get("requestedSchema")
        meta = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
        approval = params.get("mode") == "form" and isinstance(schema, dict) and not schema.get("properties") \
            and meta.get("codex_approval_kind") == "mcp_tool_call"
        if not (approval and self.config.get("native_tools") and run and not run["cancelled"]
                and params.get("threadId") == self.thread_id and params.get("turnId") in (None, self.turn_id)):
            return {"action": "decline", "content": None}
        title = f"{params.get('serverName')}: {params.get('message') or ''}"
        # The message names only the tool; its arguments come in _meta alone.
        option_id, _ = await self.permission_answer(run, {
            "title": title[:500], "kind": "other", "locations": None,
            "raw_input": {**{key: params[key] for key in ("serverName", "message") if key in params},
                          **{key: meta[key] for key in ("tool_name", "tool_params") if key in meta}},
            "options": [{"option_id": "allow_once", "name": "Allow once", "kind": "allow_once"},
                        {"option_id": "reject_once", "name": "Reject", "kind": "reject_once"}]})
        if option_id == "allow_once" and self.active is run and not run["cancelled"]:
            return {"action": "accept", "content": {}}
        return {"action": "decline", "content": None}

    async def server_request(self, method, params):
        if method == "item/tool/call":
            if not self.active or params.get("threadId") != self.thread_id or params.get("turnId") != self.turn_id \
                    or params.get("tool") not in self.allowed_names or params.get("namespace") not in (None, "functions"):
                return {"success": False, "contentItems": [{"type": "inputText", "text": "invalid_tool_scope"}]}
            result = await self.tool(params["tool"], params.get("arguments", {}), params.get("callId"), item_id=params.get("itemId"))
            content = []
            for item in result.get("content", []):
                if item.get("type") == "text":
                    content.append({"type": "inputText", "text": item.get("text", "")})
                elif item.get("type") == "image":
                    content.append({"type": "inputImage", "imageUrl": "data:" + item["mimeType"] + ";base64," + item["data"]})
            return {"success": not result.get("isError", False), "contentItems": content}
        if self.config.get("native_tools") and method in (
                "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"):
            return await self.approval(method, params)
        if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
            return {"decision": "decline"}
        if method == "item/permissions/requestApproval":
            return {"permissions": {}, "scope": "turn"}
        if method == "item/tool/requestUserInput":
            if 'ask_user' not in self.allowed_names or not self.active or self.active['cancelled'] or params.get('threadId') != self.thread_id or params.get('turnId') != self.turn_id:
                raise RunnerFailure("invalid_tool_scope")
            from character_agent.services.interactions import native_questions, tool_answers
            run, turn_id = self.active, self.turn_id
            try:
                questions = native_questions(params.get('questions'))
                answers = tool_answers(await self.tool('ask_user', {'questions': questions}, params.get('itemId'),
                                                       item_id=params.get('itemId'), kind='question'))
                return {'answers': {q['id']: {'answers': answers[q['id']]} for q in questions}}
            except (ValueError, KeyError, TypeError, asyncio.CancelledError):
                if params.get('isBlocking', True) and self.active is run and self.turn_id == turn_id and not run['cancelled']:
                    await self.interrupt(run['id'])
                raise RunnerFailure("user_answer_unavailable") from None
        if method == "mcpServer/elicitation/request":
            return await self.elicitation(params)
        raise RunnerFailure("unsupported_codex_request")

    async def run(self, message):
        run = self.active
        final_text, usage, context_tokens = "", {}, None
        previous_usage = self.token_usage
        items, streamed_items = {}, set()
        try:
            pending = message.get('ask_user_result')
            # Earlier turns as Responses API messages, oldest first; the caller already applied its egress rules.
            injected = [{'type': 'message', 'role': item['role'], 'content': [
                            {'type': 'input_text' if item['role'] == 'user' else 'output_text', 'text': item['content']}]}
                        for turn in message.get('history') or [] for item in turn]
            if pending:
                injected += [
                    {'type': 'message', 'role': 'user', 'content': [{'type': 'input_text', 'text': message['prompt']}]},
                    {'type': 'function_call', 'call_id': pending['tool_call_id'], 'name': 'ask_user',
                     'arguments': json.dumps(pending['args'], ensure_ascii=False)},
                    {'type': 'function_call_output', 'call_id': pending['tool_call_id'],
                     'output': json.dumps(pending['result'], ensure_ascii=False)}]
            if injected:
                await self.client.request('thread/inject_items', {'threadId': self.thread_id, 'items': injected})
            if run["cancelled"]:
                raise asyncio.CancelledError
            result = await self.client.request("turn/start", {"threadId": self.thread_id,
                "input": [] if pending else [{"type": "text", "text": message["prompt"]}]})
            self.turn_id = result["turn"]["id"]
            if run["cancelled"]:
                # The cancel came while the turn started, when interrupt() had no turn id to send.
                try:
                    await self.client.request("turn/interrupt", {"threadId": self.thread_id, "turnId": self.turn_id},
                                              timeout=2)
                except Exception:
                    raise asyncio.CancelledError from None
            while True:
                notification = await self.client.next_event()
                method, params = notification.get("method"), notification.get("params", {})
                if params.get("threadId") not in (None, self.thread_id) or params.get("turnId") not in (None, self.turn_id):
                    continue
                if method == "turn/plan/updated" and params.get("turnId") == self.turn_id:
                    if not run["cancelled"]:
                        self.emit({"type": "plan", "run_id": run["id"], "title": params.get("explanation"),
                            "steps": [{"text": step["step"], "status": "in_progress" if step["status"] == "inProgress" else step["status"]}
                                      for step in params["plan"]], "source": "codex"})
                elif method in ("item/started", "item/completed") or method.startswith("item/") and method.endswith(("/delta", "Delta")):
                    if run["cancelled"]:
                        continue
                    item = params.get("item", {})
                    item_id = item.get("id") or params.get("itemId")
                    if not item_id:
                        if method == "item/completed" and item.get("type") == "agentMessage" and item.get("phase") != "commentary":
                            final_text = item.get("text", "")
                        elif method == "item/agentMessage/delta":
                            self.emit({"type": "text_delta", "run_id": run["id"], "text": params.get("delta", "")})
                        continue
                    native_kind = item.get("type") or method.split("/")[1]
                    fields = {**items.get(item_id, {}), "item_id": item_id}
                    if "kind" not in fields:
                        fields["kind"] = {"agentMessage": "assistant_text", "reasoning": "reasoning_summary",
                            "commandExecution": "tool_call", "mcpToolCall": "tool_call", "dynamicToolCall": "tool_call",
                            "toolResult": "tool_result", "plan": "plan", "requestUserInput": "question"}.get(native_kind, "other")
                    phase = item.get("phase") or params.get("phase")
                    if phase:
                        fields["phase"] = {"final_answer": "final", "partial_answer": "partial"}.get(phase, phase)
                    parent = item.get("parentItemId") or params.get("parentItemId")
                    if parent:
                        fields["parent_item_id"] = parent
                    if fields["kind"] == "tool_call":
                        fields["name"] = item.get("tool") or item.get("name") or fields.get("name") or native_kind
                        if item.get("command"):
                            fields["summary"] = item["command"][:200]
                        elif isinstance(item.get("arguments"), dict):
                            fields["summary"] = ('Input fields: ' + ', '.join(item['arguments']))[:200]
                        if method == "item/completed":
                            fields["summary"] = ((fields.get("summary") or fields["name"]) + '; ' +
                                str(item.get("status") or "completed"))[:200]
                    elif fields["kind"] == "tool_result":
                        fields["summary"] = "Tool failed" if item.get("error") else "Tool completed"
                    elif fields["kind"] in ("plan", "question") and item.get("text"):
                        fields["summary"] = item["text"][:200]
                    items[item_id] = fields
                    if method in ("item/started", "item/completed"):
                        if method == "item/completed":
                            text = item.get("text", "") if fields["kind"] == "assistant_text" else \
                                "".join(item.get("summary", [])) if fields["kind"] == "reasoning_summary" else ""
                            if text and item_id not in streamed_items:
                                self.emit({"type": "text_delta" if fields["kind"] == "assistant_text" else "item",
                                    "run_id": run["id"], **fields, "status": "delta", "text": text})
                            if fields["kind"] == "assistant_text" and fields.get("phase") != "commentary":
                                final_text = item.get("text", "")
                        self.emit({"type": "item", "run_id": run["id"], **fields,
                                   "status": "started" if method == "item/started" else "completed"})
                    else:
                        frame = {"type": "text_delta" if fields["kind"] == "assistant_text" else "item",
                                 "run_id": run["id"], **fields, "status": "delta"}
                        if fields["kind"] in ("assistant_text", "plan", "question") or method == "item/reasoning/summaryTextDelta":
                            frame["text"] = params.get("delta", "")
                            streamed_items.add(item_id)
                        self.emit(frame)
                elif method == "thread/tokenUsage/updated":
                    usage_info = params.get("tokenUsage") or {}
                    total = usage_info.get("total", {})
                    tokens = {name: value - previous_usage.get(name, 0) for name, value in total.items()}
                    self.token_usage = total
                    last = usage_info.get("last", {}).get("inputTokens")
                    context_tokens = last if isinstance(last, int) else context_tokens
                    # Codex input includes cache hits; the meter counts fresh input and cache reads separately.
                    usage = {"input_tokens": tokens.get("inputTokens", 0) - tokens.get("cachedInputTokens", 0),
                             "output_tokens": tokens.get("outputTokens", 0),
                             "cache_creation_input_tokens": 0,
                             "cache_read_input_tokens": tokens.get("cachedInputTokens", 0),
                             "cached_input_tokens": tokens.get("cachedInputTokens", 0),
                             "reasoning_output_tokens": tokens.get("reasoningOutputTokens", 0),
                             "total_tokens": tokens.get("totalTokens", 0)}
                elif method == "turn/completed" and params.get("turn", {}).get("id") == self.turn_id:
                    turn = params["turn"]
                    success = turn.get("status") == "completed" and not turn.get("error") and not run["cancelled"]
                    self.emit({"type": "result", "run_id": run["id"], "session_id": self.thread_id,
                               "model": self.model,
                               "success": success, "subtype": "success" if success else "cancelled" if run["cancelled"] else "failed",
                               "text": final_text, "final_text": final_text, "usage": usage, "context_tokens": context_tokens,
                               "total_cost_usd": None,
                               "cost_usd": None, "model_usage": {},
                               "failure": None if success or run['cancelled'] else classify_failure(
                                   errors=[(turn.get('error') or {}).get('message', '')],
                                   codex_info=(turn.get('error') or {}).get('codexErrorInfo'),
                                   auth_source=self.config["auth_mode"]),
                               "error": None if success else turn.get("status", "failed")})
                    break
        except asyncio.CancelledError:
            self.emit({"type": "result", "run_id": run["id"], "success": False, "subtype": "cancelled"})
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            exited = [f"Codex app-server exited with code {self.client.exit_code}"] if code == "codex_exited" else None
            self.emit({"type": "error", "run_id": run["id"], "code": code, "failure": classify_failure(code, exited),
                       "message": "Codex character harness failed"})
        finally:
            self.turn_id = None
            if self.active is run:
                self.active = None

    async def steer(self, message):
        run = self.active
        if not run or run["id"] != message.get("run_id") or run["cancelled"]:
            return self.steer_result(message, "no_active_run")
        if not self.turn_id:
            return self.steer_result(message, "not_steerable_now")
        try:
            await self.client.request("turn/steer", {"threadId": self.thread_id,
                "input": [{"type": "text", "text": message.get("text")}], "expectedTurnId": self.turn_id})
        except Exception as error:
            return self.steer_result(message, steer_refusal(getattr(error, "error", None)))
        self.steer_result(message)

    async def interrupt(self, run_id):
        if not self.cancel_active(run_id):
            return
        if self.turn_id:
            # By the time the request fails, run_task may be the next run's.
            task = self.run_task
            try:
                await self.client.request("turn/interrupt", {"threadId": self.thread_id, "turnId": self.turn_id}, timeout=2)
            except Exception:
                if task:
                    task.cancel()


if __name__ == "__main__":
    run_main(CodexRunner())
