"""The AI Engine she runs on: which one is chosen, whether it can start, its sign-in, its models and its sessions."""
import os
from pathlib import Path
import shutil
import sys
import threading
import time

from character_agent.harness import acp_agents, deepseek
from character_agent.harness.discovery import DiscoveryService
from character_agent.harness.registry import HARNESSES, acp_agent, native_web, pi_catalog
from character_agent.services.capabilities import describe as describe_capabilities
from character_agent.services.kernel_login import KernelLogin
from character_agent.services.providers import PROFILES, catalog, connection
from character_agent.services.settings import ROUTES, RuntimeSettings
from infra import paths, plugins
from infra.platform import shell_quote
from infra.secrets import ModelError
from infra.urls import api_url_problem, is_loopback

# The trace format refuses an empty model.
DEFAULT_MODEL = "default"
NO_CHARACTER_CONTEXT = "character_context_unavailable"
PRICES_RETRY_SECONDS = 60  # before a failed read of Pi's catalog prices is tried again


def finished_attrs(answer, provider, channel):
    attrs = {"model": answer.model or DEFAULT_MODEL, "provider": provider, "account_label": channel,
             "input_tokens": answer.usage.get("input_tokens") or 0, "output_tokens": answer.usage.get("output_tokens") or 0,
             "stop_reason": answer.error or "end_turn"}
    attrs.update({key: answer.usage[name] for key, name in (("cached_tokens", "cache_read_input_tokens"),
                  ("reasoning_tokens", "reasoning_output_tokens")) if isinstance(answer.usage.get(name), int)})
    if isinstance(answer.context_tokens, int):
        attrs["context_tokens"] = answer.context_tokens
    if answer.prompt_truncated:
        attrs["prompt_truncated"] = {key: answer.prompt_truncated[key] for key in ("served_window", "context_tokens")}
    return attrs if answer.cost_usd is None else {**attrs, "cost_usd": answer.cost_usd}


def account(config):
    return (HARNESSES[config["backend"]].provider or config["provider"] or "unknown",
            config["backend"] + "_" + config["auth_source"])


class KernelNotReady(ValueError):
    def __init__(self, code, runtime):
        super().__init__(code)
        self.code, self.runtime = code, runtime


class NoPiConnection(ValueError):
    """The saved model connection gives pi none; the code says why."""


class Engine:
    def __init__(self, server, state_dir, settings, web_search, lock, *, harness_sites, session_factory, permission,
                 busy):
        """lock: the controller's own, so no lock order is added. permission: answers a harness's approval request."""
        self.server, self.state_dir, self.settings, self.web_search = server, state_dir, settings, web_search
        self._lock, self._harness_permission, self.busy = lock, permission, busy
        self.harness_sites = harness_sites or {}
        self.python = sys.executable
        self.session_factory_override = session_factory
        self._auto_chosen = False
        self.discovery = (DiscoveryService(path=self.state_dir / "runtime-discovery.json", on_change=self._runtime_changed)
                          if plugins.on("harness_bridge") else None)
        self._last_public = None
        self._pi_facts = None  # what the last Pi session with Pi's own tools reported (_pi_ready)
        # Pi provider -> (monotonic time read, {model id: whether Pi's offline catalog prices it}, None when the read failed).
        self._pi_prices = {}
        self._pi_pricing = set()  # Pi providers whose catalog a background thread is reading
        self._acp_probes = {}  # ACP registry id -> initialize probe of its local command
        self._kernel_models = {}  # kernel_models' key -> (monotonic time, its value)
        self._acp_logins = {}  # ACP registry id -> whether its last session start got past the agent's authentication
        self.logins = KernelLogin(self.state_dir, on_acp_login=self._acp_signed_in, on_change=self._runtime_changed)

    def _credential(self, config):
        provider = HARNESSES[config["backend"]].provider or config["provider"]
        if not provider:
            return self._pi_route(config)[1]
        if provider == "anthropic":
            return self.settings.credential(self.server.models)
        backend = self.server.models.snapshot()["backends"].get(provider, {})
        if backend.get("base_url") and api_url_problem(backend["base_url"]):
            raise ValueError("invalid_api_url")
        if not backend.get("api_key"):
            raise ValueError("missing_provider_api_key")
        return backend["api_key"]

    def installed_runtimes(self, *, wait=True):
        if self.discovery is None:
            return []
        return [{**row, "login_command": shell_quote(row["path"]) + HARNESSES[row["backend"]].login_suffix}
                for row in self.discovery.scan(wait=wait)["runtimes"]]

    def _selected_runtime(self, config, *, wait=True):
        """The Codex or Claude Code install config runs: its picked executable, else the best found; None without one."""
        if self.discovery is None:
            return None
        if config["executable"]:
            return self.discovery.inspect_runtime(config["executable"], config["backend"], wait=wait)
        return min((row for row in self.installed_runtimes(wait=wait) if row["backend"] == config["backend"]),
                   key=lambda row: (not row["entry_supported"], not row["authenticated"]), default=None)

    def program(self, backend):
        config = self.settings.snapshot()
        found = self._selected_runtime({"backend": backend,
                                        "executable": config["executable"] if config["backend"] == backend else None})
        return found["path"] if found else None

    def _auto_select(self, refresh=False, *, wait=True):
        """refresh False on a turn: discovery probes take seconds."""
        if self.settings.saved or self.settings.error or self.session_factory_override is not None:
            return False
        if self._auto_chosen and not refresh:
            return True
        choice = {}
        pi = plugins.on("light_ai") and self._pi_available()
        if pi:
            try:
                self._pi_route(RuntimeSettings.validate({}))
            except ValueError as failure:
                pi = not isinstance(failure, NoPiConnection)
        if not pi:
            rows = self.installed_runtimes(wait=wait)
            if not rows and not wait: return False
            if any(r["backend"] == "codex" and r["entry_supported"] and r["authenticated"] for r in rows):
                choice = {"backend": "codex", "runtime_source": "local", "auth_source": "existing_login"}
        self.settings.apply_default(choice)
        self._auto_chosen = True
        return True

    def _pi_available(self):
        from character_agent.harness.pi_config import resolve_pi_runtime
        node, runtime = resolve_pi_runtime(self.harness_sites.get("harness.pi"))
        return Path(node).is_file() and (Path(runtime) / "node_modules/@earendil-works/pi-coding-agent/package.json").is_file()

    def available_backends(self, *, wait=True):
        rows = self.installed_runtimes(wait=wait)
        pi = plugins.on("light_ai") and self._pi_available()
        acp = self.discovery is not None and (bool(acp_agents.find_local()) or any(
            shutil.which(runner, path=acp_agents.search_path()) for runner in ("npx", "uvx")))
        found = {row["backend"] for row in rows if row["entry_supported"]}
        # An executable the user picked outside PATH and the known install folders is one discovery never scans.
        config = self.settings.snapshot()
        backend = config["backend"]
        if config["executable"] and HARNESSES[backend].discovery_name and backend not in found and \
                self._selected_runtime(config, wait=wait):
            found.add(backend)
        if pi: found.add("pi")
        if acp: found.add("acp")
        return [self._backend_row(key, found) for key in HARNESSES]

    def _backend_row(self, key, found):
        enabled = plugins.on("light_ai" if key == "pi" else "harness_bridge")
        available = enabled and (key in found or self.session_factory_override is not None)
        reason = None if available else "runtime_missing" if enabled else "plugin_off"
        return {"id": key, "title": HARNESSES[key].title, "available": available, "reason": reason}

    def public(self, discover=False, *, wait=True):
        if discover and self.discovery is not None:
            self.discovery.scan(refresh=True)
            wait = True
        pending = (not wait and self.discovery is not None and
                   self.discovery.scan(wait=False)['scanned_at'] is None)
        auto_selected = self._auto_select(refresh=discover, wait=wait)
        config = self.settings.snapshot()
        available = self.available_backends(wait=wait)
        error, selected = self._readiness(config, available, pending, wait, self.settings.error)
        routes = {}
        for purpose in ROUTES:
            entry = config["routes"].get(purpose)
            if entry is None:
                routes[purpose] = {"backend": config["backend"],
                                   "acp_agent": config["acp_agent"] if config["backend"] == "acp" else None,
                                   "model": None, "effort": None, "follows_main": True, "ready": error is None, "error": error}
            else:
                failure = self._readiness(RuntimeSettings.route(config, purpose), available, pending, wait)[0]
                routes[purpose] = {**entry, "follows_main": False, "ready": failure is None, "error": failure}
        value = {**config, "routes": routes, "ready": error is None, "error": error, "auto_selected": auto_selected,
                "available_backends": available,
                "installed_runtimes": self.installed_runtimes() if discover else [],
                "installed_runtimes_pending": pending,
                "selected_runtime": selected, "busy": self.busy(),
                "capability_flags": {"product_checkpoint": True,
                    "cost_limit_supported": HARNESSES[config["backend"]].cost_limit_supported,
                    "catalog_priced": config["backend"] == "pi" and error is None and not self.session_factory_override
                        and self._catalog_priced(config, wait),
                    "native_images": False, "custom_tools": True},
                "pi_session": self._pi_facts, "product_login": self.logins.public()}
        self._last_public = value
        value["capabilities"] = describe_capabilities(config, selected, computer_use_ready='act' in self._desktop_task_modes(config),
            kernel_web=native_web(RuntimeSettings.route(config, "chat")), search_ready=self.web_search.backend() is not None)
        value['provider_profiles'] = catalog()
        return value

    def runtime_snapshot(self, wait=False):
        """wait True waits for the discovery cache but forces no rescan, which takes seconds."""
        value = self.public(wait=wait)
        value["installed_runtimes"] = self.installed_runtimes(wait=wait)
        return value

    def _runtime_changed(self):
        if self.server.runtime_notice is not None:
            self.server.runtime_notice.poke()

    def route_error(self, config):
        """The readiness error of a run that keeps the harness's own tools off and needs no character, else None."""
        available = ([self._backend_row("pi", {"pi"} if self._pi_available() else set())] if config["backend"] == "pi"
                     else self.available_backends())
        error = self._readiness(config, available, False, True)[0]
        return None if error == NO_CHARACTER_CONTEXT else error

    def _readiness(self, config, available, pending, wait, error=None):
        """(error, selected runtime); error None is ready."""
        selected = None
        h = HARNESSES[config["backend"]]
        entry = next(row for row in available if row["id"] == config["backend"])
        if not entry["available"]:
            error = 'runtime_discovery_pending' if pending and entry['reason'] != 'plugin_off' else entry["reason"]
        elif not self.session_factory_override:
            if h.discovery_name:
                selected = self._selected_runtime(config, wait=wait)
                if selected is None:
                    error = "runtime_probe_pending" if not wait and config["executable"] and \
                        os.access(config["executable"], os.X_OK) else "local_runtime_missing"
                elif not selected["entry_supported"]:
                    error = "runtime_protocol_unavailable"
                elif config["auth_source"] == "existing_login" and not selected["authenticated"]:
                    error = "native_login_required"
                elif config["auth_source"] == "product_login":
                    signed_in = self.logins.signed_in(config["backend"], selected["path"], wait)
                    error = "product_login_checking" if signed_in is None else None if signed_in else "product_login_required"
            elif config["backend"] == "acp":
                error = self._acp_error(config, wait)
            elif h.provider is None:
                if config["runtime_source"] == "local" and (not config["executable"] or
                        not os.access(config["executable"], os.X_OK)):
                    error = "local_node_missing"
                elif config["provider"] and not config["model"]:
                    error = "pi_provider_model_required"
            if h.provider is None and error is None:
                try:
                    self._pi_connection(config)
                except ValueError as failure:
                    error = str(failure)
            # pi's existing_login is the credential Agentic Complex holds, not a native login. DeepSeek Harness's key: _acp_error.
            if (config["auth_source"] == "api_key" and config["backend"] != "acp" or
                    h.provider is None and config["auth_source"] == "existing_login") and error is None:
                try:
                    self._credential(config)
                except ValueError as failure:
                    error = str(failure)
        if error is None and (self.server.no_character or plugins.on("light_ai") and self.server.mouth is None):
            error = NO_CHARACTER_CONTEXT
        return error, selected

    def _acp_error(self, config, wait):
        agent = acp_agent(config)
        if agent is None:
            return "acp_agent_missing"
        if agent["id"] == deepseek.AGENT_ID:
            return deepseek.acp_error(self, config, agent, wait)
        probe = self._acp_probes.get(agent["id"])
        if probe is not None and not probe["ok"]:
            return "acp_auth_required"
        if self._acp_logins.get(agent["id"]) is False and (probe is None or probe["auth_methods"]):
            return "acp_auth_required"
        return None

    def deepseek_key(self):
        return self.server.models.snapshot()["backends"]["deepseek"].get("api_key")

    def _acp_signed_in(self, agent_id, signed_in):
        self._acp_logins[agent_id] = signed_in
        self._acp_probes.pop(agent_id, None)

    def login(self, action, body):
        """POST /character/login/<action> for the saved kernel, in the app's own profile (product_login) or the ACP agent's."""
        if action == "cancel":
            return self.logins.cancel()
        config = self.settings.snapshot()
        if config["backend"] == "acp":
            agent = acp_agent(config)
            if agent is None:
                raise ValueError("acp_agent_missing")
            if agent["id"] == deepseek.AGENT_ID:
                return deepseek.login_action(action, config, agent, self.logins)
            if action == "logout":
                return self.logins.logout("acp", agent=agent)
            methods = acp_agents.probe(agent["command"], agent.get("env"))["auth_methods"]
            # Without a pick, the first method that needs no API key or gateway, input the page does not collect.
            method = next((m for m in methods if m.get("id") == body["method_id"]) if "method_id" in body else
                          (m for m in methods if not {"api-key", "gateway"} & set(m.get("_meta") or {})), None)
            if method is None:
                raise ValueError("unknown_auth_method")
            return self.logins.start("acp", agent=agent, method=method)
        if config["auth_source"] != "product_login":
            raise ValueError("product_login_not_selected")
        selected = self._selected_runtime(config)
        if selected is None:
            raise ValueError("local_runtime_missing")
        if action == "logout":
            return self.logins.logout(config["backend"], selected["path"])
        return self.logins.start(config["backend"], selected["path"])

    def local_kernels(self):
        """Codex, Claude Code and DeepSeek Harness for the first-run guide, probed once even with harness_bridge off."""
        discovery = self.discovery or DiscoveryService(path=self.state_dir / "runtime-discovery.json")
        rows = {backend: {"backend": backend, "acp_agent": None, "name": HARNESSES[backend].title, "version": None,
                          "state": "missing"} for backend in ("codex", "claude")}
        order = ("missing", "unsupported", "signed_out", "ready")
        for row in discovery.scan(refresh=True)["runtimes"]:
            kept = rows.get(row["backend"])
            state = "unsupported" if not row["entry_supported"] else "ready" if row["authenticated"] else "signed_out"
            if kept is not None and order.index(state) > order.index(kept["state"]):
                kept.update(version=row["version"], state=state)
        dsh = deepseek.local_kernel_row(acp_agents.find_local())
        return {"kernels": [*rows.values(), dsh]}

    def acp_agents(self, refresh=False):
        """Local ACP agents (initialize-probed on refresh) and the registry's npx/uvx ones, which are never run here."""
        from concurrent.futures import ThreadPoolExecutor
        local, launchable = acp_agents.find_local(), acp_agents.launchable()
        if refresh and local:
            def probe(agent):
                profile = acp_agents.profile_env() if agent["id"] == "claude-acp" else {}
                env = {"PATH": acp_agents.search_path(), **profile}
                return acp_agents.probe(agent["command"], env, timeout=10)
            with ThreadPoolExecutor(max_workers=len(local)) as pool:
                probes = dict(zip((a["id"] for a in local), pool.map(probe, local)))
            with self._lock:
                self._acp_probes = probes
        versions = {agent["id"]: agent["version"] for agent in acp_agents.registry()["agents"]}
        rows = []
        for agent in local + launchable:
            probe = self._acp_probes.get(agent["id"]) if agent["source"] == "local" else None
            info = probe["agent_info"] if probe and isinstance(probe["agent_info"], dict) else {}
            rows.append({"id": agent["id"], "name": agent["name"],
                         "version": info.get("version") if agent["source"] == "local" else versions[agent["id"]],
                         "source": agent["source"], "command": agent["command"],
                         "probe": {key: probe[key] for key in ("ok", "agent_info", "auth_methods", "error")}
                         if probe else None,
                         "native_backend": acp_agents.NATIVE_BACKENDS.get(agent["id"])})
        path = acp_agents.search_path()
        return {"agents": rows, "npx": bool(shutil.which("npx", path=path)), "uvx": bool(shutil.which("uvx", path=path))}

    def kernel_models(self, kernel, acp_agent=None, refresh=False):
        """The models and efforts `kernel` lists with the saved settings; ValueError as model_list.ERRORS."""
        from character_agent.harness import model_list
        config = model_list.kernel_config(self.settings.snapshot(), kernel, acp_agent)
        key = (kernel, acp_agent, config["auth_source"], config["executable"])
        if kernel == "pi":
            saved = self.server.models.snapshot()
            backend = saved["backends"][saved["provider"]]
            key += (saved["provider"], backend.get("base_url"), backend.get("pi_provider"))
        with self._lock:
            cached = self._kernel_models.get(key)
        if cached and not refresh and time.monotonic() - cached[0] < model_list.CACHE_SECONDS:
            return cached[1]
        value = {"kernel": kernel, "models": model_list.listing(self, config), "listed_at": time.time()}
        with self._lock:
            self._kernel_models[key] = (time.monotonic(), value)
        return value

    def capability(self):
        status = self._last_public
        if status is None:
            return {"state": "unknown", "reason": "runtime_not_scanned"}
        return {"state": "configured" if status["ready"] else "unavailable", "reason": status["error"]}

    def _desktop_task_modes(self, config):
        bridge = self.server.computer_control
        return self._can_run_desktop_task(RuntimeSettings.route(config, 'computer'), bridge) if bridge else ()

    def _can_run_desktop_task(self, config, bridge):
        from tool_gateway.computer_toolset import available
        if config['backend'] == 'acp' and self._acp_error(config, False):
            return ()
        probe = self._acp_probes.get(config['acp_agent']) if config['backend'] == 'acp' else None
        return available(config, bridge, probe and probe['capabilities'])

    def _model(self, config):
        h = HARNESSES[config["backend"]]
        model = config["model"] or h.default_model
        if not model and h.provider is None and not config["provider"]:
            try:
                model = self._pi_route(config)[2]
            except ValueError:
                pass
        return model

    def _pi_route(self, config):
        """(pi connection, key, model) of the provider saved in 「pi 账号与凭据」, for pi without a runtime provider."""
        try:
            provider, backend, key = self.server.models.connection()
        except ModelError as error:
            if str(error) == "secret_store_unavailable":
                raise ValueError(str(error)) from error
            # A missing key is no connection; the other codes say why the saved one is no use.
            raise NoPiConnection("pi_connection_missing" if str(error) == "missing_api_key" else str(error)) from None
        auth = config["auth_source"]
        if auth == "local_no_auth" and provider != "compatible":
            raise ValueError("local_no_auth_requires_compatible")
        if provider == "compatible":
            value = self._pi_connection({**config, "provider": "compatible",
                                         "auth_source": "api_key" if auth == "existing_login" else auth})
        elif provider in ("anthropic", "openai", "deepseek", "xai"):
            base_url = backend["base_url"].rstrip("/")
            if base_url and api_url_problem(base_url):
                raise ValueError("invalid_api_url")
            value = {"provider": provider, "auth_source": "api_key", "base_url": base_url}
        elif provider == "chatgpt":
            value = {"provider": "chatgpt", "auth_source": "api_key", "base_url": backend["base_url"].rstrip("/"),
                     "api": "openai-responses", "max_output_tokens": backend["max_output_tokens"]}
        elif provider == "pi_catalog" and backend["pi_provider"]:
            value = {"provider": backend["pi_provider"], "auth_source": "api_key", "base_url": ""}
        else:
            raise NoPiConnection("pi_connection_missing")
        if value["auth_source"] != "none" and not key:
            raise NoPiConnection("pi_connection_missing")
        return value, key, backend.get("model", "")

    def _pi_connection(self, config):
        provider = config["provider"]
        if not provider:
            value, _, model = self._pi_route(config)
            if not (config["model"] or model):
                raise ValueError("select_model")
            return value
        if provider in PROFILES:
            return connection(provider, self.server.models.snapshot(), config['auth_source'])
        if provider != "compatible":
            if config["auth_source"] == "local_no_auth":
                raise ValueError("local_no_auth_requires_compatible")
            value = {"provider": provider, "auth_source": config["auth_source"]}
            if config["auth_source"] == "api_key":
                value["base_url"] = self.server.models.snapshot()["backends"].get(provider, {}).get("base_url", "").rstrip("/")
            return value
        compatible = self.server.models.snapshot()["backends"]["compatible"]
        endpoint = self.server.models.llm_url
        if endpoint is None:
            raise ValueError("llm_service_off")
        auth = "none" if config["auth_source"] == "local_no_auth" else config["auth_source"]
        if auth == "none" and not is_loopback(endpoint):
            raise ValueError("unauthenticated_provider_requires_loopback")
        if auth == "existing_login":
            raise ValueError("native_login_requires_native_provider")
        return {"provider": "compatible", "auth_source": auth, "base_url": endpoint, "api": "openai-completions",
                "supports_images": compatible["supports_images"], "max_output_tokens": compatible["max_output_tokens"]}

    def _pi_ready(self, event):
        self._pi_facts = {key: event[key] for key in ("sdk_version", "builtin_tools", "builtin_tools_unavailable", "shell",
                                                       "tool_approval", "workspace_dir")}

    def _catalog_priced(self, config, wait=True):
        """Whether Pi's offline catalog prices the model, so that Pi stops at max_budget_usd. wait False: no subprocess."""
        provider = self._pi_connection(config)["provider"]
        with self._lock:
            known = self._pi_prices.get(provider)
            unread = known is None or known[1] is None and time.monotonic() - known[0] >= PRICES_RETRY_SECONDS
            if unread and not wait and provider not in self._pi_pricing:
                self._pi_pricing.add(provider)
                threading.Thread(target=self._read_prices, args=(provider, True), name="pi-catalog-prices",
                                 daemon=True).start()
        if unread and wait:
            known = self._read_prices(provider)
        return bool(known and known[1] and known[1].get(self._model(config), False))

    def _read_prices(self, provider, background=False):
        """(monotonic time, {model id: priced}) of Pi's catalog for provider, None in place of the prices when it fails."""
        try:
            prices = {m["id"]: m["priced"] for m in pi_catalog(self, provider)["models"]}
        except (ValueError, OSError):
            # A runtime that cannot list its catalog runs no session either; /character/runtime still answers.
            prices = None
        value = (time.monotonic(), prices)
        with self._lock:
            self._pi_prices[provider] = value
            self._pi_pricing.discard(provider)
        if background:
            self._runtime_changed()
        return value

    def _session_factory(self, definitions, config, actor_id=None, native_tools=True, max_turns=None, private_workspace=False,
                         spoken=False, retry=True):
        """native_tools False: the harness's own tools stay off. max_turns and retry reach only Pi."""
        if not plugins.on("light_ai" if config["backend"] == "pi" else "harness_bridge"):
            raise ValueError("plugin_off")
        if self.session_factory_override:
            return self.session_factory_override(definitions)
        key = self._credential(config) if config["auth_source"] == "api_key" and config["backend"] != "acp" else ""
        runner_root = paths.runner(self.state_dir) / config["backend"]
        if actor_id: runner_root = runner_root / 'jobs' / actor_id
        workspace = runner_root / "workspace" if private_workspace else self.settings.workspace()
        if private_workspace:
            workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
        common = dict(state_dir=runner_root,
            api_key=key, model=self._model(config), workspace_dir=str(workspace), native_tools=native_tools)
        if config["backend"] == "pi":
            if max_turns is not None:
                common["max_turns"] = max_turns
            if not retry:
                common["retry"] = False
        else:
            common["web_access"] = config["web_access"]
        return HARNESSES[config["backend"]].session(self, config, common, definitions)

    def _served_window(self, config):
        """The window the compatible API's server holds config's model with; None on another connection or when unread."""
        from models.model_backends import served_window
        if config['backend'] != 'pi':
            return None
        try:
            connection = self._pi_connection(config)
        except ValueError:
            return None
        return served_window(connection['base_url'], self._model(config)) if connection['provider'] == 'compatible' else None
