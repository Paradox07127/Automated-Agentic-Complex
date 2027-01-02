import logging
import os
from pathlib import Path
import time
from types import SimpleNamespace

from character_agent.harness import acp_agents, deepseek
from character_agent.harness.discovery import DiscoveryService, _runnable
from character_agent.harness.pi_config import user_models_path
from character_agent.harness.registry import HARNESSES, acp_agent, claude_key, native_web
from character_agent.services.kernel_login import KernelLogin
from character_agent.services.providers import KEYED
from character_agent.services.settings import RuntimeSettings, engine_defaults, engine_on
from infra import paths, plugins
from infra.platform import shell_quote
from infra.secrets import ModelError, saved_key
from infra.urls import api_url_problem, on_local_network

# The trace format refuses an empty model.
DEFAULT_MODEL = "default"
NO_CHARACTER_CONTEXT = "character_context_unavailable"
# The ways to one account, (backend, auth_source), each with a sign-in of its own; Pi's is the ChatGPT connection.
WAYS = ((("codex", "existing_login"), ("codex", "product_login"), ("pi", "existing_login")),
        (("claude", "existing_login"), ("claude", "product_login")))
# DiscoveryService auth_method values of an account's own plan; the others may be billed by use.
PLANS = ("claude.ai", "chatgpt")
# auth_source of the connection _pi_route gives for the ChatGPT sign-in: its use costs the plan's quota and no money.
CHATGPT_PLAN = "chatgpt_plan"


def _claude_on_key(engine):
    return engine["backend"] == "claude" and engine["auth_source"] == "api_key"


def finished_attrs(answer, provider, channel):
    attrs = {"model": answer.model or DEFAULT_MODEL, "provider": provider, "account_label": channel,
             "input_tokens": answer.usage.get("input_tokens") or 0, "output_tokens": answer.usage.get("output_tokens") or 0,
             "stop_reason": answer.error or "end_turn"}
    attrs.update({key: answer.usage[name] for key, name in (("cached_tokens", "cache_read_input_tokens"),
                  ("cache_write_tokens", "cache_creation_input_tokens"),
                  ("reasoning_tokens", "reasoning_output_tokens")) if isinstance(answer.usage.get(name), int)})
    if isinstance(answer.context_tokens, int):
        attrs["context_tokens"] = answer.context_tokens
    if answer.prompt_truncated:
        attrs["prompt_truncated"] = {key: answer.prompt_truncated[key] for key in ("served_window", "context_tokens")}
    return attrs if answer.cost_usd is None else {**attrs, "cost_usd": answer.cost_usd}


def usage_attrs(purpose, backend, model, status, usage, cost_usd, duration_ms):
    usage = usage or {}
    count = lambda name: usage.get(name) if isinstance(usage.get(name), int) else 0
    attrs = {'purpose': purpose, 'backend': backend, 'model': model or '', 'status': status,
             'input_tokens': count('input_tokens'), 'output_tokens': count('output_tokens'),
             'cache_read_tokens': count('cache_read_input_tokens'), 'cache_write_tokens': count('cache_creation_input_tokens'),
             'duration_ms': duration_ms,
             'usage_missing': not any(isinstance(usage.get(name), int) for name in
                                      ('input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'))}
    split = usage.get('cache_creation')
    if isinstance(split, dict) and isinstance(split.get('ephemeral_1h_input_tokens'), int):
        attrs['cache_write_1h_tokens'] = split['ephemeral_1h_input_tokens']
    if cost_usd is not None:
        attrs['cost_usd'] = cost_usd
    return attrs


LOG = logging.getLogger(__name__)


class KernelNotReady(ValueError):
    def __init__(self, code, runtime):
        super().__init__(code)
        self.code, self.runtime = code, runtime


class NoPiConnection(ValueError):
    pass


class Engine:
    def __init__(self, server, state_dir, settings, web_search, lock, *, harness_sites, session_factory, permission,
                 busy, configure):
        """lock: the controller's own, so no lock order is added."""
        self.server, self.state_dir, self.settings, self.web_search = server, state_dir, settings, web_search
        self._lock, self._harness_permission, self.busy, self._configure = lock, permission, busy, configure
        self.harness_sites = harness_sites or {}
        self.session_factory_override = session_factory
        self._auto_chosen = False
        self.discovery = (DiscoveryService(path=self.state_dir / "runtime-discovery.json", on_change=self._runtime_changed,
                                           picked=self._picked)
                          if plugins.on("light_ai") else None)
        self._statuses = {}  # chat and background, as last checked
        self._broken = False
        self.mended_at = None  # epoch s: from then on a request that failed for the engine's own reason may work
        self._pi_facts = None
        self._approval_modes = {}  # engine -> (the approval_mode it was given, the one it said it runs in)
        self._served = {}  # (address, model) -> the context window its server was seen to hold, in tokens
        self._acp_probes = {}
        self._kernel_models = {}
        self._acp_logins = {}
        self.logins = KernelLogin(self.state_dir, on_acp_login=self._acp_signed_in, on_change=self._runtime_changed, on_login=self._logged_in)

    def one_connection(self):
        """A Pi provider that an older version kept with the engine moves into the model connection, the one place that names it. A
        background Pi beside a main one on another account keeps its own."""
        saved, models = self.settings.kept(), self.server.models
        behind = saved["background"]
        try:
            if saved["backend"] == "pi" and saved["provider"] and behind and behind["backend"] == "pi" and not behind["provider"]:
                now = models.snapshot()
                account = now["backends"][now["provider"]]
                if now["provider"] in ("chatgpt", "pi_catalog"):  # an engine cannot name these: moved, its work would go to her account
                    return
                keyless = now["provider"] == "compatible" and (behind["auth_source"] == "local_no_auth" or not saved_key(account))
                saved["background"] = {**behind, "provider": now["provider"], "model": behind["model"] or account["model"],
                                       "auth_source": "local_no_auth" if keyless else "api_key"}
                self.settings.save(saved)
            moved = {**saved}
            for engine in (saved, saved["background"]):
                if not engine or engine["backend"] != "pi" or not engine["provider"]:
                    continue
                name, now = engine["provider"], models.snapshot()
                if engine is saved or saved["backend"] != "pi":
                    slot = {"provider": name} if name in now["backends"] else {"provider": "pi_catalog", "pi_provider": name}
                    models.save({**slot, **({"model": engine["model"]} if engine["model"] else {})})
                    cleared = {"provider": "", "model": ""}
                elif name in (now["provider"], now["backends"]["pi_catalog"]["pi_provider"] if now["provider"] == "pi_catalog" else None):
                    cleared = {"provider": ""}
                else:
                    continue
                moved.update(cleared if engine is saved else {"background": {**engine, **cleared}})
            if moved != saved:
                self.settings.save(moved)
        except (ModelError, OSError, ValueError) as error:  # it goes on as it is, and moves at a later start
            LOG.warning("pi_provider_not_moved: %s", error)

    def _pi_access(self, config, *, refresh=True):
        """(connection, its key), both from one read. refresh False: the saved ChatGPT token as it is, without a word to the network."""
        if config["provider"]:
            with self.server.models.lock:
                return self._pi_connection(config), self._credential(config)
        connection, key, _ = self._pi_route(config)
        if refresh and connection["auth_source"] == CHATGPT_PLAN:
            try:
                key = self.server.models.auth.access_token()
            except ModelError as error:
                raise ValueError(str(error)) from None
        return connection, key

    def _credential(self, config):
        provider = HARNESSES[config["backend"]].provider or config["provider"]
        if not provider:
            return self._pi_route(config)[1]
        if provider == "anthropic":
            return self.settings.credential(self.server.models)
        backend = self.server.models.snapshot()["backends"].get(provider, {})
        if backend.get("base_url") and api_url_problem(backend["base_url"]):
            raise ValueError("invalid_api_url")
        if not (key := saved_key(backend)):
            raise ValueError("missing_provider_api_key")
        return key

    def installed_runtimes(self, *, wait=True, selected=None):
        if self.discovery is None:
            return []
        return [{**row, "login_command": shell_quote(row["path"]) + HARNESSES[row["backend"]].login_suffix}
                for row in self.discovery.scan(wait=wait, selected=selected)["runtimes"]]

    def meter(self, purpose, config, model, status, usage, cost_usd, duration_ms, counted=True):
        """Counts one call of the engine config names, and returns what its trace step says of it."""
        usage = usage or {}
        provider, channel = self.account(config)
        local = config["_pi_account"]["local"] if "_pi_account" in config else bool(self.settings.runs_here(config))
        self.server.usage.record(model, purpose, SimpleNamespace(**usage), local=local,
                                 provider=provider, channel=channel, counted=counted, cost_usd=cost_usd)
        return usage_attrs(purpose, config["backend"], model, status, usage, cost_usd, duration_ms)

    def account(self, config):
        """(company, kind of account) a run on config is counted under."""
        if account := config.get("_pi_account"):
            return account["provider"], account["channel"]
        provider, auth = HARNESSES[config["backend"]].provider or config["provider"], config["auth_source"]
        if not provider and config["backend"] == "pi":
            try:
                connection = self._pi_route(config)[0]
                provider, auth = connection["provider"], connection["auth_source"]
            except ValueError:  # taken away while it ran
                pass
        return provider or "unknown", config["backend"] + "_" + auth

    def _engines(self):
        """The saved main engine and the background one's own, if it has one."""
        config = self.settings.snapshot()
        return [config, config["background"]] if config["background"] else [config]

    def _picked(self):
        return [(engine["backend"], engine["executable"]) for engine in self._engines()
                if engine["executable"] and HARNESSES[engine["backend"]].discovery_name]

    def check_login(self, **options):
        if self.discovery is not None:
            self.discovery.check_login(**options)

    def _selected_runtime(self, config, *, wait=True):
        """The Codex or Claude Code install config runs: its picked executable, else the best found; None without one."""
        if self.discovery is None:
            return None
        picked = Path(config["executable"]) if config["executable"] else None
        selected = (config["backend"], picked) if picked else None
        rows = [row for row in self.installed_runtimes(wait=wait, selected=selected) if row["backend"] == config["backend"]]
        if picked:
            return next(({**row, "path": str(picked), "runtime_source": "local_cli"} for row in rows
                         if Path(row["path"]).resolve() == picked.resolve()), None)
        return min(rows, key=lambda row: (not row["entry_supported"], not row["authenticated"]), default=None)

    def background(self, config, *, wait=False):
        """A dispatched job uses the chosen background model or follows the main engine, with its own tools on."""
        return self.effective({**config, **(config["background"] or {})}, wait=wait)

    def config(self, *, background=False, wait=False):
        """Automatic work needs an engine whose own tools can be turned off."""
        config = self.settings.snapshot()
        if not background:
            return self.effective(config, wait=wait)
        value = self.background(config, wait=wait)
        if value["backend"] != "acp" or value["acp_agent"] is None or acp_agents.lockable(value["acp_agent"]):
            return value
        if config["background"] is None:
            own = {**value, **engine_defaults("pi"), "backend": "pi"}
            if self.route_error(own) is None:
                return own
        raise KernelNotReady("acp_agent_unlockable", value["backend"])

    def effective(self, config, *, wait=False):
        """The saved config on the engine that runs it: while its way to an account is signed out, on the first that is signed in."""
        backend = config["backend"]
        way = (backend, "existing_login" if backend == "pi" else config["auth_source"])
        ways = next((group for group in WAYS if way in group), ())
        if not ways or self.session_factory_override is not None or backend == "pi" and (
                config["provider"] or self.server.models.data["provider"] != "chatgpt"):
            return config
        if self._signed_in(config, wait) is not False:
            return config
        for backend, auth in ways:
            moved = {**config, "auth_source": auth}
            if backend != config["backend"]:
                moved = {**config, **engine_defaults(backend), "backend": backend, "auth_source": auth,
                         "model": config["models_by_backend"].get(backend, "")}
            if (backend, auth) != way and self._signed_in(moved, wait, moved=True):
                return moved
        return config

    def _signed_in(self, config, wait, *, moved=False):
        """None while it is not known yet; moved: only where it costs no more than the account's own plan."""
        if config["backend"] == "pi":
            saved = self.server.models.data
            return saved["provider"] == "chatgpt" and self._chatgpt() is not None and (
                not moved or bool(saved["backends"]["chatgpt"]["model"]))
        if config["auth_source"] not in ("existing_login", "product_login"):
            return None
        selected = self._selected_runtime(config, wait=wait)
        if selected is None or not selected["entry_supported"]:
            pending = self.discovery is not None and self.discovery.scan(wait=False)["scanned_at"] is None
            return None if pending else False
        if config["auth_source"] == "product_login":
            return self.logins.signed_in(config["backend"], selected["path"], wait)
        if "auth_error" in selected:
            return None
        return selected["authenticated"] and (not moved or selected["auth_method"] in PLANS)

    def plan_config(self, backend, wait=False):
        """The engine that runs `backend` on the account signed in to it now, whichever engine the chat is on; None without one, and without
        wait also while no probe has answered. Claude Code that the user put on an API key runs on that."""
        own = {**self.settings.snapshot(), **engine_on(self._engines(), backend, None), "model": ""}
        if _claude_on_key(own):
            return own if self.route_error(own) is None else None
        ways = ({**own, "auth_source": auth} for auth in ("existing_login", "product_login"))
        return next((config for config in ways if self._signed_in(config, wait, moved=True) is True), None)

    def no_plan(self, backend):
        """Why `plan_config` finds none."""
        own = engine_on(self._engines(), backend, None)
        found = self._selected_runtime(own)
        if found is None:
            return "runtime_unavailable"
        if not found["entry_supported"]:
            return "runtime_protocol_unavailable"
        if _claude_on_key(own):
            return "key_missing"
        if "auth_error" in found or self.logins.signed_in(backend, found["path"], True) is None:
            return "status_unavailable"
        return "plan_required" if found["authenticated"] else "auth_required"

    def claude_key(self):
        """The settings that have Claude Code run on the saved key, None on a sign-in."""
        return claude_key(self) if _claude_on_key(engine_on(self._engines(), "claude", None)) else None

    def program(self, backend):
        engine = next((engine for engine in self._engines() if engine["backend"] == backend), {"backend": backend, "executable": None})
        if self.discovery is None:  # chat is off: only look for the file, as a scan also asks every CLI about its sign-in
            paths = [Path(engine["executable"])] if engine["executable"] else [
                path for name, _, path in DiscoveryService(path=self.state_dir / "runtime-discovery.json")._local_candidates() if name == backend]
            return next((str(path.absolute()) for path in paths if _runnable(path)), None)
        found = self._selected_runtime(engine)
        return found["path"] if found else None

    def _auto_select(self, refresh=False, *, wait=True):
        """Whether the engine is not the user's own pick. refresh False on a turn: discovery probes take seconds."""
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
        # Another service the user picked stays, though its key is gone: Codex would send the words to another company.
        if not pi and self.server.models.data["provider"] == "chatgpt" and self.discovery is not None:
            scan = self.discovery.scan(wait=False)
            rows = scan["runtimes"]
            if scan["scanned_at"] is None:
                if not wait: return True
                rows = self.discovery.first_scan("codex")
            plan = next((r for r in rows if r["backend"] == "codex" and r["entry_supported"] and r["auth_method"] in PLANS), None)
            if plan:
                choice = {"backend": "codex", "runtime_source": "local", "auth_source": "existing_login", "executable": plan["path"]}
        self.settings.apply_default(choice)
        self._auto_chosen = True
        return True

    def _pi_available(self):
        from character_agent.harness.pi_config import resolve_pi_runtime
        node, runtime = resolve_pi_runtime(self.harness_sites.get("harness.pi"))
        return Path(node).is_file() and (Path(runtime) / "node_modules/@earendil-works/pi-coding-agent/package.json").is_file()

    def available_backends(self, *, wait=True, engine=None):
        keys = (engine["backend"],) if engine else HARNESSES
        found = set()
        if not engine or HARNESSES[engine["backend"]].discovery_name:
            engines = [engine] if engine else self._engines()
            cli = [e for e in engines if HARNESSES[e["backend"]].discovery_name]
            need_list = bool(cli) and not (engine and engine["executable"])
            rows = self.installed_runtimes(wait=wait and need_list)
            found = {row["backend"] for row in rows if row["entry_supported"]}
            found |= {e["backend"] for e in cli if e["executable"] and e["backend"] not in found and self._selected_runtime(e, wait=wait)}
        if "pi" in keys and plugins.on("light_ai") and self._pi_available():
            found.add("pi")
        if "acp" in keys and self.discovery is not None and acp_agents.find_local(engine["acp_agent"] if engine else None):
            found.add("acp")
        return [self._backend_row(key, found) for key in keys]

    def route(self, *, background=False):
        """Check only the engine of this chat or dispatched job."""
        self._auto_select()
        saved = self.settings.snapshot()
        own = saved["background"] if background else None
        config = (self.background if background else self.effective)(saved, wait=True)
        available = self.available_backends(engine=config)
        error = self._readiness(config, available, False, True, None if own else self.settings.error)[0]
        if own:
            self._note("background", error)
        else:
            self._note_chat(error)
        return {"backend": config["backend"], "ready": error is None, "error": error}

    def _note_chat(self, error):
        if error is None and self._broken:
            self.mended_at = time.time()
        if error is None or not error.endswith(("_pending", "_checking")):
            self._broken = error is not None
        self._note("chat", error)

    def _note(self, route, error):
        self._statuses[route] = {"state": "configured" if error is None else "unavailable", "reason": error}

    def _backend_row(self, key, found):
        enabled = plugins.on("light_ai")
        available = enabled and (key in found or self.session_factory_override is not None)
        reason = None if available else "runtime_missing" if enabled else "plugin_off"
        return {"id": key, "title": HARNESSES[key].title, "available": available, "reason": reason}

    def public(self, discover=False, *, wait=True):
        if discover and self.discovery is not None:
            self.discovery.scan(refresh=True)
            with self.logins.lock:
                self.logins.status.pop("deepseek", None)
                self.logins.probing.pop("deepseek", None)
            wait = True
        pending = (not wait and self.discovery is not None and
                   self.discovery.scan(wait=False)['scanned_at'] is None)
        auto_selected = self._auto_select(refresh=discover, wait=wait)
        saved, config = self.settings.kept(), self.config(wait=wait)
        available = self.available_backends(wait=wait)
        error, selected = self._readiness(config, available, pending, wait, self.settings.error)
        routes = {"chat": self._route(saved, config, error)}
        routes["background"] = routes["chat"]
        try:
            work = self.config(background=True, wait=wait)
            if saved["background"] is not None:
                routes["background"] = self._route(saved["background"], work, self._readiness(work, available, pending, wait)[0])
            elif work["backend"] != config["backend"]:
                routes["background"] = self._route(work, work, None)
        except ValueError as refused:
            own = saved["background"] or config
            routes["background"] = self._route(own, own, str(refused))
        self._note_chat(error)
        self._note("background", routes["background"]["error"])
        value = {**saved, "routes": routes, "mended_at": self.mended_at, "ready": error is None, "error": error, "auto_selected": auto_selected,
                "available_backends": available,
                "installed_runtimes": self.installed_runtimes() if discover else [],
                "installed_runtimes_pending": pending,
                "selected_runtime": selected, "busy": self.busy(),
                "approval_applied": in_force if (in_force := self.approval_in_force(config["backend"], config["approval_mode"]))
                    != config["approval_mode"] else None,
                "pi_session": self._pi_facts, "product_login": self.logins.public()}
        mode, native = config["web_access"], native_web(config)
        search_via = None if mode == "off" else "kernel" if "search" in native else "agentd"
        value["web"] = {"search_via": search_via,
                        "fetch_via": None if mode == "off" else "kernel" if "fetch" in native else "agentd" if mode == "search_and_fetch" else None,
                        "backend_required": search_via == "agentd" and self.web_search.backend() is None}
        return value

    def _route(self, saved, config, error):
        """using: where it runs while the saved way is signed out, else None; local: as runs_here."""
        moved = any(config[key] != saved[key] for key in ("backend", "auth_source"))
        return {"backend": config["backend"], "ready": error is None, "error": error, "local": self.settings.runs_here(config), "using": {
            "backend": config["backend"], "auth_source": config["auth_source"], "email": self._email(config)} if moved else None}

    def _chatgpt(self):
        """Pi's ChatGPT account in use while it is signed in."""
        gpt = self.server.models.auth.state()
        return next((row for row in gpt["profiles"] if row["id"] == gpt["active"] and row["connected"]), None)

    def _email(self, config):
        """The account's address where the app keeps the sign-in; None for a CLI's own."""
        if config["backend"] == "pi":
            return self._chatgpt()["email"]
        account = self.logins.public()["accounts"].get(config["backend"]) if config["auth_source"] == "product_login" else None
        return account and account["email"]

    def runtime_snapshot(self, wait=False):
        """wait True waits for the discovery cache but forces no rescan, which takes seconds."""
        value = self.public(wait=wait)
        value["installed_runtimes"] = self.installed_runtimes(wait=wait)
        return value

    def mended(self):
        """Its settings or credentials changed, or a test of it passed."""
        self.mended_at = time.time()
        self._runtime_changed()

    def _runtime_changed(self):
        self._auto_chosen = False
        if self.server.runtime_notice is not None:
            self.server.runtime_notice.poke()

    def route_error(self, config):
        """The readiness error of a run that keeps the harness's own tools off and needs no character, else None."""
        error = self._readiness(config, self.available_backends(engine=config), False, True)[0]
        return None if error == NO_CHARACTER_CONTEXT else error

    def _readiness(self, config, available, pending, wait, error=None):
        """(error, selected runtime); error None is ready."""
        selected = None
        h = HARNESSES[config["backend"]]
        entry = next(row for row in available if row["id"] == config["backend"])
        if not entry["available"]:
            error = (entry["reason"] if entry["reason"] == "plugin_off" else "acp_agent_missing" if config["backend"] == "acp"
                     else "runtime_discovery_pending" if pending else entry["reason"])
        elif not self.session_factory_override:
            if h.discovery_name:
                selected = self._selected_runtime(config, wait=wait)
                if selected is None:
                    error = "runtime_discovery_pending" if pending and config["executable"] else "local_runtime_missing"
                elif not selected["entry_supported"]:
                    error = "runtime_protocol_unavailable"
                elif config["auth_source"] == "existing_login" and not selected["authenticated"]:
                    error = "product_login_checking" if "auth_error" in selected else "native_login_required"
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
        if wait and probe and not probe["ok"]:
            probe = self._acp_probes[agent["id"]] = acp_agents.probe(agent["command"], agent["env"])
        if probe is not None and not probe["ok"]:
            return "acp_agent_unavailable"
        if self._acp_logins.get(agent["id"]) is False and (probe is None or probe["auth_methods"]):
            return "acp_auth_required"
        return None

    def deepseek_key(self):
        return saved_key(self.server.models.snapshot()["backends"]["deepseek"])

    def _logged_in(self, backend):
        with self._lock:
            self._kernel_models.clear()  # another account may have other models
        config = self.settings.snapshot()
        if backend == config["backend"] and HARNESSES[backend].discovery_name and config["auth_source"] == "existing_login":
            self._configure({"auth_source": "product_login"})
        else:
            self.mended()

    def _acp_signed_in(self, agent_id, signed_in):
        self._acp_logins[agent_id] = signed_in
        self._acp_probes.pop(agent_id, None)

    def login(self, action, body):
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
            methods = acp_agents.probe(agent["command"], agent["env"])["auth_methods"]
            method = next((m for m in methods if m.get("id") == body["method_id"]) if "method_id" in body else
                          (m for m in methods if not {"api-key", "gateway"} & set(m.get("_meta") or {})), None)
            if method is None:
                raise ValueError("unknown_auth_method")
            return self.logins.start("acp", agent=agent, method=method)
        selected = self._selected_runtime(config)
        if selected is None:
            raise ValueError("local_runtime_missing")
        if action == "logout":
            return self.logins.logout(config["backend"], selected["path"])
        return self.logins.start(config["backend"], selected["path"])

    def local_kernels(self):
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
        from concurrent.futures import ThreadPoolExecutor
        local = acp_agents.find_local()
        if refresh:
            with ThreadPoolExecutor() as pool:
                probes = dict(zip((a["id"] for a in local), pool.map(lambda a: acp_agents.probe(a["command"], a["env"]), local)))
            with self._lock:
                self._acp_probes = probes
                self._acp_logins.clear()
            self._runtime_changed()  # an agent installed or removed since
        here = [agent["id"] for agent in local]
        picked = {engine["acp_agent"] for engine in self._engines() if engine["backend"] == "acp"}
        rows = []
        for agent_id in [*here, *sorted(picked.difference(here))]:
            probe = self._acp_probes.get(agent_id) if agent_id in here else None
            info = probe["agent_info"] if probe and isinstance(probe["agent_info"], dict) else {}
            rows.append({"id": agent_id, "name": acp_agents.LOCAL_COMMANDS[agent_id][0], "found": agent_id in here,
                         "version": info.get("version"),
                         "probe": {key: probe[key] for key in ("ok", "auth_methods", "error")} if probe else None,
                         "lockable": acp_agents.lockable(agent_id)})
        return {"agents": rows}

    def kernel_models(self, kernel, acp_agent=None, refresh=False):
        from character_agent.harness import model_list
        config = model_list.kernel_config(self.config(), kernel, acp_agent)
        key = (kernel, acp_agent, config["auth_source"], config["executable"])
        if kernel == "pi":
            saved = self.server.models.snapshot()
            backend = saved["backends"][saved["provider"]]
            file = user_models_path()
            key += (saved["provider"], backend.get("base_url"), backend.get("pi_provider"),
                    file.exists() and file.stat().st_mtime_ns)
        return self._listed(key, config, refresh)

    def plan_models(self, config):
        """The rows of the models that a `plan_config` serves."""
        return self._listed((config["backend"], None, config["auth_source"], config["executable"]), config, False)["models"]

    def _listed(self, key, config, refresh):
        from character_agent.harness import model_list
        with self._lock:
            cached = self._kernel_models.get(key)
        if cached and not refresh and time.monotonic() - cached[0] < model_list.CACHE_SECONDS:
            return cached[1]
        value = {"kernel": config["backend"], "models": model_list.listing(self, config, refresh), "listed_at": time.time()}
        with self._lock:
            self._kernel_models[key] = (time.monotonic(), value)
        return value

    def capability(self, route="chat"):
        """A job follows chat unless the user chose a separate model for it."""
        if route == "job":
            route = "background" if self.settings.kept()["background"] else "chat"
        if route == "background" and self.settings.kept()["background"] is None and route not in self._statuses:
            route = "chat"
        return dict(self._statuses.get(route) or {"state": "unknown", "reason": "runtime_not_scanned"})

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
        try:
            provider, backend, key = self.server.models.connection()
        except ModelError as error:
            if str(error) == "secret_store_unavailable":
                raise ValueError(str(error)) from error
            raise NoPiConnection("pi_connection_missing" if str(error) == "missing_api_key" else str(error)) from None
        auth = config["auth_source"]
        # Behind another main engine Pi has no 无需密钥 of its own.
        if provider == "compatible" and auth == "existing_login" and not key and on_local_network(self.server.models.llm_url or ""):
            auth = "local_no_auth"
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
            # Pi knows a ChatGPT sign-in, and what its models can do, only under its own name for OpenAI. The api is for a
            # model its catalog lacks.
            value = {"provider": "openai", "auth_source": CHATGPT_PLAN, "base_url": backend["base_url"].rstrip("/"),
                     "api": "openai-responses"}
        elif provider == "pi_catalog" and backend["pi_provider"]:
            value = {"provider": backend["pi_provider"], "base_url": "",
                     "auth_source": "user_config" if backend.get("user_key") else "api_key"}
            if backend["user_models"]:
                value["models_path"] = str(user_models_path())
        else:
            raise NoPiConnection("pi_connection_missing")
        if value["auth_source"] not in ("none", "user_config") and not key:
            raise NoPiConnection("pi_connection_missing")
        return value, key, backend.get("model", "")

    def _pi_connection(self, config):
        provider = config["provider"]
        if not provider:
            value, _, model = self._pi_route(config)
            if not (config["model"] or model):
                raise ValueError("select_model")
            return value
        if provider in KEYED and config["auth_source"] != "api_key":
            raise ValueError("provider_profile_requires_api_key")
        if provider != "compatible":
            if config["auth_source"] == "local_no_auth":
                raise ValueError("local_no_auth_requires_compatible")
            value = {"provider": provider, "auth_source": config["auth_source"]}
            if config["auth_source"] == "api_key":
                value["base_url"] = self.server.models.data["backends"].get(provider, {}).get("base_url", "").rstrip("/")
            return value
        compatible = self.server.models.data["backends"]["compatible"]
        endpoint = self.server.models.llm_url
        if endpoint is None:
            raise ValueError("llm_service_off")
        auth = "none" if config["auth_source"] == "local_no_auth" else config["auth_source"]
        if auth == "existing_login":
            raise ValueError("native_login_requires_native_provider")
        return {"provider": "compatible", "auth_source": auth, "base_url": endpoint, "api": "openai-completions",
                "supports_images": compatible["supports_images"]}

    def _approval_runs_in(self, backend, asked, mode):
        self._approval_modes[backend] = (asked, mode)
        self._runtime_changed()

    def approval_in_force(self, backend, chosen):
        """The mode the engine runs in with this approval_mode: another one when a company's rule or its model has it so."""
        asked, mode = self._approval_modes.get(backend, (None, None))
        return mode if asked == chosen else chosen

    def _pi_ready(self, event):
        self._pi_facts = {key: event[key] for key in ("sdk_version", "builtin_tools", "builtin_tools_unavailable", "shell",
                                                       "workspace_dir")}
        self._runtime_changed()

    def _session_factory(self, definitions, config, actor_id=None, native_tools=True, folder=None, retry=True):
        """folder: where its own tools start; None: in the user's Workspace."""
        if not plugins.on("light_ai"):
            raise ValueError("plugin_off")
        if self.session_factory_override:
            return self.session_factory_override(definitions)
        # Pi's comes from _pi_access with its address: the service may change before its session has read it. Claude Code asks for its own.
        key = self._credential(config) if config["auth_source"] == "api_key" and config["backend"] not in ("acp", "pi", "claude") else ""
        runner_root = paths.runner(self.state_dir) / config["backend"]
        if actor_id: runner_root = runner_root / 'jobs' / actor_id
        if folder: Path(folder).mkdir(mode=0o700, parents=True, exist_ok=True)
        common = dict(state_dir=runner_root,
            api_key=key, model=self._model(config), workspace_dir=str(folder or self.settings.workspace()), native_tools=native_tools)
        if config["backend"] == "pi":
            if not retry:
                common["retry"] = False
        else:
            common.update(web_access=config["web_access"], approval_mode=self.settings.snapshot()["approval_mode"])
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
        if connection['provider'] != 'compatible':
            return None
        key = connection['base_url'], self._model(config)
        self._served[key] = served_window(*key)
        return self._served[key]
