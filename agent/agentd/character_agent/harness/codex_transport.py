"""Local Codex backend behind the shared product-facing stream contract."""
from dataclasses import dataclass, field
from pathlib import Path
import sys

from infra.urls import api_url_problem
from .transport import STARTUP_TIMEOUT, TOOL_TIMEOUT, ManagedClaudeSession, check_cli_path, check_local_config

@dataclass(frozen=True)
class CodexConfig:
    state_dir: str | Path
    model: str
    api_key: str = field(default="", repr=False)
    python: str = sys.executable
    cli_path: str | None = None
    startup_timeout: float = STARTUP_TIMEOUT
    tool_timeout: float = TOOL_TIMEOUT
    persist_session: bool = False
    base_url: str = "https://api.openai.com/v1"
    auth_mode: str = "api_key"
    # product_login: Agentic Complex's own profile directory of the CLI; None with the other auth modes.
    native_home: str | None = None
    runtime_source: str = "local"
    effort: str | None = None
    backend: str = field(default="codex", init=False)
    # The directory the harness's own tools work in; native_tools False: the harness offers none of them.
    workspace_dir: str = field(kw_only=True)
    native_tools: bool = field(kw_only=True)

    def validate(self, require_key=True):
        check_local_config(self, self.startup_timeout, self.tool_timeout)
        if self.auth_mode not in ("api_key", "existing_login", "product_login"):
            raise ValueError("unsupported_auth_source")
        if require_key and self.auth_mode == "api_key" and (not isinstance(self.api_key, str) or not self.api_key.strip()):
            raise ValueError("credentials_missing")
        if not self.model.strip():
            raise ValueError("invalid_model")
        if api_url_problem(self.base_url):
            raise ValueError("invalid_api_url")
        check_cli_path(self.cli_path)
        if self.auth_mode != "api_key" and self.base_url != "https://api.openai.com/v1":
            raise ValueError("native_login_requires_native_provider")
        if self.persist_session:
            raise ValueError("codex_native_session_persistence_not_supported")
        return self

    def wire(self):
        self.validate(require_key=False)
        return {"state_dir": str(Path(self.state_dir).resolve()), "model": self.model,
                "api_key": self.api_key, "cli_path": self.cli_path,
                "tool_timeout": self.tool_timeout, "persist_session": False,
                "base_url": self.base_url, "auth_mode": self.auth_mode, "runtime_source": self.runtime_source,
                "effort": self.effort, "workspace_dir": self.workspace_dir, "native_tools": self.native_tools}

    def public(self):
        return {"backend": self.backend, "runtime_source": self.runtime_source, "auth_mode": self.auth_mode,
                "model": self.model, "has_key": bool(self.api_key), "persist_session": False,
                "protocol": "app-server-stdio", "experimental": True, "cost_limit_supported": False}


class ManagedCodexSession(ManagedClaudeSession):
    def __init__(self, config: CodexConfig, tool_definitions=None, tool_handler=None, permission_handler=None, *,
                 runner_path=None):
        super().__init__(config, tool_definitions, tool_handler, permission_handler,
                         runner_path=runner_path or Path(__file__).with_name("codex_runner.py"))
