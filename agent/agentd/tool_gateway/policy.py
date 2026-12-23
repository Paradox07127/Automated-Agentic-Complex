from dataclasses import dataclass
import shlex

from sessions.danger import ASSIGNMENT, PUNCTUATION, classify

WINDOWS = {"dispatch": 600.0, "exact_call": 180.0}  # seconds; no hook is blocked on either
READ_ONLY_PRESETS = {"git diff --stat": ("diff", "--no-ext-diff", "--stat"), "git status --short": ("status", "--short"),
                     "git log -1 --stat": ("log", "--no-ext-diff", "-1", "--stat")}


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

    def verify_command(self, mode, cmd):
        if mode == "read_only":
            return cmd in READ_ONLY_PRESETS
        if self.danger("Bash", (cmd,))[0]:
            return False
        try:
            argv = shlex.split(cmd)
            lexer = shlex.shlex(cmd, posix=True, punctuation_chars=PUNCTUATION)
            lexer.whitespace = " \t\r"
            lexer.whitespace_split = True
            lexer.commenters = ""  # as shlex.split: run_verify passes '#' through as a literal
            tokens = list(lexer)
        except ValueError:
            return False
        return (bool(argv) and tokens == argv and not ASSIGNMENT.match(argv[0])
                and not any(tok and set(tok) <= set(PUNCTUATION) for tok in tokens))


POLICY = ApprovalPolicy()
