import asyncio
from contextlib import closing
import json
import logging
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile

from fsutil import atomic_write_json, read_json
from infra.fault import slip
from infra.platform import lock_file

from . import codex_prefix
from .codex_client import DECLINED, POLICIES, AppServer, app_server_argv, granted, handshake, matches_turn, read_count, refused, turn_policy
from .runner import ASKED_NOW, PERMISSION_OPTIONS, Runner, form_declined
from .stdio import RpcError, RunnerFailure, on_loop, refuse
from .transport import STARTUP_TIMEOUT, classify_failure, runner_environment

LOG = logging.getLogger(__name__)
KEEP_TIMEOUT = 20  # seconds
_keeping = set()  # the tasks that have instructions kept, on the engines' loop
DISABLED_FEATURES = ("shell_tool", "view_image", "apps", "plugins", "memories", "multi_agent",
                     "multi_agent_v2", "browser_use", "browser_use_external", "computer_use",
                     "request_permissions_tool", "code_mode", "code_mode_host", "shell_snapshot",
                     "workspace_dependencies", "skill_search", "skill_mcp_dependency_install",
                     "goals", "sleep_tool", "chronicle", "hooks", "plugin_hooks", "external_migration",
                     "enable_request_compression",
                     # Off by default, but each adds a tool when the user's Codex config turns it on.
                     "code_mode_only", "current_time_reminder", "deferred_executor", "executor_capability_discovery_v2",
                     "multi_env_copy_file", "send_message_to_user_async", "token_budget")


def restricted_catalog(catalog):
    for model in catalog["models"]:
        model.update(apply_patch_tool_type=None, experimental_supported_tools=[], supports_search_tool=False,
                     node_repl_disabled=True, include_skills_usage_instructions=False,
                     include_plugin_usage_instructions=False, include_apps_usage_instructions=False)
        for key in ("tool_mode", "multi_agent_version", "multi_agent_reasoning_effort"):
            model.pop(key, None)
    return catalog


def policy_settings(root, shared, catalog, config, mcp_names=()):
    """An empty mcp_servers table does not replace the user's: a restricted session turns mcp_names off one by one."""
    settings = {"history.persistence": "none", "check_for_update_on_startup": False, "analytics.enabled": False,
                "log_dir": str(root / "logs"), "sqlite_home": str(shared / "isolated-state-v1" / "sqlite")}
    if config.get("native_tools"):
        # web_access decides over the user's config; live searches the web now, not a cached index.
        settings["web_search"] = "disabled" if config["web_access"] == "off" else "live"
        if not config.get("awaits_agents"):
            settings["features.memories"] = False  # a chat has her own memory; Codex's is of coding work
    else:
        settings.update({
            "model_catalog_json": str(catalog), "web_search": "disabled",
            "approval_policy": "on-request", "approvals_reviewer": "user", "sandbox_mode": "read-only",
            "project_doc_max_bytes": 0, "skills.bundled.enabled": False, "skills.include_instructions": False,
            # Its text on the read-only sandbox is about Codex's own tools, which are off: the model refuses the app's by it.
            "developer_instructions": "", "include_permissions_instructions": False,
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
    if config.get('model_provider'):
        settings['model_provider'] = config['model_provider']
    return settings


def api_provider_settings(base_url):
    return {"model_provider": "agentic_complex_api", "model_providers.agentic_complex_api": {
        "name": "Agentic Complex API", "base_url": base_url, "wire_api": "responses", "env_key": "AAC_CODEX_API_KEY",
        "supports_websockets": False}}


def turn_usage(tokens):
    """Codex input includes cache hits; the meter counts fresh input and cache reads separately."""
    return {"input_tokens": tokens.get("inputTokens", 0) - tokens.get("cachedInputTokens", 0),
            "output_tokens": tokens.get("outputTokens", 0),
            "cache_creation_input_tokens": 0,
            "cache_read_input_tokens": tokens.get("cachedInputTokens", 0),
            "reasoning_output_tokens": tokens.get("reasoningOutputTokens", 0),
            "total_tokens": tokens.get("totalTokens", 0)}


def discard_log_db(root):
    """Codex always writes a TRACE log database holding tool output; keep it to one session."""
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


async def preseed_backfill(cli, env, settings, home):
    """Fills the state database from an empty home: the user's own CODEX_HOME would copy all of its sessions into it."""
    shutil.rmtree(home, ignore_errors=True)
    home.mkdir(mode=0o700, exist_ok=True)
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


def stop_keeping():
    """agentd ends: returns once no program that keeps instructions runs."""
    async def stop():
        for task in _keeping:
            task.cancel()
        if _keeping:
            await asyncio.wait(_keeping)
    on_loop(stop()).result()


class CodexRunner(Runner):
    NAME = "Codex app-server"

    def __init__(self, *args):
        super().__init__(*args)
        self.thread_id = None
        self.turn_id = None
        self.model = None
        self.token_usage = {}
        self.approval_mode = None  # the one its thread is in
        self.helpers = {}  # thread -> (owning run, turn id or None while it rests)
        self.last_run = None
        self.helper_cards = {}  # task waiting for an answer -> thread
        # Of a session whose instructions come again: what makes them the same, how it began, and the kept thread it goes on from.
        self.prefix = self.opening = self.kept = None
        self.keeps = False  # they are to be kept once it has ended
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
            raise RunnerFailure("codex_command_timeout") from None
        finally:
            if process.returncode is None:
                process.kill()
        if process.returncode:
            raise RunnerFailure("codex_runtime_unavailable")
        return out.decode()

    async def start_client(self):
        config = self.config
        root = Path(config["state_dir"]).resolve()
        for part in ("codex", "logs"):
            (root / part).mkdir(mode=0o700, exist_ok=True)
        discard_log_db(root)
        env = self.env
        if config["auth_mode"] == "api_key":
            env["CODEX_HOME"] = str(root / "codex")
            env["AAC_CODEX_API_KEY"] = config["api_key"]
        cli = str(Path(config["cli_path"]).resolve())
        if config.get("native_tools"):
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
            catalog.write_text(json.dumps(facts["catalog"]), encoding="utf-8")
            catalog.chmod(0o600)
        self.settings = policy_settings(root, shared, catalog, config, facts["mcp_names"] if facts else ())
        if config.get("warms"):
            # Codex writes what a thread it goes on with holds to its databases: they go with this session's folder.
            await self.seed(cli, env, shared, root / "sqlite")
            self.settings["sqlite_home"] = str(root / "sqlite")
        elif config["auth_mode"] == "existing_login" and not backfill_complete(self.settings["sqlite_home"]):
            with open(shared / "codex-seed.lock", "a", encoding="utf-8") as held:
                await asyncio.to_thread(lock_file, held)
                if not backfill_complete(self.settings["sqlite_home"]):
                    await preseed_backfill(cli, env, self.settings, root / "codex-preseed-home")

        self.cli = cli
        self.client = AppServer(app_server_argv(cli, self.settings), env, str(root / "workspace"), self.server_request,
                                self.exited)
        await self.client.start()
        await handshake(self.client, timeout=STARTUP_TIMEOUT)
        self.effective = (await self.client.request("config/read", {"includeLayers": False})).get("config", {})
        servers = self.effective.get("mcp_servers") or {}
        if facts and any(server.get("enabled", True) for server in servers.values()):
            raise RunnerFailure("codex_mcp_servers_not_disabled")
        known = {row.get("slug") for row in facts["catalog"]["models"]} if facts else None
        if "model_provider" not in self.settings and self.effective.get("model_provider") not in (None, "openai"):
            known = None  # a provider of the user's own has models no catalog lists
        self.model = config["model"] if config["model"] != "default" else self.effective.get("model")
        if not self.model or config["model"] == "default" and known is not None and self.model not in known:
            available = (await self.client.request("model/list", {"includeHidden": False})).get("data", [])
            selected = next((model for model in available if model.get("isDefault")), None)
            if not selected:
                raise RunnerFailure("codex_default_model_unavailable")
            self.model = selected.get("model", selected.get("id"))
        if known is not None and self.model not in known:
            raise RunnerFailure("model_catalog_not_verified")

    async def seed(self, cli, env, shared, target):
        """Copies the databases of this version of Codex from an empty home, which no app-server writes to, into target."""
        seed = shared / "isolated-state-v1" / f"seed-{self.cli_version}"
        with open(shared / "codex-seed.lock", "a", encoding="utf-8") as held:
            await asyncio.to_thread(lock_file, held)
            if not seed.exists():
                for old in seed.parent.glob("seed-*"):
                    shutil.rmtree(old)
                made = seed.with_name("seed-new")
                made.mkdir(mode=0o700, parents=True)
                await preseed_backfill(cli, env, {**self.settings, "sqlite_home": str(made)}, shared / "codex-seed-home")
                if not backfill_complete(made):
                    return  # this session's app-server makes its own, and the next session tries again
                made.rename(seed)
            await asyncio.to_thread(shutil.copytree, seed, target, dirs_exist_ok=True)

    def dynamic_tools(self, definitions, listed):
        """Codex loads a deferred tool of a namespace through its tool search, which only the models it lists have."""
        tools = [{"type": "function", **tool} for tool in self.parse_tools(definitions)]
        later = [definition["name"] for definition in definitions if definition.get("deferred")]
        if not later or not self.config.get("native_tools"):
            return tools
        if self.model not in listed:
            return tools
        return [*(tool for tool in tools if tool["name"] not in later),
                {"type": "namespace", "name": "agentic_complex", "description": "More tools of this app: " + ", ".join(later),
                 "tools": [{**tool, "deferLoading": True} for tool in tools if tool["name"] in later]}]

    async def initialize(self, message):
        config, native = self.config, bool(self.config.get("native_tools"))
        listed = {model.get("model", model.get("id")): model
                  for model in (await self.client.request("model/list", {"includeHidden": True})).get("data", [])}
        start = {"model": self.model, "modelProvider": self.settings.get("model_provider"), "ephemeral": True,
                 "dynamicTools": self.dynamic_tools(message["tools"], listed)}
        if config.get("service_tier"):
            start["serviceTier"] = config["service_tier"]
        if native:
            workspace, self.approval_mode = config["workspace_dir"], config["approval_mode"]
            # In a chat hers take the place of Codex's own, which give it another character and tell it how to do long work.
            says = {"developerInstructions": message["system_prompt"]} if config.get("awaits_agents") else \
                {"baseInstructions": message["system_prompt"], "developerInstructions": ""}
            start.update(POLICIES[config["approval_mode"]], cwd=workspace, runtimeWorkspaceRoots=[workspace], **says)
        else:
            start.update(cwd=str(Path(config["state_dir"]).resolve() / "workspace"),
                         baseInstructions=message["system_prompt"],
                         developerInstructions="", sandbox="read-only", approvalPolicy="on-request",
                         approvalsReviewer="user", environments=[], runtimeWorkspaceRoots=[])
        # A provider the user's own configuration names is unknown in the home keep() begins the thread in.
        provider = start["modelProvider"] or self.effective.get("model_provider")
        if config.get("warms") and len(message["system_prompt"]) >= codex_prefix.SHORTEST \
                and (config["auth_mode"] == "api_key" or provider in (None, "openai")):
            self.opening = start
            self.prefix = codex_prefix.key(message["system_prompt"], start["dynamicTools"], self.model, config.get("effort"),
                                           config.get("service_tier"), config.get("output_schema"), config["auth_mode"], self.cli_version,
                                           config["base_url"] if config["auth_mode"] == "api_key" else None)
            self.kept = codex_prefix.find(self.prefix)
        thread = await self.go_on(self.client, self.kept) if self.kept else None
        if thread is None:
            self.kept = None
            if not native:
                # No setting leaves out the user's own AGENTS.md. A thread that does is ephemeral for good, so none is kept of it;
                # Codex says both kinds of instructions, and an older one that does not know the field needs them here too.
                start = {**start, "isolatedDynamicTools": True, "baseInstructions": "", "developerInstructions": message["system_prompt"]}
            thread = await self.client.request("thread/start", start, timeout=STARTUP_TIMEOUT)
        self.thread_id = thread["thread"]["id"]
        model = thread.get("model") or self.model
        effort = thread.get("reasoningEffort", self.effective.get("model_reasoning_effort"))
        applied = {**({"model_applied": model == config["model"]} if config["model"] != "default" else {}),
                   **({"effort_applied": effort == config["effort"]} if config.get("effort") and "reasoningEffort" in thread else {})}
        self.emit({"type": "ready", "session_id": self.thread_id, "sdk_version": None,
                   "cli_version": self.cli_version, "model": model, "effort": effort, **applied,
                   "tool_names": sorted(self.allowed_names),
                   "prompt_images": "image" in listed.get(model, {}).get("inputModalities", ["image"]),
                   "tool_inventory_verified": not native})
        if native:
            self.emit({"type": "approval_mode", "mode": next(
                (mode for mode, policy in POLICIES.items() if all(thread.get(key) == policy[key] for key in
                                                                  ("approvalPolicy", "approvalsReviewer"))), "ask")})

    async def go_on(self, client, kept):
        """Codex's reply to going on from a copy of the thread, or None when it refuses."""
        path = codex_prefix.copy(kept, Path(self.config["state_dir"]).resolve() / "threads")
        start = {key: value for key, value in self.opening.items() if key not in ("ephemeral", "dynamicTools", "environments")}
        try:
            return await client.request("thread/resume", {**start, "threadId": kept.ident, "path": path, "excludeTurns": True},
                                        timeout=STARTUP_TIMEOUT)
        except RpcError as error:
            LOG.warning("Codex does not go on from a kept thread: %s", error.detail)
            codex_prefix.note(self.prefix, None)
            return None

    async def keep(self):
        """Has the provider keep the instructions of this session, which has ended, for those after it."""
        try:
            async with asyncio.timeout(KEEP_TIMEOUT):
                # The next session may work in this one's folder by now.
                with tempfile.TemporaryDirectory(prefix="keep-", dir=Path(self.config["state_dir"]).resolve().parent,
                                                 ignore_cleanup_errors=True) as folder:
                    await self.keep_in(Path(folder))
        except (RunnerFailure, OSError) as error:  # the next session asks as this one did
            LOG.warning("the instructions were not kept: %s", getattr(error, "detail", None) or error or "timeout")

    async def keep_in(self, folder):
        workspace, home = str(folder / "workspace"), folder / "opening"
        home.mkdir(mode=0o700)
        asker = CodexRunner({**self.config, "state_dir": str(folder)},
                            {**self.env, **runner_environment(folder, auth_mode=self.config["auth_mode"])})
        asker.opening, asker.prefix = {**self.opening, "cwd": workspace}, self.prefix
        try:
            await asker.start_client()
            # A home without a sign-in or sessions: this one asks no model. Codex does not start on settings for servers that home does not have.
            settings = {name: value for name, value in asker.settings.items() if name != "mcp_servers"}
            opener = AppServer(app_server_argv(asker.cli, {**settings, "sqlite_home": str(home)}), {**asker.env, "CODEX_HOME": str(home)},
                               workspace, refuse)
            try:
                await opener.start()
                await handshake(opener, timeout=STARTUP_TIMEOUT)
                thread = (await opener.request("thread/start", {**asker.opening, "ephemeral": False, "historyMode": "legacy"}))["thread"]
                await opener.request("thread/inject_items", {"threadId": thread["id"], "items": [
                    {"type": "message", "role": "user", "content": [{"type": "input_text", "text": codex_prefix.OPENING}]}]})
            finally:
                await opener.disconnect()
            file = Path(thread["path"])
            kept = codex_prefix.Thread(thread["id"], file.name, file.read_bytes())
            if await asker.go_on(asker.client, kept) is None or not self.emit({"type": "may_ask"}):
                return
            usage, status = {}, None
            try:
                await asker.client.begin_turn({"threadId": kept.ident, "input": [], "environments": [], **self.answer_form()})
                while status is None:
                    method, params = await asker.client.next_event()
                    if method == "thread/tokenUsage/updated":
                        usage = turn_usage(params["tokenUsage"]["total"])
                    elif method == "turn/completed":
                        status = params["turn"]["status"]
            finally:
                if usage:
                    self.emit({"type": "own_turn", "run_id": None, "text": "", "model": self.model, "usage": usage, "cost_usd": None})
            if status == "completed":
                codex_prefix.note(self.prefix, kept)
        finally:
            if asker.client:
                await asker.client.disconnect()

    async def clean_up(self):
        discard_log_db(Path(self.config["state_dir"]).resolve())
        if self.keeps and not codex_prefix.tried(self.prefix):
            codex_prefix.note(self.prefix, None)  # a failure is not paid for again with each session
            task = asyncio.create_task(self.keep())
            _keeping.add(task)
            task.add_done_callback(_keeping.discard)

    @property
    def at_work(self):
        return any(turn for _, turn in self.helpers.copy().values())

    def exited(self, failure):
        self.helpers.clear()
        super().exited(failure)

    def notification(self, method, params):
        """Hear helpers even between chat replies, before the next approval request can arrive."""
        thread, run = params.get("threadId"), self.active
        if thread in (None, self.thread_id):
            self.client.events.put_nowait((method, params))
            return
        helper = self.helpers.get(thread)
        if method == "turn/started":
            owner = helper[0] if helper else run or self.last_run
            if helper and not helper[1] and owner["cancelled"] and run:
                owner = run
            self.helpers[thread] = owner, params["turn"]["id"]
            if owner["cancelled"]:
                self.client.serve(self.stop_turn(thread, params["turn"]["id"]))
        elif method == "turn/completed" and helper and helper[1] == params["turn"]["id"]:
            self.helpers[thread] = helper[0], None
            for task, asker in self.helper_cards.items():
                if asker == thread:
                    task.cancel()
        elif helper and helper[0] is run and helper[1] and helper[1] == params.get("turnId"):
            if method == "item/completed":
                self.file_change(run, params["item"])
            elif self.config.get("awaits_agents"):
                self.collect_refusal(run, method, params)
            return
        else:
            return
        if run and run.get("waiting"):
            self.client.events.put_nowait((method, params))

    def collect_refusal(self, run, method, params):
        if (action := refused(method, params)) and self.config.get("native_tools"):
            kind, text, files, cwd = action
            run["turned_down"][text] = {"title": text[:500], "kind": kind, "locations": files or cwd and [cwd],
                                       "raw_input": {"command": text, **({"cwd": cwd} if cwd else {})}}

    def file_change(self, run, item):
        if item.get("type") == "fileChange" and item["status"] == "completed":
            self.wrote(run, [change["kind"].get("move_path") or change["path"] for change in item["changes"]
                             if change["kind"]["type"] != "delete"])

    def turn_of(self, params):
        run = self.active
        return run if run and not run["cancelled"] and params.get("threadId") == self.thread_id \
            and params.get("turnId") == self.turn_id else None

    async def approval(self, method, params):
        """The reply to one of Codex's requests, after a card if it can have one."""
        meta = params.get("_meta") or {}
        thread = params.get("threadId")
        helper = self.helpers.get(thread)
        run, turn_id = helper or (self.active, self.turn_id)
        if not self.config.get("native_tools") or not run or run["cancelled"]:
            return DECLINED[method]
        if not helper and thread != self.thread_id:
            return DECLINED[method]
        if not matches_turn(method, params, turn_id):
            return DECLINED[method]
        accepted = granted(method, params)
        if accepted is None:
            if "elicitation" in method:
                try:
                    await self.client.request("turn/steer", {"threadId": thread, "expectedTurnId": turn_id, "input": [
                        {"type": "text", "text": form_declined(params.get("serverName"), params.get("message"))}]})
                except RunnerFailure:  # the turn is ending: the tool's own result says that the form was declined
                    pass
            return DECLINED[method]
        kind, title, location, raw_input = "other", params.get("reason"), params.get("cwd"), params
        if method == "item/commandExecution/requestApproval":
            kind, title = "execute", params.get("command") or title
        elif method == "item/fileChange/requestApproval":
            kind, location = "edit", params.get("grantRoot")
        elif method == "mcpServer/elicitation/request":
            title = ": ".join(filter(None, (params.get("serverName"), params.get("message"), params.get("url"))))
            raw_input = {**{key: params[key] for key in ("serverName", "message", "url") if key in params},
                         **{key: meta[key] for key in ("tool_name", "tool_params") if key in meta}}
        card = {
            "title": title[:500] if isinstance(title, str) else "", "kind": kind,
            "locations": [location] if isinstance(location, str) else None, "raw_input": raw_input,
            "options": PERMISSION_OPTIONS,
            "beside": bool(helper and not self.config.get("awaits_agents")),
            "for_user": method == "mcpServer/elicitation/request" and meta.get("codex_approval_kind") != "mcp_tool_call"}
        if helper:
            self.helper_cards[asyncio.current_task()] = thread
        try:
            option_id, _ = await self.permission_answer(run, card)
        finally:
            self.helper_cards.pop(asyncio.current_task(), None)
        current = self.helpers.get(thread) is helper if helper else self.active is run and self.turn_id == turn_id
        return accepted if option_id == "allow_once" and current and not run["cancelled"] else DECLINED[method]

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
        if method in DECLINED:
            return await self.approval(method, params)
        if method == "item/tool/requestUserInput":
            run, turn_id = self.turn_of(params), self.turn_id
            if 'ask_user' not in self.allowed_names or not run:
                raise RunnerFailure("invalid_tool_scope")
            from character_agent.services.interactions import native_questions
            try:
                questions = native_questions(params.get('questions'))
                await self.tool('ask_user', {'questions': questions}, params.get('itemId'), item_id=params.get('itemId'),
                                kind='question')
            except (ValueError, KeyError, TypeError):
                pass
            # The answer comes as the user's next words; Codex must not go on with an empty answer it makes up.
            if params.get('isBlocking', True) and self.active is run and self.turn_id == turn_id and not run['cancelled']:
                await self.interrupt(run['id'])
            raise RunnerFailure("user_answer_unavailable")
        raise RunnerFailure("unsupported_codex_request")

    async def run(self, message):
        run = self.last_run = self.active
        self.client.on_notification = self.notification
        final_text, usage, context_tokens = "", {}, None
        previous_usage = self.token_usage
        items, streamed_items, turned_down = {}, set(), {}
        run["turned_down"] = turned_down
        unread, steering = {}, {}  # steer id -> submitted message, and its task while the request is pending
        prompt, replayed = message["prompt"], []
        try:
            injected = [{'type': 'message', 'role': item['role'], 'content': [
                            {'type': 'input_text' if item['role'] == 'user' else 'output_text', 'text': item['content']}]}
                        for turn in message.get('history') or [] for item in turn]
            if injected:
                await self.client.request('thread/inject_items', {'threadId': self.thread_id, 'items': injected})
            if run["cancelled"]:
                self.emit({"type": "result", "run_id": run["id"], "success": False, "subtype": "cancelled"})
                return
            run.update(folders=message["folders"], unread=unread, steering=steering)
            await self.start_turn(run, prompt, message.get("images", ()))
            while True:
                method, params = await self.client.next_event()
                thread, turn_id = params.get("threadId"), params.get("turnId")
                if thread not in (None, self.thread_id) or turn_id not in (None, self.turn_id):
                    continue
                item = params.get("item", {})
                if method == "item/completed":
                    self.file_change(run, item)
                if method == "error" and params["willRetry"]:
                    code = classify_failure(codex_info=params["error"].get("codexErrorInfo"))["code"]
                    if code == "network":
                        self.network(run, False)
                    elif code == "rate_limited":  # Codex waits before it asks again
                        self.emit({"type": "limited", "run_id": run["id"]})
                    continue
                if method.startswith("item/"):
                    self.network(run, True)
                self.collect_refusal(run, method, params)
                if method == "turn/plan/updated":
                    if not run["cancelled"]:
                        self.emit({"type": "plan", "run_id": run["id"], "title": params.get("explanation"),
                            "steps": [{"text": step["step"], "status": "in_progress" if step["status"] == "inProgress" else step["status"]}
                                      for step in params["plan"]], "source": "codex"})
                elif method in ("item/started", "item/completed") or method.startswith("item/") and method.endswith(("/delta", "Delta")):
                    if run["cancelled"]:
                        continue
                    item_id = item.get("id") or params.get("itemId")
                    native_kind = item.get("type") or method.split("/")[1]
                    if native_kind == "reasoning":
                        continue
                    fields = {**items.get(item_id, {}), "item_id": item_id}
                    if "kind" not in fields:
                        fields["kind"] = {"agentMessage": "assistant_text",
                            "commandExecution": "tool_call", "mcpToolCall": "tool_call", "dynamicToolCall": "tool_call",
                            "imageGeneration": "tool_call", "fileChange": "tool_call", "webSearch": "tool_call",
                            "imageView": "tool_call", "collabAgentToolCall": "tool_call", "subAgentActivity": "tool_call",
                            "toolResult": "tool_result", "plan": "plan", "requestUserInput": "question"}.get(native_kind, "other")
                    phase = item.get("phase") or params.get("phase")
                    if phase:
                        fields["phase"] = {"final_answer": "final", "partial_answer": "partial"}.get(phase, phase)
                    parent = item.get("parentItemId") or params.get("parentItemId")
                    if parent:
                        fields["parent_item_id"] = parent
                    if fields["kind"] == "tool_call":
                        fields["name"] = item.get("tool") or item.get("name") or fields.get("name") or native_kind
                        about = item.get("command") or item.get("query") or item.get("path") or item.get("agentPath") or \
                            (item["changes"][0]["path"] if item.get("changes") else item.get("prompt"))
                        if about:
                            fields["summary"] = about[:200]
                        if method == "item/completed":
                            fields["ok"] = not item.get("failure") if native_kind == "imageGeneration" else \
                                item.get("status") in (None, "completed") and not item.get("error")
                    elif fields["kind"] == "tool_result":
                        fields["ok"] = not item.get("error")
                    elif fields["kind"] in ("plan", "question") and item.get("text"):
                        fields["summary"] = item["text"][:200]
                    items[item_id] = fields
                    if method in ("item/started", "item/completed"):
                        if method == "item/completed":
                            if native_kind == "userMessage":
                                read = "".join(part.get("text", "") for part in item["content"])
                                if read == prompt:
                                    heard, replayed, prompt = replayed, [], None
                                else:
                                    heard = list(unread)[:read_count(read, (sent["text"] for sent in unread.values()))]
                                for key in heard:
                                    sent = unread.pop(key)
                                    if pending := steering.pop(key, None):  # the notification came before the RPC reply
                                        pending.cancel()
                                        self.steer_result(sent)
                            # copy: Codex keeps its pictures in a folder of its own.
                            if native_kind == "imageGeneration" and item.get("savedPath") and not item.get("failure"):
                                self.emit({"type": "files", "run_id": run["id"], "files": [item["savedPath"]], "copy": True})
                            text = item.get("text", "") if fields["kind"] == "assistant_text" else ""
                            if text and item_id not in streamed_items:
                                self.emit({"type": "text_delta", "run_id": run["id"], **fields, "status": "delta", "text": text})
                            if fields["kind"] == "assistant_text" and fields.get("phase") != "commentary":
                                final_text = item.get("text", "")
                        self.emit({"type": "item", "run_id": run["id"], **fields,
                                   "status": "started" if method == "item/started" else "completed"})
                    else:
                        frame = {"type": "text_delta" if fields["kind"] == "assistant_text" else "item",
                                 "run_id": run["id"], **fields, "status": "delta"}
                        if fields["kind"] in ("assistant_text", "plan", "question"):
                            frame["text"] = params.get("delta", "")
                            streamed_items.add(item_id)
                        self.emit(frame)
                elif method == "thread/tokenUsage/updated":
                    usage_info = params.get("tokenUsage") or {}
                    self.token_usage = usage_info.get("total", {})
                    tokens = {name: value - previous_usage.get(name, 0) for name, value in self.token_usage.items()}
                    context_tokens = usage_info.get("last", {}).get("inputTokens", context_tokens)
                    usage = turn_usage(tokens)
                elif method == "turn/completed" and params.get("turn", {}).get("id") == self.turn_id:
                    turn = params["turn"]
                    error = turn.get("error") or {}
                    completed = turn.get("status") == "completed" and not error
                    if completed and self.config.get("awaits_agents") and not run["cancelled"]:
                        self.turn_id = None
                        run["waiting"] = []
                        while True:
                            agents = [thread for thread, (owner, turn_id) in self.helpers.items() if turn_id and owner is run]
                            if agents != run["waiting"]:
                                run["waiting"] = agents
                                self.emit({"type": "waiting_for_agents", "run_id": run["id"], "waiting_for_agents": agents})
                            if not agents:
                                break
                            await self.client.next_event()
                    if run.get("asked_now") and (completed or turn.get("status") == "interrupted") and not run["cancelled"]:
                        self.turn_id = run["asked_now"] = None
                        for pending in steering.values():
                            pending.cancel()  # only the replacement prompt can deliver these now
                        replayed = list(unread)
                        prompt = "\n\n".join([ASKED_NOW, *(sent["text"] for sent in unread.values())])
                        await self.start_turn(run, prompt)
                        continue
                    success = completed and not run["cancelled"]
                    if success and turned_down:
                        self.turn_id = None
                        if words := await self.allowed_after_all(run, turned_down):
                            prompt = words
                            await self.start_turn(run, prompt)
                            continue
                        success = not run["cancelled"]
                    if success and self.prefix:
                        self.keeps = not self.kept
                        if self.kept:
                            codex_prefix.note(self.prefix, self.kept)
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
            self.emit({"type": "error", "run_id": run["id"], "code": "cancelled"})
        except Exception as error:
            code = str(error) if isinstance(error, RunnerFailure) else type(error).__name__
            LOG.info("run failed: %s", code, extra=slip(error))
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
            for pending in steering.values():
                pending.cancel()
            self.turn_id = None
            if self.active is run:
                self.active = None

    def answer_form(self):
        return {"outputSchema": self.config["output_schema"]} if self.config.get("output_schema") else {}

    async def start_turn(self, run, text, images=()):
        native = {}
        if self.config.get("native_tools"):
            asked = self.config["approval_mode"]
            native = {"runtimeWorkspaceRoots": [self.config["workspace_dir"], *run["folders"]]}
            if asked != self.approval_mode:
                native.update(turn_policy(asked, self.effective.get("sandbox_workspace_write") or {}))
                self.approval_mode = asked
        pictures = [{"type": "image", "url": f"data:{image['mimeType']};base64,{image['data']}"} for image in images]
        self.turn_id = await self.client.begin_turn({"threadId": self.thread_id, "input": [*pictures, {"type": "text", "text": text}], **native,
            **({"environments": []} if self.kept else {}), **self.answer_form()})
        if run["cancelled"]:
            # The cancel came while the turn started, when interrupt() had no turn id to send.
            try:
                await self.client.interrupt(self.thread_id, self.turn_id, timeout=2)
            except RunnerFailure:
                raise asyncio.CancelledError from None
        if native and self.config["approval_mode"] != asked:
            await self.apply_approval_mode()

    async def apply_approval_mode(self):
        """A turn cannot change what its sandbox lets through, only who answers what it asks: one that did all unasked is stopped, and
        goes on in a turn that asks. A sub-agent that did is stopped as well."""
        run, mode, turn_id = self.active, self.config["approval_mode"], self.turn_id
        if not self.config.get("native_tools"):
            return
        self.emit({"type": "approval_mode", "mode": mode})
        stops = self.approval_mode == "all" and mode != "all"
        if stops and run and (turn_id or run.get("waiting")):
            run["asked_now"] = True
        for thread, (_, helper_turn) in list(self.helpers.items()):
            try:
                try:
                    await self.client.request("thread/settings/update", {
                        "threadId": thread, **turn_policy(mode, self.effective.get("sandbox_workspace_write") or {})})
                finally:
                    if helper_turn and stops:
                        await self.client.interrupt(thread, helper_turn)
            except RunnerFailure:  # its turn just ended, or its thread is gone
                pass
        if not run or run["cancelled"] or not turn_id:
            return  # the next turn starts in it
        try:
            if stops:
                await self.client.interrupt(self.thread_id, turn_id)
            else:
                await self.client.request("turn/settings/update", {
                    "threadId": self.thread_id, "turnId": turn_id, "approvalsReviewer": POLICIES[mode]["approvalsReviewer"]})
        except RunnerFailure:  # the turn just ended, or an older Codex: the next one starts in it
            pass

    async def steer(self, message):
        run = self.active
        if not run or run["id"] != message.get("run_id") or run["cancelled"]:
            return self.steer_result(message, "no_active_run")
        if not self.turn_id:
            return self.steer_result(message, "not_steerable_now")
        key, code = message["steer_id"], None
        run["unread"][key] = message
        run["steering"][key] = asyncio.current_task()
        try:
            await self.client.request("turn/steer", {"threadId": self.thread_id,
                "input": [{"type": "text", "text": message["text"]}], "expectedTurnId": self.turn_id}, timeout=None)
        except RpcError as error:
            info = (error.error.get("data") or {}).get("codexErrorInfo") or {}
            text = error.detail
            code = "not_steerable_now" if "activeTurnNotSteerable" in info or text.startswith("cannot steer") else \
                "no_active_run" if text.startswith(("no active turn", "expected active turn id")) else "steer_failed"
        except RunnerFailure:
            code = "steer_failed"
        del run["steering"][key]
        if code:
            del run["unread"][key]
        self.steer_result(message, code)

    async def stop_turn(self, thread, turn_id):
        """An interrupt leaves the thread's background commands running."""
        try:
            if turn_id:
                await self.client.interrupt(thread, turn_id, timeout=2)
        finally:
            try:
                await self.client.request("thread/backgroundTerminals/clean", {"threadId": thread}, timeout=2)
            except RunnerFailure:  # an older Codex, or one that has exited
                pass

    async def interrupt(self, run_id):
        turns = {}
        if run_id is None:
            if self.active:
                return
            self.withdraw_permissions()
        elif self.cancel_active(run_id):
            turns[self.thread_id] = self.turn_id
        for thread, (owner, turn_id) in self.helpers.items():
            if turn_id and (not self.config.get("awaits_agents") or run_id is None or owner["id"] == run_id):
                owner["cancelled"] = True
                turns[thread] = turn_id
        task = self.run_task
        stops = (self.stop_turn(thread, turn) for thread, turn in turns.items())
        for error in await asyncio.gather(*stops, return_exceptions=True):
            if error is None or isinstance(error, RpcError):
                continue  # Codex refuses an interrupt when the turn just ended.
            if str(error) != self.client.TIMEOUT:
                raise error
            if self.active and self.active["id"] == run_id:
                task.cancel()
            elif not self.active:
                self.queue.put_nowait(None)
            return
