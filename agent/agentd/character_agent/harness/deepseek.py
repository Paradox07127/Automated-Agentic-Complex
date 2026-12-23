"""DeepSeek Harness (dsh) discovery, patch, readiness, and desktop sign-in helpers."""
import asyncio
import json
from pathlib import Path
import time

from fsutil import atomic_write_json
from infra.platform import launch_desktop_app

from .codex_runner import RunnerFailure

AGENT_ID = "deepseek-harness"
# The dsh that the DeepSeek desktop client ships, for when the CLI is not installed.
SEARCH_DIR = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin"
# Turns off DeepSeek Harness's session-log upload; the locked patch also turns off its own tools, so its model sees
# only Agentic Complex's MCP tools. JSON, which dsh reads as YAML, because the app bundle ships only .py/.json/... files from agentd.
DSH_PATCH = Path(__file__).resolve().with_name("dsh-acp.patch.json")
DSH_LOCKED_PATCH = Path(__file__).resolve().with_name("dsh-acp-locked.patch.json")
# Moves dsh's ACP model route to the DeepSeek account that the DeepSeek desktop client signs in (shared ~/.dsh).
DSH_ACCOUNT_PATCH = Path(__file__).resolve().with_name("dsh-acp-account.patch.json")


def account_command(command):
    """dsh `command` on the model route of the DeepSeek account its desktop client signs in."""
    return [*command, "--patch", str(DSH_ACCOUNT_PATCH)]


def lock_command(command):
    return [str(DSH_LOCKED_PATCH) if arg == str(DSH_PATCH) else arg for arg in command]


def credentials_patch(home_dir):
    """A dsh patch that keeps its credential file in the app's own empty one: a key stored in ~/.dsh would otherwise
    outrank the DEEPSEEK_API_KEY the app passes."""
    path = Path(home_dir) / "patch.json"
    if not path.exists():
        atomic_write_json(path, [{"id": "credentials", "config": {"path": str(Path(home_dir) / ".credentials.yaml")}}])
    return path


def acp_error(integration, config, agent, wait):
    if config["auth_source"] == "api_key":
        return None if integration.deepseek_key() else "missing_provider_api_key"
    signed = integration.logins.signed_in("deepseek", account_command(agent["command"]), wait)
    return "product_login_checking" if signed is None else None if signed else "product_login_required"


def login_action(action, config, agent, logins):
    if config["auth_source"] != "existing_login":
        raise ValueError("product_login_not_selected")
    if action == "logout":
        return logins.logout("deepseek")
    return logins.start("deepseek", account_command(agent["command"]))


def local_kernel_row(local_agents):
    dsh = next((a for a in local_agents if a["id"] == AGENT_ID), None)
    state = "missing" if dsh is None else "ready" if signed_in(account_command(dsh["command"])) else "signed_out"
    return {"backend": "acp", "acp_agent": AGENT_ID, "name": "DeepSeek Harness", "version": None, "state": state}


async def _account_models(command):
    # acp_agents imports this module.
    from .acp_agents import initialized_agent
    try:
        async with initialized_agent(command, None, 20, ".agentic-complex-acp-probe-") as (agent, _):
            session = await agent.request("session/new", {"cwd": agent.cwd, "mcpServers": []}, timeout=20)
            return [option["value"] for config in session.get("configOptions") or [] if config.get("id") == "model"
                    for group in config["options"] if group.get("group") == "deepseek-account"
                    for option in group["options"]]
    except (RunnerFailure, KeyError, TypeError, AttributeError):
        return []


def signed_in(command):
    """Whether dsh `command` (DSH_ACCOUNT_PATCH applied) has a DeepSeek account signed in. Signed out, the account route
    lists only the model the patch selects; signed in, the account's own models too."""
    selected = json.dumps(["deepseek-account", json.loads(DSH_ACCOUNT_PATCH.read_text(encoding="utf-8"))[0]["config"]["model"]],
                          separators=(",", ":"))
    return any(value != selected for value in asyncio.run(_account_models(command)))


def wait_for_desktop_login(command, cancel, login_failed_cls, timeout):
    """Open the DeepSeek desktop client, or raise login_failed_cls('deepseek_desktop_missing'), and wait until dsh
    `command` is signed in."""
    if not launch_desktop_app("com.deepseek.dsh", Path("Programs") / "DeepSeek Harness" / "DeepSeek Harness.exe"):
        raise login_failed_cls("deepseek_desktop_missing")
    deadline = time.monotonic() + timeout
    while not signed_in(command):
        if cancel.wait(5) or time.monotonic() >= deadline:
            raise login_failed_cls("login_timeout")
