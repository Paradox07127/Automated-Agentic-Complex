import asyncio
import contextlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile

from infra.platform import acp_search_dirs
from . import deepseek
from .acp_runner import INITIALIZE, AcpAgent
from .stdio import RpcError, RunnerFailure, on_loop, refuse
from .transport import without_own_env

# id -> (display name, command, arguments, environment)
LOCAL_COMMANDS = {
    "amp-acp": ("Amp", "amp-acp", [], {}),
    "antigravity-acp": ("Google Antigravity", "agy", ["acp"], {}),
    "auggie": ("Auggie CLI", "auggie", ["--acp"], {"AUGMENT_DISABLE_AUTO_UPDATE": "1"}),
    "autohand": ("Autohand Code", "autohand", ["--acp"], {}),
    "bob": ("Bob", "bob", ["acp"], {}),
    "cline": ("Cline", "cline", ["--acp"], {}),
    "codebuddy-code": ("Codebuddy Code", "codebuddy", ["--acp"], {}),
    "cortex-code": ("Cortex Code", "cortex", ["acp", "serve"], {}),
    "corust-agent": ("Corust Agent", "corust-agent-acp", [], {}),
    "crow-cli": ("crow-cli", "crow-cli", ["acp"], {}),
    "cursor": ("Cursor", "cursor-agent", ["acp"], {}),
    "deepagents": ("DeepAgents", "deepagents-acp", [], {}),
    "deepseek-harness": ("DeepSeek Harness", "dsh", ["--profile", "acp", "--patch", str(deepseek.DSH_PATCH)], {}),
    "devin": ("Devin", "devin", ["acp"], {}),
    "dimcode": ("DimCode", "dimcode", ["acp"], {}),
    "dirac": ("Dirac", "dirac", ["--acp"], {}),
    "factory-droid": ("Factory Droid", "droid", ["exec", "--output-format", "acp-daemon"],
                      {"DROID_DISABLE_AUTO_UPDATE": "true", "FACTORY_DROID_AUTO_UPDATE_ENABLED": "false"}),
    "fast-agent": ("fast-agent", "fast-agent-acp", ["-x"], {"FAST_AGENT_MODEL": "codexplan"}),
    "github-copilot": ("GitHub Copilot", "copilot-language-server", ["--acp"], {}),
    "github-copilot-cli": ("GitHub Copilot", "copilot", ["--acp"], {}),
    "glm-acp-agent": ("GLM Agent", "glm-acp-agent", [], {}),
    "goose": ("goose", "goose", ["acp"], {}),
    "grok-build": ("Grok Build", "grok", ["agent", "stdio"], {}),
    "harn": ("Harn", "harn", ["serve", "acp"], {}),
    "junie": ("Junie", "junie", ["--acp=true"], {}),
    "kilo": ("Kilo", "kilo", ["acp"], {}),
    "kimchi": ("Kimchi", "kimchi", ["--mode", "acp"], {}),
    "kimi": ("Kimi Code", "kimi", ["acp"], {}),
    "kiro": ("Kiro CLI", "kiro-cli", ["acp", "--agent-engine=v3"], {}),
    "minimax-code": ("MiniMax Code", "mcode", ["acp"], {}),
    "minion-code": ("Minion Code", "minion-code", ["acp"], {}),
    "mistral-vibe": ("Mistral Vibe", "vibe-acp", [], {}),
    "muse-code": ("Muse Code", "muse", ["acp"], {"MUSE_EXPERIMENTAL_ACP": "on"}),
    "nova": ("Nova", "nova", ["acp"], {}),
    "opencode": ("OpenCode", "opencode", ["acp"], {}),
    "pi-acp": ("pi ACP", "pi-acp", [], {}),
    "qoder": ("Qoder CLI", "qodercli", ["--acp"], {}),
    "qwen-code": ("Qwen Code", "qwen", ["--acp"], {}),
    "sigit": ("siGit Code", "sigit", [], {}),
    "stakpak": ("Stakpak", "stakpak", ["acp"], {}),
    "vtcode": ("VT Code", "vtcode", ["acp"], {"VT_ACP_ENABLED": "1", "VT_ACP_ZED_ENABLED": "1"}),
}

# The environment that keeps a background semantic task from the agent's own tools and the user's own configuration.
LOCKS = {
    # OpenCode names MCP tools `<server>_<tool>`; acp_runner names Agentic Complex's server `agentic_complex`.
    "opencode": {"OPENCODE_CONFIG_CONTENT": json.dumps({"permission": {"*": "deny", "agentic_complex_*": "allow"}}), "OPENCODE_DB": ":memory:"},
}


def lockable(agent_id):
    """Whether its own tools can be kept off, which work nobody watches needs."""
    return agent_id in LOCKS or agent_id == deepseek.AGENT_ID


def launch(agent, native_tools):
    if native_tools:
        return agent["command"], agent["env"]
    return deepseek.lock_command(agent["command"]), {**agent["env"], **LOCKS.get(agent["id"], {})}


def search_path():
    paths = [os.path.expanduser(p) for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    return os.pathsep.join(dict.fromkeys((*paths, *acp_search_dirs())))


def acp_child_env(extra=None):
    """agentd's own AGENTD_* and AAC_* variables stay out."""
    return {**without_own_env(), "PATH": search_path(), **(extra or {})}


def opencode_store():
    """The environment that keeps OpenCode's sessions, with the pictures in them, out of its database. That also holds a sign-in to
    its console, with the models of a team: a user who has one keeps the database, and the sessions in it."""
    path = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "opencode/opencode.db"
    if path.exists():
        try:
            with contextlib.closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
                if db.execute("SELECT 1 FROM account").fetchone():
                    return {}
        except sqlite3.OperationalError:  # one from before OpenCode had a console
            pass
    return {"OPENCODE_DB": ":memory:"}


def find_local(only=None):
    path, found = search_path(), []
    for agent_id, (name, command, args, env) in LOCAL_COMMANDS.items():
        if only is not None and agent_id != only:
            continue
        if executable := shutil.which(command, path=path):
            found.append({"id": agent_id, "name": name, "command": [os.path.abspath(executable), *args],
                          "env": {**env, **opencode_store()} if agent_id == "opencode" else env})
    return found


@contextlib.asynccontextmanager
async def initialized_agent(command, env, timeout, prefix):
    with tempfile.TemporaryDirectory(prefix=prefix, ignore_cleanup_errors=True) as cwd:
        if deepseek.runs(command):
            command = deepseek.keep_in(command, cwd)
        agent = AcpAgent(command, acp_child_env(env), cwd, refuse, lambda *_: None, lambda _code: None)
        try:
            await agent.start()
            yield agent, await agent.request("initialize", INITIALIZE, timeout=timeout)
        finally:
            await agent.disconnect()


async def _probe(command, env, timeout):
    try:
        async with initialized_agent(command, env, timeout, ".agentic-complex-acp-probe-") as (_, init):
            ok = init.get("protocolVersion") == 1
            return {"ok": ok, "agent_info": init.get("agentInfo"), "auth_methods": init.get("authMethods", []),
                    "capabilities": init.get("agentCapabilities"),
                    "error": None if ok else "acp_protocol_version_unsupported"}
    except RunnerFailure as error:
        return {"ok": False, "agent_info": None, "auth_methods": [], "capabilities": None, "error": str(error)}


def probe(command, env=None, timeout=10):
    return on_loop(_probe(command, env, timeout)).result()


async def _auth_call(command, env, method, params, timeout, cancel):
    """Initialize, then send `method` (authenticate or logout): None when done, else why not: the agent's own message,
    or "" when it cannot do it, gives no message or `cancel` is set first."""
    try:
        async with initialized_agent(command, env, 10, ".agentic-complex-acp-auth-") as (agent, init):
            if method == "logout" and "logout" not in ((init.get("agentCapabilities") or {}).get("auth") or {}):
                return ""
            if cancel is not None and cancel.is_set():
                return ""
            call = asyncio.ensure_future(agent.request(method, params, timeout=timeout))
            while not call.done():
                await asyncio.wait({call}, timeout=0.5)
                if cancel is not None and cancel.is_set():
                    call.cancel()
                    return ""
            call.result()
            return None
    except RunnerFailure as error:
        return error.detail if isinstance(error, RpcError) else ""


def authenticate(command, env, method_id, timeout, cancel):
    """ACP authenticate with one of the agent's own (type "agent") methods; the agent opens the browser itself. None when
    signed in, else the agent's reason ("" without one)."""
    return on_loop(_auth_call(command, env, "authenticate", {"methodId": method_id}, timeout, cancel)).result()


def logout(command, env):
    return on_loop(_auth_call(command, env, "logout", {}, 30, None)).result() is None
