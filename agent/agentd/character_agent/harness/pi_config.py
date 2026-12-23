"""Pi SDK configuration. Provider credentials only cross the private pipe."""
from dataclasses import dataclass, field
import os
from pathlib import Path
import shutil

from infra.platform import NODE_EXE, PROGRAM_DIR_VARS, child_environment, make_private_dir
from infra.urls import is_loopback
from models.usage import UNPRICED_USD_PER_MTOK
from tool_gateway.policy import WINDOWS

from .transport import STARTUP_TIMEOUT, TOOL_TIMEOUT, HarnessConfig


def resolve_pi_runtime(site=None):
    """(Node executable, npm root): the packaged harness.pi site, else a source checkout's isolated .local tree with the
    system Node; ("", "") when neither is there."""
    if site is not None:
        root = Path(site).resolve()
        return str(root / "node" / NODE_EXE), str(root / "pi-runtime")
    for parent in Path(__file__).resolve().parents:
        if (parent / "agent" / "agentd").is_dir() and (parent / ".local" / "pi-runtime" / "node_modules").is_dir():
            return shutil.which("node") or "", str(parent / ".local" / "pi-runtime")
    return "", ""


@dataclass(frozen=True)
class PiConfig(HarnessConfig):
    state_dir: str | Path
    provider: str
    model: str
    api_key: str = field(default="", repr=False)
    node: str = ""
    runtime_dir: str = ""
    # existing_login, like api_key: the key of the connection Agentic Complex holds.
    auth_source: str = "api_key"
    base_url: str | None = None
    api: str | None = None
    supports_images: bool = False
    effort: str | None = None
    # The custom endpoint's model: output budget per call, context window, and whether it thinks.
    max_output_tokens: int = 4096
    context_window: int = 128000
    reasoning: bool = False
    max_turns: int = 80
    max_budget_usd: float = 10.0
    # USD per million {input, output} tokens a model without catalog prices spends toward max_budget_usd.
    unpriced_usd_per_mtok: dict = field(default_factory=lambda: dict(UNPRICED_USD_PER_MTOK))
    startup_timeout: float = STARTUP_TIMEOUT
    tool_timeout: float = TOOL_TIMEOUT
    # Pi's own tools work in workspace_dir; native_tools False keeps them off (semantic work).
    workspace_dir: str | None = None
    native_tools: bool = False
    # An approval card before each bash, powershell, write and edit call; a refusal or timeout blocks the call.
    tool_approval: bool = True
    permission_timeout: float = WINDOWS["exact_call"]
    # With native_tools: the user's own Pi agent directory (its mcp.json) and the Skill directories Pi reads.
    user_agent_dir: str | None = None
    skill_dirs: tuple = ()
    # False: a failed model call is not retried (the connection test reports the first failure).
    retry: bool = True

    def __post_init__(self):
        if self.auth_source == "none" and not (self.base_url and is_loopback(self.base_url)):
            raise ValueError("unauthenticated_provider_requires_loopback")
        if self.auth_source == "existing_login" and self.base_url:
            raise ValueError("native_login_requires_native_provider")

    def wire(self):
        return {**super().wire(), "thinking_level": self.effort or "off"}


def user_pi_dirs():
    """The user's own Pi agent directory, found as Pi finds it, and the Skill directories Pi reads for that user."""
    agent = Path(os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi" / "agent").expanduser().resolve()
    return str(agent), (str(agent / "skills"), str(Path.home() / ".agents" / "skills"))


def pi_runner_environment(state_dir):
    root = Path(state_dir).resolve()
    for child in (root, root / "home", root / "agent", root / "workspace", root / "tmp"):
        make_private_dir(child)
    env = {**child_environment(root / "tmp"), "HOME": str(root / "home"), "LANG": "en_US.UTF-8",
           "PI_CODING_AGENT_DIR": str(root / "agent"), "PI_OFFLINE": "1", "DO_NOT_TRACK": "1", "NO_COLOR": "1"}
    # Pi's own tools run the user's programs; on Windows it looks for Git Bash and PowerShell under ProgramFiles.
    if os.environ.get("PATH"):
        env["PATH"] = os.environ["PATH"]
    env.update({key: os.environ[key] for key in PROGRAM_DIR_VARS if os.environ.get(key)})
    for key in ("SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"):
        if os.environ.get(key):
            env[key] = os.environ[key]
    proxies = {key: os.environ[key] for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY")
               for key in (name, name.lower()) if os.environ.get(key)}
    if proxies:
        # Node's fetch reads the proxy variables only with this set.
        env.update(proxies, NODE_USE_ENV_PROXY="1")
    # Chat to a compatible model on this machine never goes through a proxy. Node reads no_proxy before NO_PROXY.
    bypass = ",".join(filter(None, (os.environ.get("no_proxy") or os.environ.get("NO_PROXY"), "localhost,127.0.0.1,::1")))
    env.update(NO_PROXY=bypass, no_proxy=bypass)
    return env
