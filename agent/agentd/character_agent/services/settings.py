import os
from pathlib import Path
import threading

from brain import language
from fsutil import atomic_write_json
from infra.secrets import ModelError
from models.model_auth import read_json
from models.usage import NO_LIMITS
from infra import proxies
from infra.paths import character_runtime
from infra.set_aside import set_aside
from infra.tokens import ensure_state_dir
from infra.urls import api_url_problem


DEFAULTS = {"backend": "pi", "runtime_source": "bundled", "executable": None,
            "auth_source": "existing_login", "provider": "",
            "model": "", "effort": None, "max_budget_usd": 10.0,
            "scope_id": None, "interactive_tools": True, "history_retention": "keep", "web_access": "search",
            "background": None, "models_by_backend": {}, "acp_agent": None, "acp_launcher": "local", "workspace_dir": None,
            "reply_language": "auto", "pi_tool_approval": True,
            # Daily caps over every kernel's calls; None: none.
            **NO_LIMITS}
BACKENDS = ("codex", "pi", "acp", "claude")
WEB_ACCESS = ("off", "search", "search_and_fetch")  # each allows what the one before it does
EFFORTS = (None, "low", "medium", "high", "xhigh", "max")


def engine_defaults(backend):
    """What a switch to an engine, or to another ACP agent, starts from. How an ACP agent is launched goes with the agent, not here."""
    return {"runtime_source": "bundled" if backend == "pi" else "local", "executable": None, "auth_source": "existing_login",
            "provider": "", "model": "", "effort": None}


def _agent_problem(config):
    from character_agent.harness.acp_agents import registry
    return (config["acp_agent"] is not None or config["backend"] == "acp") \
        and config["acp_agent"] not in [agent["id"] for agent in registry()["agents"]]


def _name(value):
    return isinstance(value, str) and len(value) <= 128 and not any(c.isspace() for c in value)


# No session is built from these; from COST only a Pi session.
OUTSIDE_SESSION = frozenset(("history_retention", "reply_language", "daily_budget_usd", "daily_token_cap", "background",
                             "models_by_backend", "scope_id"))
COST = frozenset(("max_budget_usd",))


def session_part(config):
    """What a session of config is built from."""
    skipped = OUTSIDE_SESSION if config["backend"] == "pi" else OUTSIDE_SESSION | COST
    return {key: value for key, value in config.items() if key not in skipped}


def kernel_part(config):
    """What a kernel process of config starts with; another one makes the next turn start a new kernel."""
    return session_part(config), proxies.current()


# history_retention -> seconds that trace events, run items and the character state log are kept; None: for good
RETENTION = {"keep": None, "7d": 7 * 86400, "30d": 30 * 86400}


class RuntimeSettings:
    def __init__(self, state_dir, on_this_computer=lambda provider: True):
        """on_this_computer(Pi provider, "" for its connection): whether its model runs here; taken as so where nobody can tell."""
        self.on_this_computer = on_this_computer
        self.directory = Path(state_dir)
        self.path = character_runtime(self.directory)
        self.lock = threading.RLock()
        self.data = dict(DEFAULTS)
        self.error = None
        self.saved = self.path.exists()
        if self.saved:
            data = self._read()
            if isinstance(data, dict):
                self.data = self.readable(data)
            else:
                self.error = "runtime_settings_unreadable"

    def _read(self):
        """None when the file cannot be opened, False past reading."""
        try:
            data = read_json(self.path, DEFAULTS)
        except (OSError, ModelError):
            return None
        except ValueError:
            return False
        return data if isinstance(data, dict) else False

    def readable(self, data):
        result, left = dict(DEFAULTS), {key: data[key] for key in DEFAULTS if key in data}
        kept = True
        while kept:
            kept = False
            for key in list(left):
                try:
                    result = self.validate({**result, key: left[key]})
                except ValueError:
                    continue
                del left[key]
                kept = True
        return result if "background" in data or not isinstance(data.get("routes"), dict) else self._one_background(result, data["routes"])

    def _one_background(self, main, routes):
        """Files and queued jobs from before one engine did all background work: each purpose had its own or main."""
        def on(purpose):
            try:
                return self.validate({**self.on_engine(main, routes[purpose]), "effort": routes[purpose]["effort"]})
            except (KeyError, TypeError, ValueError):
                return main
        chat, work = on("chat"), [on(purpose) for purpose in ("understand", "background", "judge", "memory")]
        # Where they differ, the screen's content stays on this computer, else with the engine that read it.
        work = next((config for config in work if config["backend"] == "pi" and (
            config["auth_source"] == "local_no_auth" or self.on_this_computer(config["provider"]))), work[0])
        engine = lambda config: {"backend": config["backend"], "acp_agent": config["acp_agent"] if config["backend"] == "acp" else None,  # noqa: E731
                                 "model": config["model"] or None}
        models = main["models_by_backend"] if chat["backend"] == main["backend"] else {
            **main["models_by_backend"], main["backend"]: main["model"]}
        return {**chat, "models_by_backend": models, "background": None if engine(work) == engine(chat) else engine(work)}

    @staticmethod
    def validate(data):
        if not isinstance(data, dict) or set(data) - set(DEFAULTS):
            raise ValueError("invalid_runtime_settings")
        result = {**DEFAULTS, **data}
        if result['web_access'] not in WEB_ACCESS:
            raise ValueError('invalid_web_access')
        if result["backend"] not in BACKENDS:
            raise ValueError("invalid_runtime_backend")
        if result["runtime_source"] not in ("bundled", "local"):
            raise ValueError("invalid_runtime_source")
        if result["backend"] in ("codex", "acp", "claude") and result["runtime_source"] != "local":
            raise ValueError("invalid_runtime_source")
        if result["auth_source"] not in ("existing_login", "api_key", "product_login", "local_no_auth"):
            raise ValueError("invalid_auth_source")
        if result["auth_source"] == "local_no_auth" and result["backend"] != "pi":
            raise ValueError("local_no_auth_requires_pi")
        if result["auth_source"] == "product_login" and result["backend"] not in ("codex", "claude"):
            raise ValueError("unsupported_auth_source")
        if not _name(result["provider"]):
            raise ValueError("invalid_provider")
        if result["backend"] == "codex" and result["provider"] not in ("", "openai"):
            raise ValueError("provider_not_supported_by_harness")
        if result["backend"] == "claude":
            if result["provider"] not in ("", "anthropic"):
                raise ValueError("provider_not_supported_by_harness")
            if result["auth_source"] not in ("existing_login", "product_login"):
                raise ValueError("unsupported_auth_source")
        if result["acp_launcher"] not in ("local", "npx", "uvx"):
            raise ValueError("invalid_acp_launcher")
        if _agent_problem(result):
            raise ValueError("invalid_acp_agent")
        if result["backend"] == "acp":
            if result["provider"] != "":
                raise ValueError("provider_not_supported_by_harness")
            if result["auth_source"] not in ("existing_login", "api_key") or \
                    result["auth_source"] == "api_key" and result["acp_agent"] != "deepseek-harness":
                raise ValueError("unsupported_auth_source")
        # The engine of everything but the conversation; None: the main one.
        entry = result["background"]
        if entry is not None:
            if not isinstance(entry, dict) or set(entry) != {"backend", "acp_agent", "model"} or \
                    entry["backend"] not in BACKENDS:
                raise ValueError("invalid_background")
            if _agent_problem(entry):
                raise ValueError("invalid_acp_agent")
            # None: the main model on the main kernel, else the kernel's own.
            if entry["model"] is not None and (not entry["model"] or not _name(entry["model"])):
                raise ValueError("invalid_background")
        for key, code in (("executable", "invalid_runtime_executable"), ("workspace_dir", "invalid_workspace_dir")):
            path = result[key]
            if path is not None and (not isinstance(path, str) or not os.path.isabs(path) or len(path) > 4096):
                raise ValueError(code)
        # Semantic work has its own. None: low for her own lines, else the harness's own.
        if result["effort"] not in EFFORTS:
            raise ValueError("invalid_runtime_effort")
        kept = result["models_by_backend"]
        if not isinstance(kept, dict) or set(kept) - set(BACKENDS):
            raise ValueError("invalid_models_by_backend")
        for model in (result["model"], *kept.values()):
            if not _name(model):
                raise ValueError("invalid_runtime_model")
        if result["scope_id"] is not None and (not isinstance(result["scope_id"], str) or
                                               not 1 <= len(result["scope_id"]) <= 128):
            raise ValueError("invalid_scope_id")
        for flag in ("interactive_tools", "pi_tool_approval"):
            if type(result[flag]) is not bool: raise ValueError("invalid_" + flag)
        if result["history_retention"] not in list(RETENTION):
            raise ValueError("invalid_history_retention")
        if result["reply_language"] not in list(language.SETTINGS):
            raise ValueError("invalid_reply_language")
        budget = result["max_budget_usd"]
        if type(budget) not in (int, float) or not 0 < budget <= 100:
            raise ValueError("invalid_max_budget_usd")
        budget = result["daily_budget_usd"]
        if budget is not None and (type(budget) not in (int, float) or not 0 < budget <= 10000):
            raise ValueError("invalid_daily_budget_usd")
        tokens = result["daily_token_cap"]
        if tokens is not None and (type(tokens) is not int or not 0 < tokens <= 10**12):
            raise ValueError("invalid_daily_token_cap")
        return result

    @staticmethod
    def on_engine(config, entry):
        """config on entry's engine and model; entry None: on its own."""
        value = dict(config)
        if entry is not None:
            engine = {"backend": entry["backend"]}
            if entry["backend"] == "acp":
                engine["acp_agent"] = entry["acp_agent"]
            if any(config[key] != picked for key, picked in engine.items()):
                value.update(engine_defaults(entry["backend"]), **engine)
            if value["acp_agent"] != config["acp_agent"]:
                value["acp_launcher"] = "local"
            if entry["model"] is not None:
                value["model"] = entry["model"]
        return value

    def snapshot(self):
        with self.lock:
            return dict(self.data)

    def workspace(self):
        chosen = self.snapshot()["workspace_dir"]
        path = Path(chosen) if chosen else Path.home() / "AgenticComplex"
        path.mkdir(parents=True, exist_ok=True)
        return path

    def save(self, data):
        value = self.validate(data)
        with self.lock:
            if self.path.is_symlink():
                raise ValueError("runtime_settings_symlink")
            # Before the copy set aside too: on Windows a new file takes its directory's access list.
            ensure_state_dir(self.path.parent)
            if self.error:
                data = self._read()
                if data is None:
                    raise ValueError(self.error)
                if data is not False:
                    self.data, self.error = self.readable(data), None
                    raise ValueError("runtime_settings_unreadable")
                try:
                    set_aside(self.path)
                except OSError:
                    raise ValueError(self.error) from None
            atomic_write_json(self.path, value, ensure_ascii=False)
            self.data, self.error, self.saved = value, None, True
        return self.snapshot()

    def apply_default(self, values):
        value = self.validate(values)
        with self.lock:
            if not self.saved:
                self.data = value

    def credential(self, models):
        """Read only the explicitly configured Anthropic credential, not CLI OAuth."""
        config = models.snapshot().get("backends", {}).get("anthropic", {})
        base_url = config.get("base_url")
        if base_url and api_url_problem(base_url):
            raise ValueError("invalid_api_url")
        if config.get("api_key"):
            return config["api_key"]
        raise ValueError("missing_anthropic_api_key")
