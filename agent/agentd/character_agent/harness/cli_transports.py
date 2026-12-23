from dataclasses import KW_ONLY, dataclass, field
from pathlib import Path
import sys

from .acp_agents import search_path
from .transport import STARTUP_TIMEOUT, HarnessConfig, HarnessError, ManagedRunnerSession


@dataclass(frozen=True)
class LocalConfig(HarnessConfig):
    state_dir: str | Path
    # Empty: the kernel's own model.
    model: str
    api_key: str = field(default="", repr=False)
    _: KW_ONLY
    python: str = sys.executable
    startup_timeout: float = STARTUP_TIMEOUT
    auth_mode: str = "existing_login"
    native_home: str | None = None
    effort: str | None = None
    web_access: str = "off"
    workspace_dir: str
    native_tools: bool


@dataclass(frozen=True)
class ClaudeConfig(LocalConfig):
    backend = "claude"
    _: KW_ONLY
    cli_path: str
    # JSON Schema of the final answer; None: text.
    output_schema: dict | None = None


class ManagedClaudeCodeSession(ManagedRunnerSession):
    RUNNER = Path(__file__).with_name("claude_runner.py")


@dataclass(frozen=True)
class CodexConfig(LocalConfig):
    backend = "codex"
    _: KW_ONLY
    cli_path: str
    base_url: str = "https://api.openai.com/v1"
    auth_mode: str = "api_key"
    # What every run's app-server shares; None: state_dir.
    shared_dir: str | None = None
    # As in ClaudeConfig.
    output_schema: dict | None = None


class ManagedCodexSession(ManagedRunnerSession):
    IDLE_SECONDS = 900
    RUNNER = Path(__file__).with_name("codex_runner.py")


@dataclass(frozen=True)
class AcpConfig(LocalConfig):
    _: KW_ONLY
    agent_command: list
    agent_env: dict = field(default_factory=dict, repr=False)
    session_meta: dict | None = None
    mode: str | None = None
    startup_timeout: float = 120.0

    def wire(self):
        # agentd's PATH plus the usual install directories; `#!/usr/bin/env node` agents need them.
        return {**super().wire(), "agent_env": {"PATH": search_path(), **self.agent_env}}


class ManagedAcpSession(ManagedRunnerSession):
    # The runner may spend 2 s on session/close and 1 s more waiting for the agent to exit.
    CLOSE_WAIT = 5
    RUNNER = Path(__file__).with_name("acp_runner.py")

    def on_auth(self, ok):
        pass

    def stream(self, *args, **kwargs):
        try:
            for event in super().stream(*args, **kwargs):
                if event["type"] == "ready":
                    self.on_auth(True)
                yield event
        except HarnessError as error:
            if error.code == "acp_auth_required":
                self.on_auth(False)
                self.close()
            raise
