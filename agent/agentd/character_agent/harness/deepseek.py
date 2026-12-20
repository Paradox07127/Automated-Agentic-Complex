"""DeepSeek Harness (dsh) discovery, patch, readiness, and desktop sign-in helpers."""
import asyncio
import json
from pathlib import Path
import subprocess
import time

from fsutil import atomic_write_json
from infra.platform import launch_desktop_app

from .acp_runner import AcpError, RunnerFailure

AGENT_ID = "deepseek-harness"
# The dsh that the DeepSeek desktop client ships, for when the CLI is not installed.
SEARCH_DIR = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin"
# Turns off DeepSeek Harness's session-log upload; the locked patch also turns off its own tools, so its model sees
# only Agentic Complex's MCP tools. JSON, which dsh reads as YAML, because the app bundle ships only .py/.json/... files from agentd.
DSH_PATCH = Path(__file__).resolve().with_name("dsh-acp.patch.json")
DSH_LOCKED_PATCH = Path(__file__).resolve().with_name("dsh-acp-locked.patch.json")
# Moves dsh's ACP model route to the DeepSeek account that the DeepSeek desktop client signs in (shared ~/.dsh).
DSH_ACCOUNT_PATCH = Path(__file__).resolve().with_name("dsh-acp-account.patch.json")
DEEPSEEK_POLL = 5  # seconds between sign-in probes while the DeepSeek desktop client is open


def account_command(agent):
    """DeepSeek Harness's argv on the model route of the DeepSeek account its desktop client signs in."""
    return [*agent["command"], "--patch", str(DSH_ACCOUNT_PATCH)]


def lock_command(command):
    """Swap dsh's regular ACP patch for the locked patch that disables dsh's built-in tools."""
    return [str(DSH_LOCKED_PATCH) if arg == str(DSH_PATCH) else arg for arg in command]


def credentials_patch(home_dir):
    """A dsh patch that keeps its credential file in the app's own empty one: a key stored in ~/.dsh would otherwise
    outrank the DEEPSEEK_API_KEY the app passes."""
    path = Path(home_dir) / "patch.json"
    if not path.exists():
        atomic_write_json(path, [{"id": "credentials", "config": {"path": str(Path(home_dir) / ".credentials.yaml")}}])
    return path


def session_command_env(agent, config, command, env, *, key, patch_path):
    """(command, env) for starting a DeepSeek Harness ACP session."""
    if config["auth_source"] == "api_key":
        if key is None:
            raise ValueError("missing_provider_api_key")
        return [*command, "--patch", str(patch_path)], {**env, "DEEPSEEK_API_KEY": key}
    return account_command({**agent, "command": command}), env


def acp_error(config, agent, wait, *, key, signed_in_fn):
    """Readiness error for DeepSeek Harness under ACP settings; None when ready."""
    if config["auth_source"] == "api_key":
        return None if key else "missing_provider_api_key"
    signed = signed_in_fn("deepseek", account_command(agent), wait)
    return "product_login_checking" if signed is None else None if signed else "product_login_required"


def login_action(action, config, agent, logins):
    """Handle POST /character/login/<action> for DeepSeek Harness."""
    if config["auth_source"] != "existing_login":
        raise ValueError("product_login_not_selected")
    if action == "logout":
        return logins.logout("deepseek")
    return logins.start("deepseek", account_command(agent))


def local_kernel_row(local_agents, *, signed_in_fn):
    """DeepSeek Harness's GET /character/local-kernels row; its sign-in is its desktop client's."""
    dsh = next((a for a in local_agents if a["id"] == AGENT_ID), None)
    state = "missing" if dsh is None else "ready" if signed_in_fn(account_command(dsh)) else "signed_out"
    return {"backend": "acp", "acp_agent": AGENT_ID, "name": "DeepSeek Harness", "version": None, "state": state}


async def _account_models(command, timeout):
    # acp_agents imports this module.
    from .acp_agents import initialized_agent
    try:
        async with initialized_agent(command, None, timeout, ".agentic-complex-acp-probe-") as (agent, _):
            session = await agent.request("session/new", {"cwd": agent.cwd, "mcpServers": []}, timeout=timeout)
            return [option["value"] for config in session.get("configOptions") or []
                    if isinstance(config, dict) and config.get("id") == "model"
                    for group in config.get("options") or []
                    if isinstance(group, dict) and group.get("group") == "deepseek-account"
                    for option in group.get("options") or [] if isinstance(option, dict)]
    except (RunnerFailure, AcpError):
        return []


def signed_in(command, timeout=20):
    """Whether dsh `command` (DSH_ACCOUNT_PATCH applied) has a DeepSeek account signed in. Signed out, the account route
    lists only the model the patch selects; signed in, the account's own models too."""
    selected = json.dumps(["deepseek-account", json.loads(DSH_ACCOUNT_PATCH.read_text(encoding="utf-8"))[0]["config"]["model"]],
                          separators=(",", ":"))
    return any(value != selected for value in asyncio.run(_account_models(list(command), timeout)))


def wait_for_desktop_login(command, cancel, is_signed_in, login_failed_cls, *, poll_interval=DEEPSEEK_POLL, timeout=300,
                           run=subprocess.run):
    """Open the DeepSeek desktop client, or raise login_failed_cls('deepseek_desktop_missing'), and wait until
    `is_signed_in(command)` reports signed in."""
    relpath = Path("Programs") / "DeepSeek Harness" / "DeepSeek Harness.exe"
    if not launch_desktop_app("com.deepseek.dsh", relpath, run=run):
        raise login_failed_cls("deepseek_desktop_missing")
    deadline = time.monotonic() + timeout
    while not is_signed_in(command):
        if cancel.wait(poll_interval) or time.monotonic() >= deadline:
            raise login_failed_cls("login_timeout")
