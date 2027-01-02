import asyncio
import json
from pathlib import Path
import re
import time

from fsutil import atomic_write_json
from infra.platform import launch_desktop_app

from .stdio import RunnerFailure, on_loop

AGENT_ID = "deepseek-harness"
# JSON, which dsh reads as YAML: the app bundle ships only .py/.json/... files from agentd.
DSH_PATCH = Path(__file__).resolve().with_name("dsh-acp.patch.json")
DSH_LOCKED_PATCH = Path(__file__).resolve().with_name("dsh-acp-locked.patch.json")
DSH_ACCOUNT_PATCH = Path(__file__).resolve().with_name("dsh-acp-account.patch.json")
# ACP's kind of each tool of dsh's own that needs one: dsh calls them all "other".
TOOL_KINDS = {"bash": "execute", "pwsh": "execute", "read": "read", "write": "edit", "edit": "edit", "apply_patch": "edit"}
PATCHED = re.compile(r"^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$", re.MULTILINE)  # the files an apply_patch names


def account_command(command):
    return [*command, "--patch", str(DSH_ACCOUNT_PATCH)]


def lock_command(command):
    return [str(DSH_LOCKED_PATCH) if arg == str(DSH_PATCH) else arg for arg in command]


def runs(command):
    return str(DSH_PATCH) in command or str(DSH_LOCKED_PATCH) in command


def keep_in(command, folder):
    """The command with its conversations, their pictures and long tool results kept in folder. In ~/.dsh DeepSeek's own app would
    list them, and they would outlive what the user deletes here."""
    path = Path(folder) / "store.patch.json"
    atomic_write_json(path, [{"id": "session-persistence-jsonl", "config": {"root": str(Path(folder) / "sessions")}},
                             {"id": "attachment-local", "config": {"dshHome": str(folder)}},
                             {"id": "spill-local", "config": {"root": str(Path(folder) / "spill")}}])
    return [*command, "--patch", str(path)]


def described(call):
    """A tool_call of dsh with the kind and the files that its title and arguments name."""
    if call["title"] not in TOOL_KINDS:
        return call
    given = call["rawInput"] if isinstance(call["rawInput"], dict) else {}
    paths = [given["file_path"]] if "file_path" in given else PATCHED.findall(str(given.get("input")))
    return {**call, "kind": TOOL_KINDS[call["title"]], **({"locations": [{"path": path} for path in paths]} if paths else {})}


def credentials_patch(home_dir):
    """A key stored in ~/.dsh would otherwise outrank the DEEPSEEK_API_KEY the app passes."""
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
    state = "missing"
    if dsh:
        signed = signed_in(account_command(dsh["command"]))
        state = "unsupported" if signed is None else "ready" if signed else "signed_out"
    return {"backend": "acp", "acp_agent": AGENT_ID, "name": "DeepSeek Harness", "version": None, "state": state}


async def known_options(agent, session):
    """The options of a new session. dsh may answer session/new before it has read the account and then lists of its models only
    the one in use, which is also all a signed-out account has: so it is asked again, by setting what is set."""
    options = session["configOptions"]
    for wait in (0, .5):
        [model] = [option for option in options if option["id"] == "model"]
        current = model["currentValue"]
        if any(len(group["options"]) > 1 for group in model["options"] if current in [offered["value"] for offered in group["options"]]):
            break
        await asyncio.sleep(wait)
        options = (await agent.request("session/set_config_option", {
            "sessionId": session["sessionId"], "configId": "model", "value": current}, timeout=20))["configOptions"]
    return options


async def _account_models(command):
    # acp_agents imports this module.
    from .acp_agents import initialized_agent
    try:
        async with initialized_agent(command, None, 20, ".agentic-complex-acp-probe-") as (agent, _):
            session = await agent.request("session/new", {"cwd": agent.cwd, "mcpServers": []}, timeout=20)
            return [option["value"] for config in await known_options(agent, session) if config.get("id") == "model"
                    for group in config["options"] if group.get("group") == "deepseek-account"
                    for option in group["options"]]
    except (RunnerFailure, KeyError, TypeError, ValueError, AttributeError):
        return None


def signed_in(command):
    """Signed out, the account route lists only the model the patch selects."""
    selected = json.dumps(["deepseek-account", json.loads(DSH_ACCOUNT_PATCH.read_text(encoding="utf-8"))[0]["config"]["model"]],
                          separators=(",", ":"))
    models = on_loop(_account_models(command)).result()
    return None if models is None else any(value != selected for value in models)


def wait_for_desktop_login(command, cancel, login_failed_cls, timeout):
    if not launch_desktop_app("com.deepseek.dsh", Path("Programs") / "DeepSeek Harness" / "DeepSeek Harness.exe",
                              display_names=("DeepSeek Harness",), store_prefixes=("DeepSeek.", "com.deepseek.dsh")):
        raise login_failed_cls("deepseek_desktop_missing")
    deadline = time.monotonic() + timeout
    while not signed_in(command):
        if cancel.wait(5) or time.monotonic() >= deadline:
            raise login_failed_cls("login_timeout")
