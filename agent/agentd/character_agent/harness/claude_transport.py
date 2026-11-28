"""The local Claude Code CLI behind the shared product-facing stream contract."""
from dataclasses import dataclass, field
from pathlib import Path
import sys

from .transport import STARTUP_TIMEOUT, TOOL_TIMEOUT, ManagedClaudeSession, check_cli_path, check_local_config


@dataclass(frozen=True)
class ClaudeConfig:
    state_dir: str | Path
    # Empty: the CLI's own model.
    model: str
    api_key: str = field(default="", repr=False)
    python: str = sys.executable
    cli_path: str | None = None
    startup_timeout: float = STARTUP_TIMEOUT
    tool_timeout: float = TOOL_TIMEOUT
    persist_session: bool = False
    # The CLI owns its login.
    auth_mode: str = "existing_login"
    # product_login: Agentic Complex's own profile directory of the CLI; None with the other auth modes.
    native_home: str | None = None
    runtime_source: str = "local"
    effort: str | None = None
    backend: str = field(default="claude", init=False)
    # The directory the harness's own tools work in; native_tools False: the harness offers none of them.
    workspace_dir: str = field(kw_only=True)
    native_tools: bool = field(kw_only=True)

    def validate(self, require_key=True):
        check_local_config(self, self.startup_timeout, self.tool_timeout)
        if self.auth_mode not in ("existing_login", "product_login"):
            raise ValueError("unsupported_auth_source")
        check_cli_path(self.cli_path)
        if self.persist_session:
            raise ValueError("claude_native_session_persistence_not_supported")
        return self

    def wire(self):
        self.validate(require_key=False)
        return {"state_dir": str(Path(self.state_dir).resolve()), "model": self.model, "cli_path": self.cli_path,
                "tool_timeout": self.tool_timeout, "effort": self.effort, "workspace_dir": self.workspace_dir,
                "native_tools": self.native_tools}

    def public(self):
        return {"backend": self.backend, "runtime_source": self.runtime_source, "auth_mode": self.auth_mode,
                "model": self.model, "protocol": "claude-stream-json", "cost_limit_supported": False}


class ManagedClaudeCodeSession(ManagedClaudeSession):
    def __init__(self, config: ClaudeConfig, tool_definitions=None, tool_handler=None, permission_handler=None, *,
                 runner_path=None):
        super().__init__(config, tool_definitions, tool_handler, permission_handler,
                         runner_path=runner_path or Path(__file__).with_name("claude_runner.py"))
