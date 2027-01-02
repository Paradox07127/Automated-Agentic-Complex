import json
import subprocess

from character_agent.services.settings import engine_on
from infra import paths
from infra.secrets import ModelError

from . import acp_agents, deepseek
from .acp_runner import AcpAgent, selects
from .claude_runner import CLI_ENV, ISOLATED_ARGS, ISOLATED_ENV, STREAM_ARGS, ClaudeCli, key_env
from .codex_client import AppServer, app_server_argv, handshake
from .codex_runner import api_provider_settings
from .registry import acp_agent, acp_launch, claude_key, key_access, pi_catalog, selected_cli
from .stdio import RunnerFailure, on_loop, refuse
from .transport import NATIVE_HOME_VAR, runner_environment

# Seconds a listing is reused unless refreshed.
CACHE_SECONDS = 600
ERRORS = ("runtime_unavailable", "auth_required", "models_unavailable")
FAILED = {AppServer.UNAVAILABLE: "runtime_unavailable", ClaudeCli.UNAVAILABLE: "runtime_unavailable",
          AcpAgent.UNAVAILABLE: "runtime_unavailable", "acp_auth_required": "auth_required"}


def row(ident, name, efforts, default_effort, default):
    return {"id": ident, "name": name or ident,
            "efforts": list(efforts or []), "default_effort": default_effort, "default": default}


def codex(cli, env, cwd, settings):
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
            return data, (await server.request("config/read", {"includeLayers": False})).get("config", {}).get("model")
        finally:
            await server.disconnect()
    try:
        data, own = on_loop(listed()).result()
    except RunnerFailure as error:
        raise ValueError(FAILED.get(str(error), "models_unavailable")) from None
    rows = [row(slug, model.get("displayName"),
                [e["reasoningEffort"] for e in model.get("supportedReasoningEfforts") or []],
                model.get("defaultReasoningEffort"), slug == own if own else model.get("isDefault") is True)
            for model in data for slug in [model.get("model", model.get("id"))]
            if slug == own or slug in bundled and not model.get("hidden")]
    if not own or any(model["default"] for model in rows):
        return rows
    # The model of the user's own configuration, which Codex may not list: what efforts it takes is not known.
    return [row(own, None, dict.fromkeys(effort for model in rows for effort in model["efforts"]), None, True), *rows]


def claude(cli, env, cwd, settings=None):
    """settings: key_settings on an API key, None on a sign-in."""
    async def listed():
        client = ClaudeCli([cli, *STREAM_ARGS, *ISOLATED_ARGS, *(("--settings", json.dumps(settings)) if settings else ())], env, cwd, lambda _message: None)
        try:
            await client.start()
            return await client.control({"subtype": "initialize"})
        finally:
            await client.disconnect()
    try:
        info = on_loop(listed()).result()
    except RunnerFailure as error:
        raise ValueError(FAILED.get(str(error), "models_unavailable")) from None
    if settings is None and (info.get("account") or {}).get("tokenSource") == "none":
        raise ValueError("auth_required")
    if not isinstance(info.get("models"), list):
        raise ValueError("models_unavailable")
    resolved = next((m.get("resolvedModel") for m in info["models"] if m["value"] == "default"), None)
    models = [m for m in info["models"] if m["value"] != "default"]
    first = next((m["value"] for m in models if resolved and m.get("resolvedModel") == resolved), None)
    return [row(m["value"], m.get("displayName"), m.get("supportedEffortLevels"), None, m["value"] == first)
            for m in models]


def acp(command, env):
    async def listed():
        async with acp_agents.initialized_agent(command, env, 30, ".agentic-complex-acp-models-") as (agent, _):
            session = await agent.request("session/new", {"cwd": agent.cwd, "mcpServers": []})
            return await deepseek.known_options(agent, session) if deepseek.runs(command) else session.get("configOptions")
    try:
        options = on_loop(listed()).result()
    except RunnerFailure as error:
        raise ValueError(FAILED.get(str(error), "models_unavailable")) from None
    _, level, values = next(iter(selects(options, "thought_level")), (None, None, []))
    levels = [v["value"] for v in values]
    return [row(v["value"], v.get("name"), levels, level, v["value"] == current)
            for _, current, values in selects(options, "model") for v in values]


def kernel_config(snapshot, kernel, acp_agent=None):
    return {**snapshot, **engine_on([config for config in (snapshot, snapshot["background"]) if config], kernel, acp_agent)}


def listing(integration, config, refresh=False):
    try:
        return _listing(integration, config, refresh)
    except (KeyError, TypeError, AttributeError):
        raise ValueError("models_unavailable") from None


def _listing(integration, config, refresh):
    kernel = config["backend"]
    if kernel == "pi":
        try:
            catalog = integration.server.models.catalog(lambda provider: pi_catalog(integration, provider), refresh=refresh)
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
            command, env = acp_launch(integration, config, agent, False)
        except ValueError:
            raise ValueError("auth_required") from None
        return acp(command, env)
    selected = selected_cli(integration, config)
    root = paths.runner(integration.state_dir) / kernel
    env = runner_environment(root, auth_mode=config["auth_source"])
    if config["auth_source"] == "product_login":
        env[NATIVE_HOME_VAR[kernel]] = str(integration.logins.home(kernel))
    cwd = str(root.resolve() / "workspace")
    if kernel == "claude":
        on_key = None
        if config["auth_source"] == "api_key":
            try:
                on_key, env = claude_key(integration), key_env(env)
            except ValueError:
                raise ValueError("auth_required") from None
        return claude(selected["path"], {**env, **CLI_ENV, **ISOLATED_ENV}, cwd, on_key)
    settings = {"log_dir": str(root.resolve() / "logs"), "check_for_update_on_startup": False, "analytics.enabled": False}
    if config["auth_source"] == "api_key":
        try:
            key, host = key_access(integration, "openai")
        except ValueError:
            raise ValueError("auth_required") from None
        (root / "codex").mkdir(mode=0o700, exist_ok=True)
        env.update(CODEX_HOME=str(root.resolve() / "codex"), AAC_CODEX_API_KEY=key)
        settings.update(api_provider_settings(host or "https://api.openai.com/v1"))
    return codex(selected["path"], env, cwd, settings)
