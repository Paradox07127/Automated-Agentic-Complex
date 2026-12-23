import asyncio
from contextlib import closing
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
    # The package parent, not this directory, whose http.py would shadow the standard library's.
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from character_agent.harness.tool_bridge import error_result
from character_agent.harness.transport import MAX_FRAME, PROTOCOL_VERSION, classify_failure
from fsutil import atomic_write_json, read_json
from infra.platform import lock_file, new_group_options, on_stop_signals, release_group, signal_group, stop_own_group, track_group
from tool_gateway.policy import WINDOWS

CLIENT_INFO = {"name": "agentic_complex_personal_agent", "version": "1"}


class RunnerFailure(Exception):
    pass


class RpcError(RunnerFailure):
    def __init__(self, code, error):
        super().__init__(code)
        self.error, self.detail = error, error.get("message") or ""


class StdioChild:
    UNAVAILABLE = EXITED = INVALID = TOO_LARGE = TIMEOUT = None
    # Whether it heads a process tree of its own; else it ends with the runner's, which agentd ends.
    OWN_TREE = True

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
                limit=MAX_FRAME, **(new_group_options() if self.OWN_TREE else {}))
        except OSError:
            raise RunnerFailure(self.UNAVAILABLE) from None
        if self.OWN_TREE:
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

    async def ask(self, key, message, timeout):
        future = self.pending[key] = asyncio.get_running_loop().create_future()
        try:
            await self.write(message)
            return await asyncio.wait_for(future, timeout)
        except asyncio.TimeoutError:
            raise RunnerFailure(self.TIMEOUT) from None
        finally:
            self.pending.pop(key, None)

    async def read(self):
        failure = self.EXITED
        try:
            while raw := await self.proc.stdout.readline():
                message = json.loads(raw)
                if not isinstance(message, dict):
                    raise ValueError("not an object")
                self.dispatch(message)
        except (ValueError, TypeError, KeyError, AttributeError):
            failure = self.INVALID
        finally:
            self.closed = failure
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(RunnerFailure(failure))
            self.on_exit(failure)

    def end_tree(self, force=False):
        try:
            if self.OWN_TREE:
                signal_group(self.proc, force)
            elif force:
                self.proc.kill()
            else:
                self.proc.terminate()
        except (ProcessLookupError, PermissionError):
            pass
        if force:
            release_group(self.proc)

    async def disconnect(self):
        """proc.wait() also waits for the pipes, which a descendant may hold open, so the exit is read from returncode."""
        if self.proc:
            self.proc.stdin.close()
            loop = asyncio.get_running_loop()
            for grace, force in ((1, None), (2, False), (2, True)):
                if force is not None and self.proc.returncode is None:
                    self.end_tree(force)
                deadline = loop.time() + grace
                while self.proc.returncode is None and loop.time() < deadline:
                    await asyncio.sleep(.05)
            self.proc._transport.close()
            # What the child started, such as its MCP servers, may outlive it.
            self.end_tree(force=True)
        if self.reader:
            self.reader.cancel()


async def refuse(_method, _params):
    raise RunnerFailure("not_answered")


class JsonRpcChild(StdioChild):
    REFUSAL = REJECTED = None

    def __init__(self, argv, env, cwd, on_request, on_notification, on_exit):
        super().__init__(argv, env, cwd, on_exit)
        self.on_request, self.on_notification = on_request, on_notification
        self.handlers = set()

    def error_code(self, _error):
        return self.REJECTED

    async def request(self, method, params, timeout=30):
        self.next_id += 1
        return await self.ask(self.next_id, {"id": self.next_id, "method": method, "params": params}, timeout)

    def dispatch(self, message):
        if "method" in message and "id" in message:
            task = asyncio.create_task(self.answer(message))
            self.handlers.add(task)
            task.add_done_callback(self.handlers.discard)
        elif "method" in message:
            self.on_notification(message["method"], message.get("params") or {})
        elif (future := self.pending.get(message.get("id"))) and not future.done():
            if "error" in message:
                future.set_exception(RpcError(self.error_code(message["error"]), message["error"]))
            else:
                future.set_result(message.get("result") or {})

    async def answer(self, message):
        try:
            result = await self.on_request(message["method"], message.get("params") or {})
            await self.write({"id": message["id"], "result": result})
        except Exception:
            try:
                await self.write({"id": message["id"], "error": {"code": -32601, "message": self.REFUSAL}})
            except RunnerFailure:
                pass

    async def disconnect(self):
        for task in list(self.handlers):
            task.cancel()
        await super().disconnect()


class Runner:
    def __init__(self):
        self.queue = asyncio.Queue(maxsize=512)
        self.seq = 0
        self.client = None
        self.active = None
        self.run_task = None
        self.pending = {}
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
            while raw := sys.stdin.buffer.readline(MAX_FRAME + 1):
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
        """agentd may die while initialize() still waits for the native client, which must not outlive it: end this
        dedicated process group without waiting for the main queue."""
        stop_own_group()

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
        except (RunnerFailure, ValueError):
            return error_result("tool_failed")
        finally:
            self.pending.pop(call_id, None)

    def network(self, run, ok):
        """Tells agentd once that the engine retries without a network, and once that it is back."""
        if run.get("offline", False) == ok:
            run["offline"] = not ok
            self.emit({"type": "network", "run_id": run["id"], "ok": ok})

    async def permission_answer(self, run, card):
        """(None, None) on timeout or after cancel_active."""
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
        if not self.active or self.active["id"] != run_id:
            return False
        self.active["cancelled"] = True
        for _, future in self.pending.values():
            future.cancel()
        for _, future in self.permissions.values():
            if not future.done():
                future.set_result((None, None))
        return True

    def steer_result(self, message, code=None):
        self.emit({"type": "steer_result", "run_id": message.get("run_id"), "steer_id": message.get("steer_id"),
                   "accepted": code is None, "code": code})

    def parse_tools(self, definitions):
        self.allowed_names = {definition["name"] for definition in definitions}
        return [{"name": definition["name"], "description": definition["description"],
                 "inputSchema": definition["input_schema"]} for definition in definitions]

    async def main(self):
        loop = asyncio.get_running_loop()
        threading.Thread(target=self.read, args=(loop,), daemon=True).start()
        on_stop_signals(loop, self._accept, {"type": "close"})
        try:
            while not self.shutdown:
                message = await self.queue.get()
                kind = message.get("type")
                if kind in ("prewarm", "init"):
                    if self.client is None:
                        await self.start_client(message["config"])
                    if kind == "init":
                        await self.initialize(message)
                elif kind == "query":
                    if self.client is None or self.active is not None:
                        raise RunnerFailure("runner_busy_or_uninitialized")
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
            for _, future in self.pending.values():
                future.cancel()
            if self.run_task:
                self.run_task.cancel()
                await asyncio.wait({self.run_task}, timeout=2)
            if self.client is not None:
                await self.client.disconnect()


def run_main(runner):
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


def app_server_argv(cli, settings):
    argv = [cli]
    for key, value in settings.items():
        argv += ["-c", key + "=" + toml_value(value)]
    return argv + ["app-server", "--listen", "stdio://"]


def restricted_catalog(catalog):
    for model in catalog["models"]:
        model.update(apply_patch_tool_type=None, experimental_supported_tools=[], supports_search_tool=False,
                     node_repl_disabled=True, include_skills_usage_instructions=False,
                     include_plugin_usage_instructions=False, include_apps_usage_instructions=False)
        for key in ("tool_mode", "multi_agent_version", "multi_agent_reasoning_effort"):
            model.pop(key, None)
    return catalog


def check_listed(catalog, model):
    if not any(m.get("slug") == model for m in catalog["models"]):
        raise RunnerFailure("model_catalog_not_verified")


def policy_settings(root, shared, catalog, config, mcp_names=()):
    """An empty mcp_servers table does not replace the user's: a restricted session turns mcp_names off one by one."""
    settings = {"history.persistence": "none", "check_for_update_on_startup": False, "analytics.enabled": False,
                "log_dir": str(root / "logs"), "sqlite_home": str(shared / "isolated-state-v1" / "sqlite")}
    if config.get("native_tools"):
        # web_access decides over the user's config; live searches the web now, not a cached index.
        settings["web_search"] = "disabled" if config["web_access"] == "off" else "live"
    else:
        settings.update({
            "model_catalog_json": str(catalog), "web_search": "disabled",
            "approval_policy": "on-request", "approvals_reviewer": "user", "sandbox_mode": "read-only",
            "project_doc_max_bytes": 0, "skills.bundled.enabled": False, "skills.include_instructions": False,
            "developer_instructions": "",
            "notify": [], "orchestrator.skills.enabled": False, "orchestrator.mcp.enabled": False,
            "features": {**{name: False for name in DISABLED_FEATURES}, "skip_host_skill_discovery": True},
            "mcp_servers": {name: {"enabled": False} for name in mcp_names},
        })
    if config["auth_mode"] == "api_key":
        settings.update(api_provider_settings(config["base_url"]))
    if config["model"] != "default":
        settings["model"] = config["model"]
    if config.get('effort') is not None:
        settings['model_reasoning_effort'] = config['effort']
    return settings


def api_provider_settings(base_url):
    return {"model_provider": "agentic_complex_api", "model_providers.agentic_complex_api": {
        "name": "Agentic Complex API", "base_url": base_url, "wire_api": "responses", "env_key": "AAC_CODEX_API_KEY",
        "supports_websockets": False}}


def discard_log_db(root):
    """Codex always writes a TRACE log database holding tool output; keep it to one runner process."""
    for entry in (root / "logs").glob("logs_*.sqlite*"):
        if entry.is_symlink() or entry.is_file():
            entry.unlink(missing_ok=True)


def backfill_complete(sqlite_home):
    """Until this is true, every app-server start scans all of CODEX_HOME's sessions before answering initialize."""
    databases = [path for path in Path(sqlite_home).glob("state_*.sqlite") if re.fullmatch(r"state_[0-9]+\.sqlite", path.name)]
    if not databases:
        return False
    newest = max(databases, key=lambda path: int(path.name[6:-7]))
    try:
        with closing(sqlite3.connect(newest.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            return db.execute("SELECT status FROM backfill_state WHERE id = 1").fetchone() == ("complete",)
    except sqlite3.Error:
        return False


def file_identity(path):
    try:
        stat = path.stat()
    except FileNotFoundError:
        return None
    return [str(path.resolve()), stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns]


class AppServer(JsonRpcChild):
    UNAVAILABLE, EXITED, INVALID = "codex_runtime_unavailable", "codex_exited", "codex_invalid_protocol"
    TOO_LARGE, TIMEOUT, REJECTED = "codex_frame_too_large", "codex_request_timeout", "codex_request_rejected"
    REFUSAL = "Agentic Complex denied this request"
    OWN_TREE = False

    def __init__(self, argv, env, cwd, on_request):
        # (method, params) of each notification, then None once the reader has stopped.
        self.events = asyncio.Queue()
        super().__init__(argv, env, cwd, on_request, lambda *event: self.events.put_nowait(event),
                         lambda _failure: self.events.put_nowait(None))

    async def next_event(self):
        event = await self.events.get()
        if event is None:
            raise RunnerFailure(self.closed)
        return event


async def handshake(server, **options):
    await server.request("initialize", {"clientInfo": CLIENT_INFO, "capabilities": {"experimentalApi": True}},
                         **options)
    await server.write({"method": "initialized"})


async def preseed_backfill(cli, env, settings, home):
    """Fills the state database from an empty home: the user's own CODEX_HOME would copy all of its sessions into it."""
    shutil.rmtree(home, ignore_errors=True)
    home.mkdir(mode=0o700)
    settings = {key: settings[key]
                for key in ("sqlite_home", "log_dir", "check_for_update_on_startup", "analytics.enabled")}
    server = AppServer(app_server_argv(cli, settings), {**env, "CODEX_HOME": str(home)}, str(home), refuse)
    try:
        await server.start()
        # Answered only once its startup backfill has finished.
        await handshake(server, timeout=10)
    except RunnerFailure:
        pass
    finally:
        await server.disconnect()
        shutil.rmtree(home, ignore_errors=True)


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
        cwd = str(Path(self.config['state_dir']).resolve() / 'workspace')
        process = await asyncio.create_subprocess_exec(*argv, cwd=cwd,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, env=env)
        try:
            out, _ = await asyncio.wait_for(process.communicate(), 10)
        except asyncio.TimeoutError:
            process.kill()
            await process.wait()
            raise RunnerFailure("codex_command_timeout") from None
        if process.returncode:
            raise RunnerFailure("codex_runtime_unavailable")
        return out.decode()

    async def start_client(self, config):
        self.config = config
        root = Path(config["state_dir"]).resolve()
        for part in ("codex", "logs"):
            (root / part).mkdir(mode=0o700, exist_ok=True)
        discard_log_db(root)
        env = dict(os.environ)
        if config["auth_mode"] == "api_key":
            env["CODEX_HOME"] = str(root / "codex")
            env["AAC_CODEX_API_KEY"] = config["api_key"]
        cli = str(Path(config["cli_path"]).resolve())
        if config.get("native_tools"):
            try:
                self.cli_version = await self.version(cli, env)
            except (RunnerFailure, OSError):
                pass
            return await self.connect(cli, env)
        shared = Path(config.get("shared_dir") or root)
        # What a restricted start asks the CLI; the same until the program or the user's config changes.
        path = shared / "codex-facts.json"
        home = Path(env.get("CODEX_HOME") or Path.home() / ".codex")
        key = [file_identity(Path(cli)), file_identity(home / "config.toml")]
        try:
            facts = read_json(path)
            if facts["key"] == key:
                return await self.connect(cli, env, facts)
        except (OSError, ValueError, KeyError):
            pass
        except RunnerFailure:
            # Stale in a way the key does not show, such as an MCP server of the system's config.
            if self.client:
                await self.client.disconnect()
        facts = {"key": key, **await self.ask_cli(cli, env)}
        atomic_write_json(path, facts)
        await self.connect(cli, env, facts)

    async def version(self, cli, env):
        found = re.match(r"\s*codex-cli (\S+)", await self._command(cli, "--version", env=env))
        return found and found[1]

    async def ask_cli(self, cli, env):
        async def version():
            try:
                return await self.version(cli, env)
            except (RunnerFailure, OSError):
                return None

        async def listed(failure, *argv):
            try:
                return json.loads(await self._command(cli, *argv, env=env))
            except (ValueError, RunnerFailure) as error:
                raise RunnerFailure(failure) from error

        # An override of a plugin's server has no transport, and Codex then refuses to start.
        found, models, servers = await asyncio.gather(
            version(), listed("codex_model_catalog_unavailable", "debug", "models", "--bundled"),
            listed("codex_mcp_list_unavailable", "-c", "features.plugins=false", "mcp", "list", "--json"))
        if not isinstance(servers, list):
            raise RunnerFailure("codex_mcp_list_unavailable")
        return {"version": found, "catalog": restricted_catalog(models), "mcp_names": [server["name"] for server in servers]}

    async def connect(self, cli, env, facts=None):
        """Starts app-server; facts: a restricted session's, None for one with Codex's own tools."""
        config, root = self.config, Path(self.config["state_dir"]).resolve()
        shared, catalog = Path(config.get("shared_dir") or root), root / "codex-model-catalog.json"
        if facts:
            self.cli_version = facts["version"]
            if config["model"] != "default":
                check_listed(facts["catalog"], config["model"])
            catalog.write_text(json.dumps(facts["catalog"]), encoding="utf-8")
            catalog.chmod(0o600)
        self.settings = policy_settings(root, shared, catalog, config, facts["mcp_names"] if facts else ())
        if config["auth_mode"] == "existing_login" and not backfill_complete(self.settings["sqlite_home"]):
            with open(shared / "codex-seed.lock", "a", encoding="utf-8") as held:
                await asyncio.to_thread(lock_file, held)
                if not backfill_complete(self.settings["sqlite_home"]):
                    await preseed_backfill(cli, env, self.settings, root / "codex-preseed-home")

        self.client = AppServer(app_server_argv(cli, self.settings), env, str(root / "workspace"), self.server_request)
        await self.client.start()
        await handshake(self.client)
        self.effective = (await self.client.request("config/read", {"includeLayers": False})).get("config", {})
        servers = self.effective.get("mcp_servers") or {}
        if facts and any(server.get("enabled", True) for server in servers.values()):
            raise RunnerFailure("codex_mcp_servers_not_disabled")
        self.model = config["model"]
        if self.model == "default":
            available = (await self.client.request("model/list", {"includeHidden": False})).get("data", [])
            selected = next((model for model in available if model.get("isDefault")), None)
            if not selected:
                raise RunnerFailure("codex_default_model_unavailable")
            self.model = selected.get("model", selected.get("id"))
            if facts:
                check_listed(facts["catalog"], self.model)

    async def dynamic_tools(self, definitions):
        """Codex loads a deferred tool of a namespace through its tool search, which only the models it lists have."""
        tools = [{"type": "function", **tool} for tool in self.parse_tools(definitions)]
        later = [definition["name"] for definition in definitions if definition.get("deferred")]
        if not later or not self.config.get("native_tools"):
            return tools
        listed = (await self.client.request("model/list", {"includeHidden": True})).get("data", [])
        if self.model not in {model.get("model", model.get("id")) for model in listed}:
            return tools
        return [*(tool for tool in tools if tool["name"] not in later),
                {"type": "namespace", "name": "agentic_complex", "description": "More tools of this app: " + ", ".join(later),
                 "tools": [{**tool, "deferLoading": True} for tool in tools if tool["name"] in later]}]

    async def initialize(self, message):
        config, native = self.config, bool(self.config.get("native_tools"))
        start = {"model": self.model, "modelProvider": self.settings.get("model_provider"), "ephemeral": True,
                 "dynamicTools": await self.dynamic_tools(message["tools"])}
        if native:
            workspace = config["workspace_dir"]
            start.update(cwd=workspace, developerInstructions=message["system_prompt"],
                         runtimeWorkspaceRoots=[workspace])
        else:
            start.update(cwd=str(Path(config["state_dir"]).resolve() / "workspace"),
                         baseInstructions=message["system_prompt"],
                         developerInstructions="", sandbox="read-only", approvalPolicy="on-request",
                         approvalsReviewer="user", environments=[], runtimeWorkspaceRoots=[])
        thread = await self.client.request("thread/start", start)
        self.thread_id = thread["thread"]["id"]
        model = thread.get("model") or self.model
        effort = thread.get("reasoningEffort", self.effective.get("model_reasoning_effort"))
        applied = {**({"model_applied": model == config["model"]} if config["model"] != "default" else {}),
                   **({"effort_applied": effort == config["effort"]} if config.get("effort") and "reasoningEffort" in thread else {})}
        self.emit({"type": "ready", "session_id": self.thread_id, "sdk_version": None,
                   "cli_version": self.cli_version, "model": model, "effort": effort, **applied,
                   "tool_names": sorted(self.allowed_names),
                   "tool_inventory_verified": not native})

    async def main(self):
        try:
            await super().main()
        finally:
            if self.config:
                discard_log_db(Path(self.config["state_dir"]).resolve())

    def turn_of(self, params):
        run = self.active
        return run if run and not run["cancelled"] and params.get("threadId") == self.thread_id \
            and params.get("turnId") == self.turn_id else None

    async def allowed(self, run, title, kind, location, raw_input):
        option_id, _ = await self.permission_answer(run, {
            "title": title[:500] if isinstance(title, str) else "", "kind": kind,
            "locations": [location] if isinstance(location, str) else None, "raw_input": raw_input,
            "options": [{"option_id": "allow_once", "name": "Allow once", "kind": "allow_once"},
                        {"option_id": "reject_once", "name": "Reject", "kind": "reject_once"}]})
        return option_id == "allow_once" and self.active is run and not run["cancelled"]

    async def approval(self, method, params):
        run = self.turn_of(params)
        kind = {"item/commandExecution/requestApproval": "execute",
                "item/fileChange/requestApproval": "edit"}.get(method, "other")
        allowed = bool(run and self.config.get("native_tools")) and await self.allowed(
            run, kind == "execute" and params.get("command") or params.get("reason"), kind,
            params.get("grantRoot" if kind == "edit" else "cwd"), params)
        if kind == "other":
            return {"permissions": params.get("permissions", {}) if allowed else {}, "scope": "turn"}
        return {"decision": "accept" if allowed else "decline"}

    async def elicitation(self, params):
        """Only Codex's MCP tool approval gets a card: a question card would answer after this request must be answered."""
        run = self.turn_of({**params, "turnId": params.get("turnId") or self.turn_id})
        schema, meta = params.get("requestedSchema"), params.get("_meta") or {}
        approval = params.get("mode") == "form" and isinstance(schema, dict) and not schema.get("properties") \
            and meta.get("codex_approval_kind") == "mcp_tool_call"
        if approval and run and self.config.get("native_tools") and await self.allowed(
                run, f"{params.get('serverName')}: {params.get('message') or ''}", "other", None,
                {**{key: params[key] for key in ("serverName", "message") if key in params},
                 **{key: meta[key] for key in ("tool_name", "tool_params") if key in meta}}):
            return {"action": "accept", "content": {}}
        return {"action": "decline", "content": None}

    async def server_request(self, method, params):
        if method == "item/tool/call":
            if not self.turn_of(params):
                return {"success": False, "contentItems": [{"type": "inputText", "text": "invalid_tool_scope"}]}
            result = await self.tool(params["tool"], params.get("arguments", {}), params.get("callId"), item_id=params.get("itemId"))
            content = []
            for item in result["content"]:
                if item.get("type") == "text":
                    content.append({"type": "inputText", "text": item.get("text", "")})
                elif item.get("type") == "image":
                    content.append({"type": "inputImage", "imageUrl": "data:" + item["mimeType"] + ";base64," + item["data"]})
            return {"success": not result["isError"], "contentItems": content}
        if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval",
                      "item/permissions/requestApproval"):
            return await self.approval(method, params)
        if method == "item/tool/requestUserInput":
            run, turn_id = self.turn_of(params), self.turn_id
            if 'ask_user' not in self.allowed_names or not run:
                raise RunnerFailure("invalid_tool_scope")
            from character_agent.services.interactions import native_questions, tool_answers
            try:
                questions = native_questions(params.get('questions'))
                answers = tool_answers(await self.tool('ask_user', {'questions': questions}, params.get('itemId'),
                                                       item_id=params.get('itemId'), kind='question'))
                return {'answers': {q['id']: {'answers': answers[q['id']]} for q in questions}}
            except (ValueError, KeyError, TypeError):
                # A failed question must not become Codex's synthesized empty answer.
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
                "input": [] if pending else [{"type": "text", "text": message["prompt"]}],
                **({"outputSchema": self.config["output_schema"]} if self.config.get("output_schema") else {})})
            self.turn_id = result["turn"]["id"]
            if run["cancelled"]:
                # The cancel came while the turn started, when interrupt() had no turn id to send.
                try:
                    await self.client.request("turn/interrupt", {"threadId": self.thread_id, "turnId": self.turn_id},
                                              timeout=2)
                except RunnerFailure:
                    raise asyncio.CancelledError from None
            while True:
                method, params = await self.client.next_event()
                if params.get("threadId") not in (None, self.thread_id) or params.get("turnId") not in (None, self.turn_id):
                    continue
                if method == "error" and params["willRetry"]:
                    if classify_failure(codex_info=params["error"].get("codexErrorInfo"))["code"] == "network":
                        self.network(run, False)
                    continue
                if method.startswith("item/"):
                    self.network(run, True)
                if method == "turn/plan/updated":
                    if not run["cancelled"]:
                        self.emit({"type": "plan", "run_id": run["id"], "title": params.get("explanation"),
                            "steps": [{"text": step["step"], "status": "in_progress" if step["status"] == "inProgress" else step["status"]}
                                      for step in params["plan"]], "source": "codex"})
                elif method in ("item/started", "item/completed") or method.startswith("item/") and method.endswith(("/delta", "Delta")):
                    if run["cancelled"]:
                        continue
                    item = params.get("item", {})
                    item_id = item.get("id") or params.get("itemId")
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
                            fields["ok"] = item.get("status") in (None, "completed") and not item.get("error")
                            fields["summary"] = ((fields.get("summary") or fields["name"]) + '; ' +
                                str(item.get("status") or "completed"))[:200]
                    elif fields["kind"] == "tool_result":
                        fields["ok"] = not item.get("error")
                        fields["summary"] = "Tool completed" if fields["ok"] else "Tool failed"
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
                    self.token_usage = usage_info.get("total", {})
                    tokens = {name: value - previous_usage.get(name, 0) for name, value in self.token_usage.items()}
                    context_tokens = usage_info.get("last", {}).get("inputTokens", context_tokens)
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
                    error = turn.get("error") or {}
                    success = turn.get("status") == "completed" and not error and not run["cancelled"]
                    self.emit({"type": "result", "run_id": run["id"], "session_id": self.thread_id,
                               "model": self.model,
                               "success": success, "subtype": "success" if success else "cancelled" if run["cancelled"] else "failed",
                               "text": final_text, "usage": usage, "context_tokens": context_tokens,
                               "cost_usd": None,
                               "failure": None if success or run['cancelled'] else classify_failure(
                                   errors=[error.get('message', '')], codex_info=error.get('codexErrorInfo'),
                                   auth_source=self.config["auth_mode"]),
                               "error": None if success else turn.get("status", "failed")})
                    break
        except asyncio.CancelledError:
            self.emit({"type": "result", "run_id": run["id"], "success": False, "subtype": "cancelled"})
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            exited = None
            if code == "codex_exited":
                for _ in range(20):  # its exit is reaped a moment after its stdout closes
                    if self.client.proc.returncode is not None:
                        break
                    await asyncio.sleep(.05)
                exited = [f"Codex app-server exited with code {self.client.proc.returncode}"]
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
        code = None
        try:
            await self.client.request("turn/steer", {"threadId": self.thread_id,
                "input": [{"type": "text", "text": message.get("text")}], "expectedTurnId": self.turn_id})
        except RpcError as error:
            info = (error.error.get("data") or {}).get("codexErrorInfo") or {}
            text = error.detail
            code = "not_steerable_now" if "activeTurnNotSteerable" in info or text.startswith("cannot steer") else \
                "no_active_run" if text.startswith(("no active turn", "expected active turn id")) else "steer_failed"
        except RunnerFailure:
            code = "steer_failed"
        self.steer_result(message, code)

    async def interrupt(self, run_id):
        if not self.cancel_active(run_id):
            return
        if self.turn_id:
            # By the time the request fails, run_task may be the next run's.
            task = self.run_task
            try:
                await self.client.request("turn/interrupt", {"threadId": self.thread_id, "turnId": self.turn_id}, timeout=2)
            except RunnerFailure:
                task.cancel()


if __name__ == "__main__":
    run_main(CodexRunner())
