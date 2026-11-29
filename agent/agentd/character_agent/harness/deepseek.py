"""DeepSeek Harness (dsh) discovery, patch, readiness, and desktop sign-in helpers."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from fsutil import atomic_write_json

from .acp_runner import CLIENT_CAPABILITIES, AcpAgent, AcpError, RunnerFailure
from .transport import without_own_env

AGENT_ID = "deepseek-harness"
# The dsh that the DeepSeek desktop client ships, for when the CLI is not installed.
SEARCH_DIR = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin"
# Turns off DeepSeek Harness's session-log upload; the locked patch also turns off its own tools, so its model sees
# only Endfield's MCP tools. JSON, which dsh reads as YAML, because the app bundle ships only .py/.json/... files from agentd.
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
    """Local-kernel discovery entry for DeepSeek Harness when its desktop client is signed in."""
    dsh = next((a for a in local_agents if a["id"] == AGENT_ID), None)
    if dsh and signed_in_fn(account_command(dsh)):
        return {"backend": "acp", "acp_agent": dsh["id"], "name": dsh["name"], "version": None}
    return None


def _default_env():
    search = os.pathsep.join(
        os.path.expanduser(p) for p in [x for x in os.environ.get("PATH", "").split(os.pathsep) if x]
        + ["/opt/homebrew/bin", "/usr/local/bin", "~/.local/bin", "~/.npm-global/bin", "~/.bun/bin", "~/.cargo/bin",
           SEARCH_DIR])
    return {**without_own_env(), "PATH": search}


async def _account_models(command, timeout, *, agent_cls=AcpAgent, env_fn=None):
    async def no_requests(_method, _params):
        return None

    env = env_fn() if env_fn is not None else _default_env()
    with tempfile.TemporaryDirectory(prefix="efacp-probe-") as cwd:
        agent = agent_cls(command, env, cwd, no_requests, lambda *_: None, lambda _code: None)
        try:
            await agent.start()
            await agent.request("initialize", {"protocolVersion": 1, "clientCapabilities": CLIENT_CAPABILITIES,
                "clientInfo": {"name": "endfield_personal_agent", "version": "1"}}, timeout=timeout)
            session = await agent.request("session/new", {"cwd": cwd, "mcpServers": []}, timeout=timeout)
            return [option["value"] for config in session.get("configOptions") or [] if config.get("id") == "model"
                    for group in config.get("options") or [] if group.get("group") == "deepseek-account"
                    for option in group.get("options") or []]
        except (RunnerFailure, AcpError):
            return []
        finally:
            await agent.disconnect()


def signed_in(command, timeout=20, *, agent_cls=AcpAgent, env_fn=None):
    """Whether dsh `command` (DSH_ACCOUNT_PATCH applied) has a DeepSeek account signed in. Signed out, the account route
    lists only the model the patch selects; signed in, it lists the account's own models besides it."""
    selected = json.dumps(["deepseek-account", json.loads(DSH_ACCOUNT_PATCH.read_text(encoding="utf-8"))[0]["config"]["model"]],
                          separators=(",", ":"))
    return any(value != selected for value in asyncio.run(_account_models(list(command), timeout, agent_cls=agent_cls, env_fn=env_fn)))


def open_desktop_client(login_failed_cls, *, run=subprocess.run):
    """Launch the DeepSeek desktop client or raise login_failed_cls('deepseek_desktop_missing')."""
    if sys.platform == "win32":
        client = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "DeepSeek Harness" / "DeepSeek Harness.exe"
        if not client.is_file():
            raise login_failed_cls("deepseek_desktop_missing")
        os.startfile(client)
    elif run(["open", "-b", "com.deepseek.dsh"], capture_output=True, timeout=30).returncode != 0:
        raise login_failed_cls("deepseek_desktop_missing")


def wait_for_desktop_login(command, cancel, is_signed_in, login_failed_cls, *, poll_interval=DEEPSEEK_POLL, timeout=300,
                           run=subprocess.run):
    """Open the DeepSeek desktop client and wait until `is_signed_in(command)` reports signed in."""
    open_desktop_client(login_failed_cls, run=run)
    deadline = time.monotonic() + timeout
    while not is_signed_in(command):
        if cancel.wait(poll_interval) or time.monotonic() >= deadline:
            raise login_failed_cls("login_timeout")
