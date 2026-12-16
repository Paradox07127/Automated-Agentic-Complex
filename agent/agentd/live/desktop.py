"""User-directed handoff from shared-screen input to the existing single-window computer route."""
import secrets
import threading

from infra import plugins
from tool_gateway.gateway import SessionKey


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
