"""The models and reasoning efforts a kernel lists for the login its sessions use (GET /character/models).

Each lister raises ValueError runtime_unavailable, auth_required or models_unavailable. Listing makes no model call."""
import asyncio
import json
import subprocess
import tempfile

from infra import paths
from character_agent.services.settings import EFFORTS, RuntimeSettings

from . import acp_agents, deepseek
from .acp_runner import AUTH_REQUIRED, CLIENT_CAPABILITIES, AcpAgent, AcpError, _selects
from .claude_runner import CLI_ENV, ISOLATED_ENV, ClaudeCli
from .codex_runner import AppServer, RunnerFailure, toml_value
from .transport import NATIVE_HOME_VAR, runner_environment

# The efforts a session can be given, in the kernels' own order.
LISTED_EFFORTS = tuple(effort for effort in EFFORTS if effort not in (None, "inherit"))
TIMEOUT = 30
# Seconds a listing is reused unless refreshed.
CACHE_SECONDS = 600
ERRORS = ("runtime_unavailable", "auth_required", "models_unavailable")
CLIENT_INFO = {"name": "endfield_personal_agent", "version": "1"}


def row(ident, name, efforts, default_effort, default):
    return {"id": ident, "name": name if isinstance(name, str) and name else ident,
            "efforts": [effort for effort in efforts if effort in LISTED_EFFORTS],
            "default_effort": default_effort if default_effort in LISTED_EFFORTS else None, "default": default}


async def _no_requests(_method, _params):
    raise RunnerFailure("not_answered")


def codex(cli, env, cwd, settings):
    """model/list rows a non-native session accepts: those `debug models --bundled` lists."""
    try:
        out = subprocess.run([cli, "debug", "models", "--bundled"], env=env, cwd=cwd, stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=TIMEOUT, check=True).stdout
        bundled = {model.get("slug") for model in json.loads(out)["models"]}
    except OSError:
        raise ValueError("runtime_unavailable") from None
    except (subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
        raise ValueError("models_unavailable") from None
    argv = [cli]
    for key, value in settings.items():
        argv += ["-c", key + "=" + toml_value(value)]
    argv += ["app-server", "--listen", "stdio://"]

    async def listed():
        server = AppServer(argv, env, cwd, _no_requests)
        try:
            await server.start()
            await server.request("initialize", {"clientInfo": CLIENT_INFO, "capabilities": {"experimentalApi": True}},
                                 timeout=TIMEOUT)
            await server.write({"method": "initialized"})
            account = await server.request("account/read", {}, timeout=TIMEOUT)
            if account.get("account") is None and account.get("requiresOpenaiAuth"):
                raise ValueError("auth_required")
            data, cursor = [], None
            for _ in range(10):
                page = await server.request("model/list", {"includeHidden": False, **({"cursor": cursor} if cursor else {})},
                                            timeout=TIMEOUT)
                data += page.get("data") or []
                cursor = page.get("nextCursor")
                if not cursor:
                    break
            return data
        finally:
            await server.disconnect()
    try:
        data = asyncio.run(listed())
    except OSError:
        raise ValueError("runtime_unavailable") from None
    except (RunnerFailure, TimeoutError, asyncio.TimeoutError):
        raise ValueError("models_unavailable") from None
    rows = []
    for model in data:
        slug = model.get("model", model.get("id")) if isinstance(model, dict) else None
        if slug in bundled and not model.get("hidden"):
            efforts = [e.get("reasoningEffort") for e in model.get("supportedReasoningEfforts") or [] if isinstance(e, dict)]
            rows.append(row(slug, model.get("displayName"), efforts, model.get("defaultReasoningEffort"),
                            model.get("isDefault") is True))
    return rows


def claude(cli, env, cwd):
    """The models of the CLI's initialize reply; its "default" row marks the first row that resolves to the same model."""
    argv = [cli, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--no-chrome",
            "--disable-slash-commands"]

    async def listed():
        client = ClaudeCli(argv, env, cwd, lambda _message: None, lambda _failure: None)
        try:
            await client.start()
            return await client.control({"subtype": "initialize"}, timeout=TIMEOUT)
        finally:
            await client.disconnect()
    try:
        info = asyncio.run(listed())
    except RunnerFailure as error:
        raise ValueError("runtime_unavailable" if str(error) == "claude_cli_unavailable" else "models_unavailable") from None
    account = info.get("account") if isinstance(info.get("account"), dict) else {}
    if account.get("tokenSource") == "none":
        raise ValueError("auth_required")
    if not isinstance(info.get("models"), list):
        raise ValueError("models_unavailable")
    models = [m for m in info["models"] if isinstance(m, dict) and isinstance(m.get("value"), str) and m["value"]]
    resolved = next((m.get("resolvedModel") for m in models if m["value"] == "default"), None)
    models = [m for m in models if m["value"] != "default"]
    first = next((m["value"] for m in models if resolved and m.get("resolvedModel") == resolved), None)
    return [row(m["value"], m.get("displayName"), m.get("supportedEffortLevels") or [], None, m["value"] == first)
            for m in models]


def _current(options, category):
    return next((option.get("currentValue") for option in options if isinstance(option, dict) and
                 option.get("category") == category and option.get("type") == "select"), None)


def acp(command, env, session_meta):
    """The model option of a new session; every model offers the session's thought_level values."""
    async def listed():
        with tempfile.TemporaryDirectory(prefix="efacp-models-", ignore_cleanup_errors=True) as cwd:
            agent = AcpAgent(command, env, cwd, _no_requests, lambda *_: None, lambda _code: None)
            try:
                await agent.start()
                await agent.request("initialize", {"protocolVersion": 1, "clientCapabilities": CLIENT_CAPABILITIES,
                                                   "clientInfo": CLIENT_INFO}, timeout=TIMEOUT)
                params = {"cwd": cwd, "mcpServers": [], **({"_meta": session_meta} if session_meta else {})}
                return (await agent.request("session/new", params, timeout=TIMEOUT)).get("configOptions")
            finally:
                await agent.disconnect()
    try:
        options = asyncio.run(listed())
    except AcpError as error:
        raise ValueError("auth_required" if error.code == AUTH_REQUIRED else "models_unavailable") from None
    except RunnerFailure as error:
        raise ValueError("runtime_unavailable" if str(error) == "acp_agent_unavailable" else "models_unavailable") from None
    options = options if isinstance(options, list) else []
    levels = [v["value"] for _, values in _selects(options, "thought_level") for v in values]
    level, current = _current(options, "thought_level"), _current(options, "model")
    return [row(v["value"], v.get("name"), levels, level, v["value"] == current)
            for _, values in _selects(options, "model") for v in values]


def pi(catalog, default_model):
    return [row(m["id"], m.get("name"), m.get("thinking_levels") or [], None, bool(default_model) and m["id"] == default_model)
            for m in catalog.get("models", []) if isinstance(m, dict) and isinstance(m.get("id"), str)]


def kernel_config(snapshot, kernel, acp_agent=None):
    """The saved config a session on `kernel` runs with: the main one on the main kernel, else a routed one's."""
    return RuntimeSettings.route({**snapshot, "routes": {"chat": {
        "backend": kernel, "acp_agent": acp_agent, "model": None, "effort": None}}}, "chat")


def listing(integration, config):
    """The model rows of the kernel of `config` (kernel_config)."""
    kernel = config["backend"]
    if kernel == "pi":
        from character_agent.harness.registry import pi_catalog
        from models.model_auth import ModelError
        if integration.server.models is None:
            raise ValueError("models_unavailable")
        try:
            catalog = integration.server.models.catalog(lambda provider: pi_catalog(integration, provider))
        except ModelError:
            raise ValueError("models_unavailable") from None
        except ValueError as error:
            raise ValueError("runtime_unavailable" if str(error) == "pi_runtime_unavailable" else "models_unavailable") from None
        except Exception:
            # Provider exceptions may embed credentials or request bodies.
            raise ValueError("models_unavailable") from None
        return pi(catalog, integration._model({**config, "model": ""}))
    if kernel == "acp":
        from character_agent.harness.registry import acp_agent as configured_agent
        agent = configured_agent(config)
        if agent is None:
            raise ValueError("runtime_unavailable")
        command, env, session_meta, _ = acp_agents.launch(agent, False)
        if agent["id"] == deepseek.AGENT_ID:
            is_key = config["auth_source"] == "api_key"
            try:
                command, env = deepseek.session_command_env(
                    agent, config, command, env, key=integration.deepseek_key() if is_key else None,
                    patch_path=integration.logins.deepseek_patch() if is_key else None)
            except ValueError:
                raise ValueError("auth_required") from None
        return acp(command, acp_agents.acp_child_env(env), session_meta)
    selected = integration._selected_runtime(config)
    if not selected or not selected["entry_supported"]:
        raise ValueError("runtime_unavailable")
    root = paths.runner(integration.state_dir) / kernel
    env = runner_environment(root, auth_mode=config["auth_source"])
    if config["auth_source"] == "product_login":
        env[NATIVE_HOME_VAR[kernel]] = str(integration.logins.home(kernel))
    cwd = str(root.resolve() / "workspace")
    if kernel == "claude":
        return claude(selected["path"], {**env, **CLI_ENV, **ISOLATED_ENV}, cwd)
    settings = {"check_for_update_on_startup": False, "analytics.enabled": False}
    if config["auth_source"] == "api_key":
        try:
            key = integration._credential(config)
        except ValueError:
            raise ValueError("auth_required") from None
        # The session's own profile and provider (codex_runner.initialize, policy_settings).
        (root / "codex").mkdir(mode=0o700, exist_ok=True)
        base_url = (integration.server.models.snapshot().get("backends", {}).get("openai") or {}).get("base_url") \
            if integration.server.models else None
        env.update(CODEX_HOME=str(root.resolve() / "codex"), AAC_CODEX_API_KEY=key)
        settings.update({"model_provider": "endfield_api", "model_providers.endfield_api": {
            "name": "Agentic Complex API", "base_url": (base_url or "https://api.openai.com/v1").rstrip("/"),
            "wire_api": "responses", "env_key": "AAC_CODEX_API_KEY", "supports_websockets": False}})
    return codex(selected["path"], env, cwd, settings)
