from dataclasses import dataclass

from sessions.danger import classify

WINDOWS = {"dispatch": 600.0, "exact_call": 180.0}  # seconds; no hook is blocked on either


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

    def card(self, kind, tool, targets, *, cwd=None):
        dangerous, rule = self.danger(tool, targets, cwd) if kind == "tool" else (False, None)
        return Verdict("card", dangerous, rule,
                       reason="dispatch" if kind != "tool" else "dangerous" if dangerous else "ordinary")

    def desktop_elicitation(self, mode, native_status):
        if mode == "workspace_write" and native_status.get("enabled") is True:
            return Verdict("native_panel", reason="computer_use_on")
        return Verdict("card", reason="computer_use_off")

    def desktop(self, name):
        if name in ("desktop_status", "desktop_cancel", "desktop_show"):
            return Verdict("none", reason="no_window_access")
        return Verdict("native_panel", reason="companion_checks")

    def web(self, name, host=None, allowed=frozenset()):
        if name == "web_search":
            return Verdict("none", reason="search_query")
        if host in allowed:
            return Verdict("none", reason="host_allowed_in_run")
        return Verdict("card", reason="new_host")


POLICY = ApprovalPolicy()
