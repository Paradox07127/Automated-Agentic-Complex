"""User-directed handoff from shared-screen input to the existing single-window computer route."""
import re
import secrets
import threading

from infra import plugins
from tool_gateway.gateway import SessionKey

# Only a user's final utterance can enter this route. Neither model text nor screen text is parsed.
COMMAND = re.compile(r"^(?P<verb>帮我操作|请操作|带我操作|操作电脑|操作して|案内して|do this|guide me)"
                     r"(?:[：:,，、\s]+)(?P<goal>.+)$", re.IGNORECASE | re.DOTALL)


def command(text):
    match = COMMAND.fullmatch(text.strip())
    if not match or not match["goal"].strip():
        return None
    guide = match["verb"].lower() in ("带我操作", "案内して", "guide me")
    return ("guide" if guide else "act", match["goal"].strip())


class DesktopStep:
    """One cancellable, bounded task. The target comes exclusively from the current capture."""
    def __init__(self, controller, target, mode, goal):
        self.controller = controller
        self.args = {"mode": mode, "target": target, "goal": goal}
        self.key = SessionKey("character", "live-" + secrets.token_hex(10), None)
        self.cancelled = threading.Event()

    def cancel(self):
        self.cancelled.set()
        if self.controller is not None:
            self.controller.tools.desktop.release(self.key.run_id, "user_spoke")

    def run(self):
        if self.args["mode"] == "act" and not plugins.on("computer_use"):
            return "computer_use_off"
        if self.controller is None or self.controller.busy():
            return "unavailable"
        with self.controller.tools.session(self.key):
            if self.cancelled.is_set():
                return "cancelled"
            result = self.controller.live_desktop(self.args, self.key.run_id, lambda: not self.cancelled.is_set())
        if result.get("error"):
            return "unavailable"
        return "check_visible_result" if result.get("code") == "completed" else "interrupted"
