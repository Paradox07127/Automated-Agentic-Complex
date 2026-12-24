from contextlib import contextmanager

from tool_gateway.desktop import DesktopLeases
from tool_gateway.ledger import EffectLedger


class ToolGateway:
    def __init__(self, run_store, *, computer_control=lambda: None, egress=lambda: None,
                 report=lambda kind, attrs, key: None, user_input=lambda: None):
        self.ledger, self.report = EffectLedger(run_store), report
        self.desktop = DesktopLeases(computer_control, egress, report, self.ledger, user_input=user_input)

    @contextmanager
    def session(self, run_id, started_at=None):
        """started_at: Unix milliseconds of the user's line: a Stop pressed since holds the run."""
        self.desktop.enter(run_id, started_at)
        try:
            yield
        finally:
            self.desktop.release(run_id, "run_end")
