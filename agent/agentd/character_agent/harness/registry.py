"""Per-harness facts, keyed by the settings `backend` value."""
from dataclasses import dataclass
from typing import Callable, Optional

from infra import paths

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
    cost_limit_supported: bool
    # Web tools of its own on a native turn: "search", "fetch"; agentd's web_search and web_fetch fill the rest.
    native_web: frozenset
    session: Callable


def _effort(config):
    return config.get('_semantic_effort') or config.get('_turn_effort')


def _approvals(integration, backend):
    return lambda request: integration._harness_permission(request, backend, HARNESSES[backend].title)


def _pi_node(integration, config):
    """(Node executable, Pi runtime directory) of a Pi session on config: a local runtime runs its chosen executable."""
    node, runtime_dir = pi_config.resolve_pi_runtime(integration.harness_sites.get("harness.pi"))
    if config["backend"] == "pi" and config["runtime_source"] == "local":
        node = config["executable"]
    return node, runtime_dir


def _pi_session(integration, config, common, definitions):
    node, runtime_dir = _pi_node(integration, config)
    connection = integration._pi_connection(config)
    # 「pi 账号与凭据」 rows of the connection's backend: its thinking default and a compatible model's capabilities.
    saved = integration.server.models.snapshot()
    backend = saved["backends"].get(config["provider"] or saved.get("provider"), {})
    compatible = connection["provider"] == "compatible"
    if compatible:
        common.update({key: backend[key] for key in ("context_window", "reasoning") if key in backend})
    credential = None
    if connection["auth_source"] != "none":
        # Read again for every query: a ChatGPT token expires while the pi session lives on.
        credential = lambda: integration._credential(config)
        common["api_key"] = credential()
    if common["native_tools"]:
        common["user_agent_dir"], common["skill_dirs"] = pi_config.user_pi_dirs()
    options = pi_config.PiConfig(**common, **connection, max_budget_usd=config["max_budget_usd"],
        unpriced_usd_per_mtok=config["unpriced_usd_per_mtok"],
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
    """Pi's offline catalog ({providers, models of `provider`}), read with the Node and SDK Pi sessions use."""
    node, runtime_dir = _pi_node(integration, integration.settings.snapshot())
    return list_models(node, runtime_dir, paths.runner(integration.state_dir) / "pi" / "catalog", provider)


def selected_cli(integration, config):
    selected = integration._selected_runtime(config)
    if not selected or not selected["entry_supported"]:
        raise ValueError("runtime_unavailable")
    return selected


def _cli_common(integration, config, common):
    common.update(python=integration.python, cli_path=selected_cli(integration, config)["path"],
                  auth_mode=config["auth_source"], effort=_effort(config))
    if config["auth_source"] == "product_login":
        common["native_home"] = str(integration.logins.home(config["backend"]))


def _codex_session(integration, config, common, definitions):
    _cli_common(integration, config, common)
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
    """(command, env, session_meta, mode) a session of the ACP agent row starts with (acp_agents.launch);
    ValueError missing_provider_api_key when DeepSeek Harness runs on a key there is none of."""
    command, env, session_meta, mode = acp_agents.launch(agent, native_tools)
    if agent["id"] == deepseek.AGENT_ID:
        # dsh has no ACP sign-in: the saved auth source picks the app's DeepSeek key or the desktop client's account.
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
    session.on_auth = lambda ok: integration._acp_logins.update({agent["id"]: ok})
    return session


HARNESSES = {
    "codex": Harness(title="Codex", default_model="default", provider="openai", discovery_name="codex",
        login_suffix=" login", cost_limit_supported=False, native_web=frozenset({"search"}),
        session=_codex_session),
    "pi": Harness(title="Pi", default_model="", provider=None, discovery_name=None, login_suffix=None,
        cost_limit_supported=True, native_web=frozenset(), session=_pi_session),
    # The agent holds its own login and model connection. Its web tools depend on the agent: acp_agents.NATIVE_WEB.
    "acp": Harness(title="ACP", default_model="", provider="acp", discovery_name=None, login_suffix=None,
        cost_limit_supported=False, native_web=frozenset(), session=_acp_session),
    "claude": Harness(title="Claude Code", default_model="", provider="anthropic", discovery_name="claude",
        login_suffix=" auth login", cost_limit_supported=False, native_web=frozenset({"search", "fetch"}),
        session=_claude_session),
}


def native_web(config):
    """The web tools ("search", "fetch") the config's kernel has of its own on a native turn."""
    if config["backend"] == "acp":
        return acp_agents.NATIVE_WEB.get(config["acp_agent"], frozenset())
    return HARNESSES[config["backend"]].native_web
