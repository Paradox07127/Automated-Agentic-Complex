from contextlib import contextmanager
from dataclasses import dataclass

from tool_gateway.desktop import DesktopLeases
from tool_gateway.ledger import EffectLedger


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
        self.ledger, self.report = EffectLedger(run_store), report
        self.desktop = DesktopLeases(computer_control, egress, report, user_input=user_input)

    @contextmanager
    def session(self, key):
        self.desktop.enter(key)
        try:
            yield
        finally:
            self.desktop.release(key.run_id, "run_end")
