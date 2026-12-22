"""Product runtime settings. Credentials remain in the existing model settings."""
import math
import os
from pathlib import Path
import tempfile
import threading

from brain import language
from fsutil import atomic_write_json
from infra.secrets import ModelError
from models.model_auth import read_json
from models.usage import NO_LIMITS
from infra.paths import character_runtime
from infra.tokens import ensure_state_dir
from infra.urls import api_url_problem


DEFAULTS = {"backend": "pi", "runtime_source": "bundled", "executable": None,
            "auth_source": "existing_login", "provider": "",
            "model": "", "effort": None, "max_budget_usd": 10.0,
            "scope_id": None, "interactive_tools": True, "history_retention": "keep", "web_access": "search",
            "routes": {}, "acp_agent": None, "acp_launcher": "local", "workspace_dir": None,
            "reply_language": "auto", "pi_tool_approval": True,
            # Daily caps over every kernel's calls (None: none) and the USD per million tokens of an unpriced call.
            **NO_LIMITS}
# Purposes `routes` may give their own kernel; a purpose without an entry runs on the main config.
ROUTES = ("chat", "background", "judge", "understand", "memory", "computer")
EFFORTS = (None, "inherit", "low", "medium", "high", "xhigh", "max")


def _acp_registry_ids():
    from character_agent.harness.acp_agents import registry
    return {agent["id"] for agent in registry()["agents"]}


def _set_aside(path):
    """Copies the file at path to the first free name of <name>.unreadable, -2, -3 …, made as atomic_write_text
    makes path, so the copy is as private as the file."""
    aside, n = path.with_name(path.name + ".unreadable"), 1
    while aside.exists():
        n += 1
        aside = path.with_name(f"{path.name}.unreadable-{n}")
    fd, temporary = tempfile.mkstemp(prefix=f".{aside.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(path.read_bytes())
        os.replace(temporary, aside)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


# history_retention -> seconds that trace events, run items and the character state log are kept; None keeps all
RETENTION = {"keep": None, "7d": 7 * 86400, "30d": 30 * 86400}


class RuntimeSettings:
    def __init__(self, state_dir):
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
        """The saved dict (DEFAULTS when there is none); None when the file cannot be opened, False past reading."""
        try:
            data = read_json(self.path, DEFAULTS)
        except (OSError, ModelError):
            return None
        except ValueError:
            return False
        return data if isinstance(data, dict) else False

    @classmethod
    def readable(cls, data):
        """data's known fields, each kept when it holds with those kept before it; the others at their defaults."""
        result, left = dict(DEFAULTS), {key: data[key] for key in DEFAULTS if key in data}
        if isinstance(left.get("routes"), dict):  # each route is kept or dropped on its own
            routes = {}
            for purpose, entry in left["routes"].items():
                try:
                    cls.validate({"routes": {purpose: entry}})
                except ValueError:
                    continue
                routes[purpose] = entry
            left["routes"] = routes
        kept = True
        while kept:
            kept = False
            for key in list(left):
                try:
                    result = cls.validate({**result, key: left[key]})
                except ValueError:
                    continue
                del left[key]
                kept = True
        return result

    @staticmethod
    def validate(data):
        if not isinstance(data, dict) or set(data) - set(DEFAULTS):
            raise ValueError("invalid_runtime_settings")
        result = {**DEFAULTS, **data}
        if result['web_access'] not in ('off', 'search', 'search_and_fetch'):
            raise ValueError('invalid_web_access')
        if result["backend"] not in ("codex", "pi", "acp", "claude"):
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
        if not isinstance(result["provider"], str) or len(result["provider"]) > 128 or \
                any(c.isspace() for c in result["provider"]):
            raise ValueError("invalid_provider")
        if result["backend"] == "codex" and result["provider"] not in ("", "openai"):
            raise ValueError("provider_not_supported_by_harness")
        if result["backend"] == "claude":
            # The CLI owns its login and its Anthropic connection.
            if result["provider"] not in ("", "anthropic"):
                raise ValueError("provider_not_supported_by_harness")
            if result["auth_source"] not in ("existing_login", "product_login"):
                raise ValueError("unsupported_auth_source")
        if result["acp_launcher"] not in ("local", "npx", "uvx"):
            raise ValueError("invalid_acp_launcher")
        if (result["acp_agent"] is not None or result["backend"] == "acp") and (
                not isinstance(result["acp_agent"], str) or result["acp_agent"] not in _acp_registry_ids()):
            raise ValueError("invalid_acp_agent")
        if result["backend"] == "acp":
            # The ACP agent owns its credentials and model connection.
            if result["provider"] != "":
                raise ValueError("provider_not_supported_by_harness")
            # DeepSeek Harness also runs on the DeepSeek API key saved in the app.
            if result["auth_source"] not in ("existing_login", "api_key") or \
                    result["auth_source"] == "api_key" and result["acp_agent"] != "deepseek-harness":
                raise ValueError("unsupported_auth_source")
        routes = result["routes"]
        if not isinstance(routes, dict) or set(routes) - set(ROUTES):
            raise ValueError("invalid_routes")
        for purpose, entry in routes.items():
            if not isinstance(entry, dict) or set(entry) != {"backend", "acp_agent", "model", "effort"}:
                raise ValueError("invalid_routes")
            if entry["backend"] not in ("codex", "pi", "acp", "claude"):
                raise ValueError("invalid_route_backend")
            if (entry["acp_agent"] is not None or entry["backend"] == "acp") and (
                    not isinstance(entry["acp_agent"], str) or entry["acp_agent"] not in _acp_registry_ids()):
                raise ValueError("invalid_acp_agent")
            # None: the main model on the main kernel, else the kernel's own.
            model = entry["model"]
            if model is not None and (not isinstance(model, str) or not 1 <= len(model) <= 128 or any(c.isspace() for c in model)):
                raise ValueError("invalid_route_model")
            # This purpose's effort in place of the main one. None: the product default (the purpose's own for semantic
            # work, low for her own lines on chat while the main effort is None too, else the harness's own);
            # 'inherit': always the harness's own.
            if entry["effort"] not in EFFORTS:
                raise ValueError("invalid_route_effort")
        executable = result["executable"]
        if executable is not None and (not isinstance(executable, str) or not os.path.isabs(executable)
                                       or len(executable) > 4096):
            raise ValueError("invalid_runtime_executable")
        workspace = result["workspace_dir"]
        if workspace is not None and (not isinstance(workspace, str) or not os.path.isabs(workspace)
                                      or len(workspace) > 4096):
            raise ValueError("invalid_workspace_dir")
        # The effort of the purposes without a routes entry; semantic work keeps its own whatever it is. None: the
        # product default (low for her own lines, else the harness's own); 'inherit': always the harness's own.
        if result["effort"] not in EFFORTS:
            raise ValueError("invalid_runtime_effort")
        if not isinstance(result["model"], str) or \
                len(result["model"]) > 128 or any(c.isspace() for c in result["model"]):
            raise ValueError("invalid_runtime_model")
        if result["scope_id"] is not None and (not isinstance(result["scope_id"], str) or
                                               not 1 <= len(result["scope_id"]) <= 128):
            raise ValueError("invalid_scope_id")
        for flag in ("interactive_tools", "pi_tool_approval"):
            if type(result[flag]) is not bool: raise ValueError("invalid_" + flag)
        if not isinstance(result["history_retention"], str) or result["history_retention"] not in RETENTION:
            raise ValueError("invalid_history_retention")
        if not isinstance(result["reply_language"], str) or result["reply_language"] not in language.SETTINGS:
            raise ValueError("invalid_reply_language")
        budget = result["max_budget_usd"]
        if type(budget) not in (int, float) or not math.isfinite(budget) or not 0 < budget <= 100:
            raise ValueError("invalid_max_budget_usd")
        budget = result["daily_budget_usd"]
        if budget is not None and (type(budget) not in (int, float) or not math.isfinite(budget) or not 0 < budget <= 10000):
            raise ValueError("invalid_daily_budget_usd")
        tokens = result["daily_token_cap"]
        if tokens is not None and (type(tokens) is not int or not 0 < tokens <= 10**12):
            raise ValueError("invalid_daily_token_cap")
        rate = result["unpriced_usd_per_mtok"]
        if not isinstance(rate, dict) or set(rate) != {"input", "output"} or any(
                type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1000 for v in rate.values()):
            raise ValueError("invalid_unpriced_usd_per_mtok")
        return result

    @staticmethod
    def route(config, purpose):
        """The kernel config `purpose` (one of ROUTES) runs on: the main config with its routes entry applied.
        `_turn_effort` is the session's reasoning effort, the entry's or else the main one; None leaves the harness's own."""
        entry = config["routes"].get(purpose)
        value, effort = dict(config), config["effort"]
        if entry is not None:
            effort = entry["effort"]
            if entry["backend"] != config["backend"]:
                # Source, executable, credential and model of the main config belong to the main kernel.
                value.update(backend=entry["backend"], runtime_source="bundled" if entry["backend"] == "pi" else "local",
                             executable=None, auth_source="existing_login", provider="", model="")
            if entry["backend"] == "acp":
                if (config["backend"], config["acp_agent"]) != ("acp", entry["acp_agent"]):
                    # The routes table offers only local agents.
                    value["acp_launcher"] = "local"
                value["acp_agent"] = entry["acp_agent"]
            if entry["model"] is not None:
                value["model"] = entry["model"]
        value["_turn_effort"] = None if effort == "inherit" else effort
        return value

    def snapshot(self):
        with self.lock:
            return dict(self.data)

    def workspace(self):
        """The directory bridged harnesses work in: the chosen one, else ~/AgenticComplex; created when missing."""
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
                # Callers merge a change onto the snapshot, here the defaults.
                data = self._read()
                if data is None:
                    raise ValueError(self.error)
                if data is not False:
                    # It reads again: refused once, so the next merge is onto what it holds.
                    self.data, self.error = self.readable(data), None
                    raise ValueError("runtime_settings_unreadable")
                try:
                    _set_aside(self.path)
                except OSError:
                    raise ValueError(self.error) from None
            atomic_write_json(self.path, value, ensure_ascii=False)
            self.data, self.error, self.saved = value, None, True
        return self.snapshot()

    def apply_default(self, values):
        """Replace the unsaved in-memory choice; never writes the configuration file."""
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
