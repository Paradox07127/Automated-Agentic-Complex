"""ApprovalPolicy: which method gates a tool call and whether it is dangerous. The only module that judges danger."""
from dataclasses import dataclass
import shlex

from sessions.danger import ASSIGNMENT, PUNCTUATION, classify

WINDOWS = {"dispatch": 600.0, "exact_call": 180.0}  # seconds; no hook is blocked on either
# verify command a read_only task may store -> the git arguments run for it (sessions.git_state.run)
READ_ONLY_PRESETS = {"git diff --stat": ("diff", "--no-ext-diff", "--stat"), "git status --short": ("status", "--short"),
                     "git log -1 --stat": ("log", "--no-ext-diff", "-1", "--stat")}


@dataclass(frozen=True)
class Verdict:
    method: str  # none, card or native_panel
    dangerous: bool = False
    rule: str | None = None  # the danger.classify rule that matched
    reason: str = ""  # stable code for the trace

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
        """A broker card. A dispatch prompt is text for a model, not a command to run, so it is never judged."""
        dangerous, rule = self.danger(tool, targets, cwd) if kind == "tool" else (False, None)
        return Verdict("card", dangerous, rule,
                       reason="dispatch" if kind != "tool" else "dangerous" if dangerous else "ordinary")

    def desktop_elicitation(self, mode, native_status):
        """Codex's desktop_act form in an own session: Companion's to check when the session may act and native_status,
        its desktop_status, says computer use is on (the plug-in switched on is the user's consent), else a card."""
        if mode == "workspace_write" and native_status.get("enabled") is True:
            return Verdict("native_panel", reason="computer_use_on")
        return Verdict("card", reason="computer_use_off")

    def desktop(self, name):
        if name in ("desktop_status", "desktop_cancel", "desktop_show"):
            return Verdict("none", reason="no_window_access")
        return Verdict("native_panel", reason="companion_checks")

    def web(self, name, host=None, allowed=frozenset()):
        """web_search sends only the query and never asks; web_fetch asks once for each host a run has not been allowed."""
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
