"""ToolGateway: one per CharacterAgentController; its policy, effect ledger, desktop leases and decision reporter."""
from contextlib import contextmanager
from dataclasses import dataclass

from tool_gateway.desktop import DesktopLeases
from tool_gateway.ledger import EffectLedger
from tool_gateway.policy import POLICY


@dataclass(frozen=True)
class SessionKey:
    run_id: str
    conversation_id: str | None

    @property
    def native_session(self):
        return "character:" + (self.conversation_id or self.run_id)


class ToolGateway:
    def __init__(self, run_store, *, computer_control=lambda: None, egress=lambda: None,
                 report=lambda kind, attrs, key: None, user_input=lambda: None):
        """computer_control() and egress() are read at call time."""
        self.policy, self.ledger, self.report = POLICY, EffectLedger(run_store), report
        self.desktop = DesktopLeases(computer_control, egress, report, user_input=user_input)

    @contextmanager
    def session(self, key):
        self.desktop.enter(key)
        try:
            yield
        finally:
            self.desktop.release(key.run_id, "run_end")

    def verdict(self, run_id, tool, verdict):
        self.report("tool.verdict", verdict.attrs(tool), run_id)
