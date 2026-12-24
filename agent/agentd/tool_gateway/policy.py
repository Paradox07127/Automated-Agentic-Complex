from dataclasses import dataclass
import math

from sessions.danger import classify

UNTIL_ANSWERED = math.inf  # the window of a card of her own work


@dataclass(frozen=True)
class Verdict:
    method: str
    dangerous: bool = False
    rule: str | None = None
    reason: str = ""

    def attrs(self, tool):
        return {"tool": tool, "method": self.method, "dangerous": self.dangerous, "rule": self.rule,
                "reason": self.reason}


class ApprovalPolicy:
    def danger(self, tool, targets, cwd=None):
        for target in targets:
            judged = classify(tool, target, cwd)
            if judged["dangerous"]:
                return True, judged["rule"]
        return False, None

    def card(self, kind, tool, targets, *, cwd=None, judged=None):
        dangerous, rule = judged or (self.danger(tool, targets, cwd) if kind == "tool" else (False, None))
        return Verdict("card", dangerous, rule,
                       reason="dispatch" if kind != "tool" else "dangerous" if dangerous else "ordinary")

    def desktop_elicitation(self, mode, native_status):
        if mode == "workspace_write" and native_status.get("enabled") is True:
            return Verdict("native_panel", reason="computer_use_on")
        return Verdict("card", reason="computer_use_off")


POLICY = ApprovalPolicy()
