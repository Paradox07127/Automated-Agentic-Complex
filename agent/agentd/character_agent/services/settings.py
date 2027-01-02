import os
import re
from pathlib import Path
import threading

from fsutil import atomic_write_json
from infra.secrets import ModelError, saved_key
from models.model_auth import read_json
from models.usage import NO_LIMITS
from infra import proxies
from infra.inputs import clean_model_id
from infra.paths import character_runtime
from infra.set_aside import set_aside
from infra.tokens import ensure_state_dir
from infra.urls import api_url_problem
from observation.privacy import SPECS, saved_settings


DEFAULTS = {"backend": "pi", "runtime_source": "bundled", "executable": None,
            "auth_source": "existing_login", "provider": "",
            "model": "", "effort": None, "max_budget_usd": 10.0,
            "scope_id": None, "interactive_tools": True,
            "background": None, "models_by_backend": {}, "acp_agent": None, "workspace_dir": None, "approval_mode": "auto",
            # Daily caps over every kernel's calls; None: none.
            **NO_LIMITS}
BACKENDS = ("codex", "pi", "acp", "claude")
CHOICES = ("reply_language", "web_access", "history_retention")  # in config.json with the user's other settings
WEB_ACCESS = SPECS["web_access"]["options"]  # each allows what the one before it does
# Whether her engines ask before they act, from the most asking to the least: every time; what the engine's own check, or on Pi and
# ACP the app's, finds grave and the user did not ask for; never
APPROVAL_MODES = ("ask", "auto", "all")
EFFORT = re.compile(r"[^\s-]\S{0,31}")  # a level as an engine names it: which ones there are is the engine's to say


def engine_defaults(backend):
    """What a switch to an engine, or to another ACP agent, starts from."""
    return {"runtime_source": "bundled" if backend == "pi" else "local", "executable": None, "auth_source": "existing_login",
            "provider": "", "model": "", "effort": None}


ACCOUNT = ("runtime_source", "executable", "auth_source", "provider")
# What decides where a call goes and who pays: `background` has all of these of its own.
ENGINE = ("backend", "acp_agent", *ACCOUNT, "model", "effort")


def engine_on(configs, backend, acp_agent):
    """The engine of the first of configs that runs on this one, else its defaults."""
    for config in configs:
        if config["backend"] == backend and (backend != "acp" or config["acp_agent"] == acp_agent):
            return {key: config[key] for key in ENGINE}
    return {**engine_defaults(backend), "backend": backend, "acp_agent": acp_agent}


# ACP agents of an older version, whose engines agentd runs itself.
DIRECT = {"claude-acp": "claude", "codex-acp": "codex"}


def renewed(engine):
    """An engine of an older file in today's terms."""
    engine = {**engine}
    engine.pop("acp_launcher", None)
    if engine.get("effort") == "inherit":  # the engine's own, None now
        engine["effort"] = None
    if engine.get("acp_agent") == "kimi-code":  # its command is `kimi`, as that of the CLI before it
        engine["acp_agent"] = "kimi"
    for agent, backend in DIRECT.items():
        if engine.get("acp_agent") == agent:
            engine["acp_agent"] = None
            if engine.get("backend") == "acp":
                engine["backend"] = backend
    return engine


def forget_scope(state_dir):
    """Takes the default folder out of the file and changes nothing else in it, engines of an older version included. False
    when it may still name one: the file cannot be read or written now."""
    path = character_runtime(state_dir)
    try:
        data = read_json(path, {})
    except ModelError:
        return False
    except ValueError:  # damaged: no start takes a folder from it
        return True
    if isinstance(data, dict) and data.get("scope_id"):
        try:
            atomic_write_json(path, {**data, "scope_id": None}, ensure_ascii=False)
        except OSError:
            return False
    return True


def _agent_problem(config):
    from character_agent.harness.acp_agents import LOCAL_COMMANDS
    return (config["acp_agent"] is not None or config["backend"] == "acp") \
        and config["acp_agent"] not in list(LOCAL_COMMANDS)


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


# history_retention -> seconds that run items and the character state log are kept; None: for good. Trace events: at most 30 days
RETENTION = {"keep": None, "7d": 7 * 86400, "30d": 30 * 86400}


class RuntimeSettings:
    def __init__(self, state_dir, on_this_computer):
        """on_this_computer(Pi provider, model), "" for its connection's: whether the model runs here, None while it is not known."""
        self.on_this_computer = on_this_computer
        self.purposes = None  # purpose -> engine of an older file while it is not known which one stays
        self.directory = Path(state_dir)
        self.path = character_runtime(self.directory)
        self.lock = threading.RLock()
        self.data = dict(DEFAULTS)
        self.choices = saved_settings(None, CHOICES)
        self.error = None
        self.saved = self.path.exists()
        if self.saved:
            data = self._read()
            if isinstance(data, dict):
                self.data, self.purposes = self.readable(data)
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

    def of_job(self, data):
        """The config a job was queued with, under today's approval_mode and CHOICES; one from an older version names the engine of tasks itself."""
        routes = data.get("routes")
        if isinstance(routes, dict):
            data = {**data, "routes": {**routes, **dict.fromkeys(("understand", "judge", "memory"), routes.get("background"))}}
        return {**self.readable(data)[0], "approval_mode": self.data["approval_mode"], **self.choices}

    def readable(self, data):
        """(config, purposes) of a file."""
        data = renewed(data)
        if isinstance(data.get("background"), dict):
            data["background"] = renewed(data["background"])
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
        routes = data.get("routes")
        return (result, None) if "background" in data or not isinstance(routes, dict) else self._old_engines(result, routes)

    def _old_engines(self, main, routes):
        """Before one engine did all background work each purpose had its own or main."""
        def on(purpose):
            try:
                entry = renewed(routes[purpose])
                if set(entry) != set(ENGINE):
                    model = {} if entry["model"] is None else {"model": entry["model"]}
                    entry = {**engine_on([main], entry["backend"], entry["acp_agent"]), **model, "effort": entry["effort"]}
                return self.validate({**main, **entry})
            except (KeyError, TypeError, ValueError):
                return main
        chat = on("chat")
        if chat["backend"] != main["backend"]:
            chat["models_by_backend"] = {**main["models_by_backend"], main["backend"]: main["model"]}
        # Of all background work only a task takes its effort from here.
        effort = on("background")["effort"]
        return self._one_background(chat, {purpose: {**{key: on(purpose)[key] for key in ENGINE}, "effort": effort}
                                           for purpose in ("understand", "background", "judge", "memory")})

    def runs_here(self, engine):
        """Whether the engine's model runs on this computer; None while that is not known."""
        return engine["backend"] == "pi" and self.on_this_computer(engine["provider"], engine["model"])

    def _one_background(self, config, purposes):
        """One that runs on this computer does all, else the one that reads the screen; purposes stay while that is not known."""
        screen = purposes["understand"]
        here = [(self.runs_here(engine), engine) for engine in purposes.values()]
        local = next((engine for known, engine in here if known), None)
        unknown = None if local else next((engine for known, engine in here if known is None and engine != screen), None)
        work = local or unknown or screen
        return {**config, "background": None if all(config[key] == work[key] for key in ENGINE) else work}, purposes if unknown else None

    @staticmethod
    def validate(data):
        if not isinstance(data, dict) or set(data) - set(DEFAULTS):
            raise ValueError("invalid_runtime_settings")
        result = {**DEFAULTS, **data}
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
        provider = result["provider"]
        if not isinstance(provider, str) or len(provider) > 128 or any(c.isspace() for c in provider):
            raise ValueError("invalid_provider")
        if result["backend"] == "codex" and result["provider"] not in ("", "openai"):
            raise ValueError("provider_not_supported_by_harness")
        if result["backend"] == "claude":
            if result["provider"] not in ("", "anthropic"):
                raise ValueError("provider_not_supported_by_harness")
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
            if not isinstance(entry, dict) or set(entry) != set(ENGINE):
                raise ValueError("invalid_background")
            RuntimeSettings.validate(entry)
        for key, code in (("executable", "invalid_runtime_executable"), ("workspace_dir", "invalid_workspace_dir")):
            path = result[key]
            if path is not None and (not isinstance(path, str) or not os.path.isabs(path) or len(path) > 4096):
                raise ValueError(code)
        # Semantic work has its own. None: low for her own lines, else the harness's own.
        if result["effort"] is not None and (not isinstance(result["effort"], str) or not EFFORT.fullmatch(result["effort"])):
            raise ValueError("invalid_runtime_effort")
        kept = result["models_by_backend"]
        if not isinstance(kept, dict) or set(kept) - set(BACKENDS):
            raise ValueError("invalid_models_by_backend")
        if isinstance(result["model"], str):
            result["model"] = clean_model_id(result["model"])
        cleaned_kept = {k: clean_model_id(v) if isinstance(v, str) else v for k, v in kept.items()}
        for model in (result["model"], *cleaned_kept.values()):
            if not isinstance(model, str) or len(model) > 1024:
                raise ValueError("invalid_runtime_model")
        result["models_by_backend"] = cleaned_kept
        if result["scope_id"] is not None and (not isinstance(result["scope_id"], str) or
                                               not 1 <= len(result["scope_id"]) <= 128):
            raise ValueError("invalid_scope_id")
        if type(result["interactive_tools"]) is not bool: raise ValueError("invalid_interactive_tools")
        if result["approval_mode"] not in APPROVAL_MODES:
            raise ValueError("invalid_approval_mode")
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

    def kept(self):
        """What the file holds."""
        with self.lock:
            if self.purposes:
                self.data, self.purposes = self._one_background(self.data, self.purposes)
            return dict(self.data)

    def snapshot(self):
        return {**self.kept(), **self.choices}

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
                    (self.data, self.purposes), self.error = self.readable(data), None
                    raise ValueError("runtime_settings_unreadable")
                try:
                    set_aside(self.path)
                except OSError:
                    raise ValueError(self.error) from None
            purposes = self.purposes if value["background"] == self.data["background"] else None
            file = {**{key: value[key] for key in value if key != "background"}, "routes": purposes} if purposes else value
            atomic_write_json(self.path, file, ensure_ascii=False)
            self.data, self.purposes, self.error, self.saved = value, purposes, None, True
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
        if key := saved_key(config):
            return key
        raise ValueError("missing_anthropic_api_key")
