from dataclasses import dataclass
from typing import Callable, Optional

from infra import paths
from infra.secrets import ModelError
from infra.urls import is_loopback

from . import acp_agents, deepseek, pi_config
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


def _effort(config):
    return config.get('_semantic_effort') or config.get('_turn_effort')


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
    if connection["auth_source"] == "user_config":
        common["models_path"] = str(pi_config.user_models_path())
    elif connection["auth_source"] != "none":
        # Read again for every query: a ChatGPT token expires while the pi session lives on.
        credential = lambda: integration._credential(config)
        common["api_key"] = credential()
    if common["native_tools"]:
        common["user_agent_dir"], common["skill_dirs"] = pi_config.user_pi_dirs()
    # A model on this computer costs nothing.
    free = is_loopback(connection.get("base_url") or "")
    options = pi_config.PiConfig(**common, **connection, max_budget_usd=config["max_budget_usd"],
        unpriced_usd_per_mtok={"input": 0, "output": 0} if free else config["unpriced_usd_per_mtok"],
        effort=_effort(config) or backend.get("reasoning_effort") or None, node=node, runtime_dir=runtime_dir,
        tool_approval=config["pi_tool_approval"])
    session = ManagedPiSession(options, definitions, _approvals(integration, "pi"))
    session.credential = credential
    if common["native_tools"]:
        session.on_ready = integration._pi_ready
    if compatible:
        session.service_ready = integration.server.models.llm_ready
    return session


def pi_catalog(integration, provider):
    from models.model_backends import user_providers
    models, unreadable = integration.server.models, {}
    try:
        users = {name: entry for name, entry in user_providers().items() if models.user_key(name)}
    except ModelError as error:
        users, unreadable = {}, {"user_models_error": str(error)}
    node, runtime_dir = _pi_node(integration, integration.settings.snapshot())
    catalog = list_models(node, runtime_dir, paths.runner(integration.state_dir) / "pi" / "catalog", provider,
                          str(pi_config.user_models_path()) if provider in users else None)
    names = {row["id"]: row["name"] for row in catalog["providers"]}
    names.update({name: entry.get("name") or names.get(name, name) for name, entry in users.items()})
    return {**catalog, **unreadable,
            "providers": [{"id": name, "name": title, "user_key": name in users} for name, title in names.items()]}


def selected_cli(integration, config):
    selected = integration._selected_runtime(config)
    if not selected or not selected["entry_supported"]:
        raise ValueError("runtime_unavailable")
    return selected


def _cli_common(integration, config, common):
    common.update(python=integration.python, cli_path=selected_cli(integration, config)["path"],
                  auth_mode=config["auth_source"], effort=_effort(config), output_schema=config.get("_output_schema"))
    if config["auth_source"] == "product_login":
        common["native_home"] = str(integration.logins.home(config["backend"]))


def _codex_session(integration, config, common, definitions):
    _cli_common(integration, config, common)
    common["shared_dir"] = str(paths.runner(integration.state_dir).resolve() / "codex")
    if config["auth_source"] == "api_key":
        # The key and its host from one snapshot: saving another host clears the key saved for the last one.
        saved = integration.server.models.snapshot().get("backends", {}).get("openai") or {}
        if not saved.get("api_key"):
            raise ValueError("missing_provider_api_key")
        common["api_key"] = saved["api_key"]
        if saved.get("base_url"):
            common["base_url"] = saved["base_url"].rstrip("/")
    return ManagedCodexSession(CodexConfig(**common), definitions, _approvals(integration, "codex"))


def _claude_session(integration, config, common, definitions):
    _cli_common(integration, config, common)
    return ManagedClaudeCodeSession(ClaudeConfig(**common), definitions, _approvals(integration, "claude"))


def acp_agent(config):
    """The configured ACP agent as {id, name, source, command[, env]} when it can start here, else None."""
    launcher = config["acp_launcher"]
    rows = acp_agents.find_local() if launcher == "local" else acp_agents.launchable()
    return next((a for a in rows if a["id"] == config["acp_agent"] and a["source"] == launcher), None)


def acp_launch(integration, config, agent, native_tools):
    command, env, session_meta, mode = acp_agents.launch(agent, native_tools)
    if agent["id"] == deepseek.AGENT_ID:
        if config["auth_source"] == "api_key":
            key = integration.deepseek_key()
            if key is None:
                raise ValueError("missing_provider_api_key")
            command = [*command, "--patch", str(integration.logins.deepseek_patch())]
            env = {**env, "DEEPSEEK_API_KEY": key}
        else:
            command = deepseek.account_command(command)
    return command, env, session_meta, mode


def _acp_session(integration, config, common, definitions):
    agent = acp_agent(config)
    if agent is None:
        raise ValueError("acp_agent_missing")
    command, env, session_meta, mode = acp_launch(integration, config, agent, common["native_tools"])
    options = AcpConfig(**common, python=integration.python, agent_command=command,
        agent_env=env, session_meta=session_meta, mode=mode, effort=_effort(config))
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
    if config["backend"] == "acp":
        return acp_agents.NATIVE_WEB.get(config["acp_agent"], frozenset())
    return HARNESSES[config["backend"]].native_web
