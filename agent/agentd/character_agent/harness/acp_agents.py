import asyncio
import contextlib
import functools
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from infra.platform import agent_cli_dirs
from . import deepseek
from .acp_runner import INITIALIZE, AcpAgent
from .claude_runner import CLAUDE_TOOL_ENV
from .stdio import RpcError, RunnerFailure, on_loop, refuse
from .transport import without_own_env

_native, _managers = agent_cli_dirs()
SEARCH_DIRS = (*(str(directory) for directory, _ in _managers + _native), "~/.npm-global/bin", "~/.bun/bin", "~/.cargo/bin",
               "~/.opencode/bin", deepseek.SEARCH_DIR)

LOCAL_COMMANDS = {
    "amp-acp": ("amp-acp", []),
    # Local only: the registry entry is a binary archive, which is never launched from here.
    "antigravity-acp": ("agy", ["acp"]),
    "auggie": ("auggie", ["--acp"]),
    "autohand": ("autohand", ["--acp"]),
    "bob": ("bob", ["acp"]),
    "claude-acp": ("claude-agent-acp", []),
    "cline": ("cline", ["--acp"]),
    "codebuddy-code": ("codebuddy", ["--acp"]),
    "codex-acp": ("codex-acp", []),
    "cortex-code": ("cortex", ["acp", "serve"]),
    "corust-agent": ("corust-agent-acp", []),
    "crow-cli": ("crow-cli", ["acp"]),
    "cursor": ("cursor-agent", ["acp"]),
    "deepagents": ("deepagents-acp", []),
    "deepseek-harness": ("dsh", ["--profile", "acp", "--patch", str(deepseek.DSH_PATCH)]),
    "devin": ("devin", ["acp"]),
    "dimcode": ("dimcode", ["acp"]),
    "dirac": ("dirac", ["--acp"]),
    "factory-droid": ("droid", ["exec", "--output-format", "acp-daemon"]),
    "fast-agent": ("fast-agent-acp", ["-x"]),
    "github-copilot": ("copilot-language-server", ["--acp"]),
    "github-copilot-cli": ("copilot", ["--acp"]),
    "glm-acp-agent": ("glm-acp-agent", []),
    "goose": ("goose", ["acp"]),
    "grok-build": ("grok", ["agent", "stdio"]),
    "harn": ("harn", ["serve", "acp"]),
    "junie": ("junie", ["--acp=true"]),
    "kilo": ("kilo", ["acp"]),
    "kimchi": ("kimchi", ["--mode", "acp"]),
    "kimi": ("kimi", ["acp"]),
    "kimi-code": ("kimi-code", ["acp"]),
    "kiro": ("kiro-cli", ["acp", "--agent-engine=v3"]),
    "minimax-code": ("mcode", ["acp"]),
    "minion-code": ("minion-code", ["acp"]),
    "mistral-vibe": ("vibe-acp", []),
    "muse-code": ("muse", ["acp"]),
    "nova": ("nova", ["acp"]),
    "opencode": ("opencode", ["acp"]),
    "pi-acp": ("pi-acp", []),
    "qoder": ("qodercli", ["--acp"]),
    "qwen-code": ("qwen", ["--acp"]),
    "sigit": ("sigit", []),
    "stakpak": ("stakpak", ["acp"]),
    "vtcode": ("vtcode", ["acp"]),
}

NATIVE_BACKENDS = {"claude-acp": "claude", "codex-acp": "codex"}

NATIVE_WEB = {"claude-acp": frozenset({"search", "fetch"})}

INSTALLERS = {"npx": ("npm", ["install", "-g"]), "uvx": ("uv", ["tool", "install"])}

# What keeps a background semantic task from the agent's own tools and the user's own configuration.
LOCKS = {
    # tools []: none of Claude Code's own tools; default mode runs its read-only ones without a permission request.
    "claude-acp": {"session_meta": {"claudeCode": {"options": {"settingSources": [], "tools": []}}}, "mode": "default"},
    # OpenCode names MCP tools `<server>_<tool>`; acp_runner names Agentic Complex's server `agentic_complex`.
    "opencode": {"env": {"OPENCODE_CONFIG_CONTENT": json.dumps({"permission": {"*": "deny", "agentic_complex_*": "allow"}})}},
}


def lockable(agent_id):
    """Whether its own tools can be kept off, which work nobody watches needs."""
    return agent_id in LOCKS or agent_id == deepseek.AGENT_ID


def launch(agent, native_tools):
    env = {**({**profile_env(), **CLAUDE_TOOL_ENV} if agent["id"] == "claude-acp" else {}), **agent.get("env", {})}
    if native_tools:
        return agent["command"], env, None, None
    lock = LOCKS.get(agent["id"], {})
    command = deepseek.lock_command(agent["command"])
    return command, {**env, **lock.get("env", {})}, lock.get("session_meta"), lock.get("mode")


@functools.cache
def registry():
    return json.loads(Path(__file__).with_name("acp_registry.json").read_text(encoding="utf-8"))


def search_path():
    paths = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    return os.pathsep.join(os.path.expanduser(p) for p in (*paths, *SEARCH_DIRS))


def _which(name, path):
    found = shutil.which(name, path=path)
    return os.path.abspath(found) if found else None


def profile_env():
    claude = _which("claude", search_path())
    return {"CLAUDE_CODE_EXECUTABLE": claude} if claude else {}


def acp_child_env(extra=None):
    """agentd's own AGENTD_* and AAC_* variables stay out."""
    return {**without_own_env(), "PATH": search_path(), **profile_env(), **(extra or {})}


def registry_env(distribution):
    for spec in (distribution.get("npx"), distribution.get("uvx"), (distribution.get("binary") or {}).get("darwin-aarch64")):
        if spec and spec.get("env"):
            return dict(spec["env"])
    return {}


def find_local(ids=LOCAL_COMMANDS):
    path = search_path()
    agents = {agent["id"]: agent for agent in registry()["agents"]}
    found = []
    for agent_id in ids:
        command, args = LOCAL_COMMANDS.get(agent_id, ("", []))
        executable = _which(command, path)
        if executable:
            row = {"id": agent_id, "name": agents[agent_id]["name"], "command": [executable, *args], "source": "local"}
            env = registry_env(agents[agent_id]["distribution"])
            found.append({**row, "env": env} if env else row)
    return found


def launchable():
    path = search_path()
    runners = {source: _which(source, path) for source in ("npx", "uvx")}
    entries = []
    for agent in registry()["agents"]:
        for source, prefix in (("npx", ["-y"]), ("uvx", [])):
            spec = agent["distribution"].get(source)
            if spec and runners[source]:
                entries.append({"id": agent["id"], "name": agent["name"], "source": source,
                                "command": [runners[source], *prefix, spec["package"], *(spec.get("args") or [])],
                                "env": dict(spec.get("env") or {})})
                break
    return entries


def install(agent_id):
    agent = next((a for a in registry()["agents"] if a["id"] == agent_id), None)
    if agent is None:
        raise ValueError("invalid_acp_agent")
    source = next((s for s in INSTALLERS if s in agent["distribution"]), None)
    if source is None:
        raise ValueError("acp_install_unsupported")
    installer, args = INSTALLERS[source]
    executable = _which(installer, search_path())
    if executable is None:
        raise ValueError("acp_installer_missing")
    command = [executable, *args, agent["distribution"][source]["package"]]
    try:
        done = subprocess.run(command, env=acp_child_env(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, timeout=300)
        code, output = done.returncode, done.stdout
    except subprocess.TimeoutExpired as error:
        code, output = None, error.output or b""
    return {"ok": code == 0, "agent_id": agent_id, "command": command, "exit": code,
            "output_tail": output.decode("utf-8", "replace")[-4000:]}


@contextlib.asynccontextmanager
async def initialized_agent(command, env, timeout, prefix):
    with tempfile.TemporaryDirectory(prefix=prefix, ignore_cleanup_errors=True) as cwd:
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
