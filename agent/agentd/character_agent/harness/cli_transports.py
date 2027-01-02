from contextlib import contextmanager
from dataclasses import KW_ONLY, dataclass, field
from pathlib import Path

from .acp_agents import search_path
from .acp_runner import AcpRunner
from .claude_runner import ClaudeRunner, key_env
from .codex_runner import CodexRunner
from .transport import STARTUP_TIMEOUT, HarnessConfig, HarnessError, ManagedRunnerSession


@dataclass(frozen=True)
class LocalConfig(HarnessConfig):
    state_dir: str | Path
    # Empty: the kernel's own model.
    model: str
    api_key: str = field(default="", repr=False)
    _: KW_ONLY
    startup_timeout: float = STARTUP_TIMEOUT
    auth_mode: str = "existing_login"
    native_home: str | None = None
    effort: str | None = None
    web_access: str = "off"
    workspace_dir: str
    native_tools: bool
    # settings.APPROVAL_MODES, for the engine's own tools
    approval_mode: str = "auto"


@dataclass(frozen=True)
class ClaudeConfig(LocalConfig):
    backend = "claude"
    _: KW_ONLY
    cli_path: str
    # claude_runner.key_settings on an API key; None on a sign-in.
    settings: dict | None = None
    # JSON Schema of the final answer; None: text.
    output_schema: dict | None = None
    # What of the prompt comes again and is worth its price in the provider's cache, one of claude_runner.CACHE_ENV.
    cache: str = "all"
    # A task, not a chat: a run lasts until none of its sub-agents works, and answers with what the CLI says last.
    awaits_agents: bool = False


class EngineSession(ManagedRunnerSession):
    RUNNER = None

    def _open(self, env):
        return self.RUNNER(self.config.wire(), env)


class ManagedClaudeCodeSession(EngineSession):
    RUNNER = ClaudeRunner

    def _environment(self):
        env = super()._environment()
        return key_env(env) if self.config.settings else env


@dataclass(frozen=True)
class CodexConfig(LocalConfig):
    backend = "codex"
    _: KW_ONLY
    cli_path: str
    base_url: str = "https://api.openai.com/v1"
    auth_mode: str = "api_key"
    # One of the model's service tiers; None: the account's own.
    service_tier: str | None = None
    # None: what the user's own configuration names.
    model_provider: str | None = None
    # What every run's app-server shares; None: state_dir.
    shared_dir: str | None = None
    # Whether its instructions mostly come again within half an hour, so that a call that has the provider keep them pays off.
    warms: bool = False
    # As in ClaudeConfig.
    output_schema: dict | None = None
    awaits_agents: bool = False


class ManagedCodexSession(EngineSession):
    RUNNER = CodexRunner


@dataclass(frozen=True)
class AcpConfig(LocalConfig):
    _: KW_ONLY
    agent_command: list
    agent_env: dict = field(default_factory=dict, repr=False)

    def wire(self):
        # agentd's PATH plus the usual install directories; `#!/usr/bin/env node` agents need them.
        return {**super().wire(), "agent_env": {"PATH": search_path(), **self.agent_env}}


class ManagedAcpSession(EngineSession):
    RUNNER = AcpRunner

    def on_auth(self, ok):
        pass

    @contextmanager
    def _sign_in_seen(self):
        try:
            yield
        except HarnessError as error:
            if error.code == "acp_auth_required":
                self.on_auth(False)
                self.close()
            raise

    def _ensure(self, *args, **kwargs):
        ready = super()._ensure(*args, **kwargs)
        self.on_auth(True)
        return ready

    def prewarm(self, *args):
        with self._sign_in_seen():
            super().prewarm(*args)

    def takes_pictures(self, *args, **kwargs):
        with self._sign_in_seen():
            return super().takes_pictures(*args, **kwargs)

    def stream(self, *args, **kwargs):
        with self._sign_in_seen():
            yield from super().stream(*args, **kwargs)
