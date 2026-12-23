"""The models and reasoning efforts a kernel lists for the login its sessions use (GET /character/models), without a
model call. Each lister raises ValueError runtime_unavailable, auth_required or models_unavailable."""
import asyncio
import json
import subprocess

from character_agent.services.settings import EFFORTS, RuntimeSettings
from infra import paths
from infra.secrets import ModelError

from . import acp_agents
from .acp_runner import AcpAgent, selects
from .claude_runner import CLI_ENV, ISOLATED_ARGS, ISOLATED_ENV, STREAM_ARGS, ClaudeCli
from .codex_runner import AppServer, RunnerFailure, api_provider_settings, app_server_argv, handshake, refuse
from .registry import acp_agent, acp_launch, pi_catalog, selected_cli
from .transport import NATIVE_HOME_VAR, runner_environment

# Seconds a listing is reused unless refreshed.
CACHE_SECONDS = 600
ERRORS = ("runtime_unavailable", "auth_required", "models_unavailable")
# RunnerFailure -> its error here; any other is models_unavailable.
FAILED = {AppServer.UNAVAILABLE: "runtime_unavailable", ClaudeCli.UNAVAILABLE: "runtime_unavailable",
          AcpAgent.UNAVAILABLE: "runtime_unavailable", "acp_auth_required": "auth_required"}


def row(ident, name, efforts, default_effort, default):
    return {"id": ident, "name": name or ident,
            "efforts": [effort for effort in efforts or [] if effort and effort in EFFORTS],
            "default_effort": default_effort if default_effort in EFFORTS else None, "default": default}


def codex(cli, env, cwd, settings):
    """model/list rows a non-native session accepts: those `debug models --bundled` lists."""
    try:
        out = subprocess.run([cli, "debug", "models", "--bundled"], env=env, cwd=cwd, stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=30, check=True).stdout
        bundled = {model.get("slug") for model in json.loads(out)["models"]}
    except OSError:
        raise ValueError("runtime_unavailable") from None
    except (subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
        raise ValueError("models_unavailable") from None

    async def listed():
        server = AppServer(app_server_argv(cli, settings), env, cwd, refuse)
        try:
            await server.start()
            await handshake(server)
            account = await server.request("account/read", {})
            if account.get("account") is None and account.get("requiresOpenaiAuth"):
                raise ValueError("auth_required")
            data, cursor = [], None
            for _ in range(10):
                page = await server.request("model/list",
                                            {"includeHidden": False, **({"cursor": cursor} if cursor else {})})
                data += page.get("data") or []
                cursor = page.get("nextCursor")
                if not cursor:
                    break
            return data
        finally:
            await server.disconnect()
    try:
        data = asyncio.run(listed())
    except RunnerFailure as error:
        raise ValueError(FAILED.get(str(error), "models_unavailable")) from None
    return [row(slug, model.get("displayName"),
                [e["reasoningEffort"] for e in model.get("supportedReasoningEfforts") or []],
                model.get("defaultReasoningEffort"), model.get("isDefault") is True)
            for model in data for slug in [model.get("model", model.get("id"))]
            if slug in bundled and not model.get("hidden")]


def claude(cli, env, cwd):
    """The models of the CLI's initialize reply; its "default" row marks the first row that resolves to the same model."""
    async def listed():
        client = ClaudeCli([cli, *STREAM_ARGS, *ISOLATED_ARGS], env, cwd, lambda _message: None, lambda _failure: None)
        try:
            await client.start()
            return await client.control({"subtype": "initialize"})
        finally:
            await client.disconnect()
    try:
        info = asyncio.run(listed())
    except RunnerFailure as error:
        raise ValueError(FAILED.get(str(error), "models_unavailable")) from None
    if (info.get("account") or {}).get("tokenSource") == "none":
        raise ValueError("auth_required")
    if not isinstance(info.get("models"), list):
        raise ValueError("models_unavailable")
    resolved = next((m.get("resolvedModel") for m in info["models"] if m["value"] == "default"), None)
    models = [m for m in info["models"] if m["value"] != "default"]
    first = next((m["value"] for m in models if resolved and m.get("resolvedModel") == resolved), None)
    return [row(m["value"], m.get("displayName"), m.get("supportedEffortLevels"), None, m["value"] == first)
            for m in models]


def acp(command, env, session_meta):
    async def listed():
        async with acp_agents.initialized_agent(command, env, 30, ".agentic-complex-acp-models-") as (agent, _):
            params = {"cwd": agent.cwd, "mcpServers": [], **({"_meta": session_meta} if session_meta else {})}
            return (await agent.request("session/new", params)).get("configOptions")
    try:
        options = asyncio.run(listed())
    except RunnerFailure as error:
        raise ValueError(FAILED.get(str(error), "models_unavailable")) from None
    _, level, values = next(iter(selects(options, "thought_level")), (None, None, []))
    levels = [v["value"] for v in values]
    return [row(v["value"], v.get("name"), levels, level, v["value"] == current)
            for _, current, values in selects(options, "model") for v in values]


def kernel_config(snapshot, kernel, acp_agent=None):
    """The saved config a session on `kernel` runs with: the main one on the main kernel, else a routed one's."""
    return RuntimeSettings.route({**snapshot, "routes": {"chat": {
        "backend": kernel, "acp_agent": acp_agent, "model": None, "effort": None}}}, "chat")


def listing(integration, config):
    try:
        return _listing(integration, config)
    except (KeyError, TypeError, AttributeError):  # the kernel answered in another form
        raise ValueError("models_unavailable") from None


def _listing(integration, config):
    kernel = config["backend"]
    if kernel == "pi":
        try:
            catalog = integration.server.models.catalog(lambda provider: pi_catalog(integration, provider))
        except ModelError:
            raise ValueError("models_unavailable") from None
        except ValueError as error:
            raise ValueError("runtime_unavailable" if str(error) == "pi_runtime_unavailable" else "models_unavailable") from None
        except Exception:
            # Provider exceptions may embed credentials or request bodies.
            raise ValueError("models_unavailable") from None
        default = integration._model({**config, "model": ""})
        return [row(m["id"], m.get("name"), m.get("thinking_levels"), None, m["id"] == default)
                for m in catalog["models"]]
    if kernel == "acp":
        agent = acp_agent(config)
        if agent is None:
            raise ValueError("runtime_unavailable")
        try:
            command, env, session_meta, _ = acp_launch(integration, config, agent, False)
        except ValueError:
            raise ValueError("auth_required") from None
        return acp(command, env, session_meta)
    selected = selected_cli(integration, config)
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
        (root / "codex").mkdir(mode=0o700, exist_ok=True)
        base_url = (integration.server.models.snapshot().get("backends", {}).get("openai") or {}).get("base_url")
        env.update(CODEX_HOME=str(root.resolve() / "codex"), AAC_CODEX_API_KEY=key)
        settings.update(api_provider_settings((base_url or "https://api.openai.com/v1").rstrip("/")))
    return codex(selected["path"], env, cwd, settings)
