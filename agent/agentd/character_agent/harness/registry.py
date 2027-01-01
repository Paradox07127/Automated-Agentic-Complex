from dataclasses import dataclass
from typing import Callable, Optional

from infra import paths
from infra.secrets import ModelError, saved_key
from infra.urls import api_url_problem

from . import acp_agents, deepseek, pi_config
from .claude_runner import key_settings
from .cli_transports import (AcpConfig, ClaudeConfig, CodexConfig, ManagedAcpSession, ManagedClaudeCodeSession,
                             ManagedCodexSession)
from .pi_transport import ManagedPiSession, list_models


@dataclass(frozen=True)
class Harness:
    title: str
    default_model: str
    # None: the harness reaches the user-configured provider through `_pi_connection`.
    provider: Optional[str]
    discovery_name: Optional[str]
    # Appended to the discovered executable to sign in; None: no login command.
    login_suffix: Optional[str]
    native_web: frozenset
    session: Callable
    # It holds the final answer to config['_output_schema'].
    output_schema: bool = False


def _approvals(integration, backend):
    return lambda request: integration._harness_permission(request, backend, HARNESSES[backend].title)


def _pi_node(integration, config):
    node, runtime_dir = pi_config.resolve_pi_runtime(integration.harness_sites.get("harness.pi"))
    if config["backend"] == "pi" and config["runtime_source"] == "local":
        node = config["executable"]
    return node, runtime_dir


def _pi_session(integration, config, common, definitions):
    node, runtime_dir = _pi_node(integration, config)
    connection = integration._pi_connection(config)
    saved = integration.server.models.snapshot()
    backend = saved["backends"].get(config["provider"] or saved.get("provider"), {})
    compatible = connection["provider"] == "compatible"
    if compatible:
        common.update({key: backend[key] for key in ("context_window", "reasoning") if key in backend})
        if served := integration._served.get((connection["base_url"], common["model"])):
            common["context_window"] = min(served, common["context_window"])
    credential = None
    if connection["auth_source"] not in ("none", "user_config"):
        # Read again for every query: a ChatGPT token expires while the pi session lives on.
        def credential(refresh=True):
            now, key = integration._pi_access(config, refresh=refresh)
            if (now["provider"], now.get("base_url")) != (connection["provider"], connection.get("base_url")):
                raise ValueError("connection_changed")
            return key
        common["api_key"] = credential(refresh=False)
    if common["native_tools"]:
        common["user_agent_dir"] = str(pi_config.user_agent_dir())
    options = pi_config.PiConfig(**common, **connection, max_budget_usd=config["max_budget_usd"],
        plan=(config["provider"] or saved.get("provider")) == "chatgpt",
        effort=config["effort"] or backend.get("reasoning_effort") or None, node=node, runtime_dir=runtime_dir)
    session = ManagedPiSession(options, definitions, _approvals(integration, "pi"))
    config["_pi_account"] = session.account
    session.credential = credential
    if common["native_tools"]:
        def on_ready(event):
            integration._pi_ready(event)
            integration._pi_facts["mcp_unavailable"] = session.mcp_unavailable
            integration._runtime_changed()
        session.on_ready = on_ready
        session.on_mcp_change = lambda: integration._runtime_changed()
    return session


def pi_catalog(integration, provider):
    from models.model_backends import user_providers
    models, unreadable = integration.server.models, {}
    try:
        users = user_providers()
    except ModelError as error:
        users, unreadable = {}, {"user_models_error": str(error)}
    node, runtime_dir = _pi_node(integration, integration.settings.snapshot())
    catalog = list_models(node, runtime_dir, paths.runner(integration.state_dir) / "pi" / "catalog", provider,
                          str(pi_config.user_models_path()) if provider in users else None)
    names = {row["id"]: row["name"] for row in catalog["providers"]}
    names.update({name: entry.get("name") or names.get(name, name) for name, entry in users.items()})
    return {**catalog, **unreadable,
            "providers": [{"id": name, "name": title, "user_key": models.user_key(name, users)} for name, title in names.items()]}


def _cli_session(integration, session, config):
    if session.config.native_tools:
        session.on_approval_mode = lambda mode: integration._approval_runs_in(config["backend"], session.config.approval_mode, mode)
    return session


def selected_cli(integration, config):
    selected = integration._selected_runtime(config)
    if not selected or not selected["entry_supported"]:
        raise ValueError("runtime_unavailable")
    return selected


def _cli_common(integration, config, common):
    common.update(cli_path=selected_cli(integration, config)["path"],
                  auth_mode=config["auth_source"], effort=config["effort"], output_schema=config.get("_output_schema"),
                  awaits_agents=config.get("_awaits_agents", False))
    if config["auth_source"] == "product_login":
        common["native_home"] = str(integration.logins.home(config["backend"]))


def key_access(integration, provider):
    """The provider's saved key and its own host or None, from one snapshot: saving another host clears the key saved for the last one."""
    saved = integration.server.models.snapshot().get("backends", {}).get(provider) or {}
    if saved.get("base_url") and api_url_problem(saved["base_url"]):
        raise ValueError("invalid_api_url")
    if not (key := saved_key(saved)):
        raise ValueError("missing_provider_api_key")
    return key, saved["base_url"].rstrip("/") if saved.get("base_url") else None


def _codex_session(integration, config, common, definitions):
    _cli_common(integration, config, common)
    common["shared_dir"] = str(paths.runner(integration.state_dir).resolve() / "codex")
    common["service_tier"], common["model_provider"] = config.get("service_tier"), config.get("model_provider")
    common["warms"] = config.get("_warms", False)
    if config["auth_source"] == "api_key":
        common["api_key"], host = key_access(integration, "openai")
        if host:
            common["base_url"] = host
    return _cli_session(integration, ManagedCodexSession(CodexConfig(**common), definitions, _approvals(integration, "codex")), config)


def claude_key(integration):
    """The settings that have Claude Code run on the saved key."""
    command, address = integration.server.models.key_command("anthropic")
    if api_url_problem(address):
        raise ValueError("invalid_api_url")
    return key_settings(command, address)


def _claude_session(integration, config, common, definitions):
    _cli_common(integration, config, common)
    if config["auth_source"] == "api_key":
        common["settings"] = config.get("_key") or claude_key(integration)
    return _cli_session(integration, ManagedClaudeCodeSession(ClaudeConfig(
        **common, cache=config.get("_cache", "all")), definitions, _approvals(integration, "claude")), config)


def acp_agent(config):
    """The configured ACP agent as {id, name, command, env} when it is on this computer, else None."""
    ident = config["acp_agent"]
    return next((agent for agent in acp_agents.find_local(ident) if agent["id"] == ident), None)


def acp_launch(integration, config, agent, native_tools):
    command, env = acp_agents.launch(agent, native_tools)
    if agent["id"] == deepseek.AGENT_ID:
        if config["auth_source"] == "api_key":
            key = integration.deepseek_key()
            if key is None:
                raise ValueError("missing_provider_api_key")
            command = [*command, "--patch", str(integration.logins.deepseek_patch())]
            env = {**env, "DEEPSEEK_API_KEY": key}
        else:
            command = deepseek.account_command(command)
    return command, env


def _acp_session(integration, config, common, definitions):
    agent = acp_agent(config)
    if agent is None:
        raise ValueError("acp_agent_missing")
    command, env = acp_launch(integration, config, agent, common["native_tools"])
    options = AcpConfig(**common, agent_command=command, agent_env=env, effort=config["effort"])
    session = ManagedAcpSession(options, definitions,
        lambda request: integration._harness_permission(request, "acp_agent", agent["name"]))

    def on_auth(ok):
        integration._acp_logins[agent["id"]] = ok
        integration._runtime_changed()
    session.on_auth = on_auth
    return session


HARNESSES = {
    "codex": Harness(title="Codex", default_model="default", provider="openai", discovery_name="codex",
        login_suffix=" login", native_web=frozenset({"search"}), session=_codex_session, output_schema=True),
    "pi": Harness(title="Pi", default_model="", provider=None, discovery_name=None, login_suffix=None,
        native_web=frozenset(), session=_pi_session),
    "acp": Harness(title="ACP", default_model="", provider="acp", discovery_name=None, login_suffix=None,
        native_web=frozenset(), session=_acp_session),
    "claude": Harness(title="Claude Code", default_model="", provider="anthropic", discovery_name="claude",
        login_suffix=" auth login", native_web=frozenset({"search", "fetch"}), session=_claude_session, output_schema=True),
}


def native_web(config):
    return HARNESSES[config["backend"]].native_web
