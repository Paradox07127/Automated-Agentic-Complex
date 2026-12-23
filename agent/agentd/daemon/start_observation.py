"""Starts what she sees: the shared kinds, the screen capture, and the end of what a switch turned off covered."""
import logging
import threading

from daemon.optional import start_optional
from infra import paths, plugins
from observation.blacklist import Blacklist
from observation.capture import CaptureManager

LOG = logging.getLogger("daemon.main")  # one name for every start-up line of the log


def build_capture(feed, attention, state_dir, share_window_text, *, budget_db=None, budget_lock=None):
    def focus():
        window = attention.focus() if attention is not None else None
        return None if window is None else {**window, "category": attention.app_category(window)}
    blacklist = attention.blacklist if attention is not None else Blacklist(paths.blacklist(state_dir))
    return CaptureManager(feed, blacklist, focus, paths.capture_log(state_dir),
                          judge_log=paths.capture_judge_log(state_dir), budget_db=budget_db, budget_lock=budget_lock,
                          spawn=lambda fn: threading.Thread(target=fn, daemon=True).start(), share_text=share_window_text,
                          app_category=attention.app_category if attention is not None else None)


def startup_privacy(server):
    """What a switch that is off covers goes: it may have been turned off while agentd was stopped."""
    with server.consent.lock:
        permissions = server.consent.snapshot()[0]
        known = server.consent.known()
        server.consent.startup_owed = not known and not server.consent.unread_at_start
    if not known:
        LOG.warning("config.json absent, unreadable or replaced by defaults at startup: nothing deleted")
        return
    server.forget_switched_off(permissions)


def start_capture(server, args, store_db):
    awareness, state_dir = plugins.on("screen_awareness"), server.state_dir
    server.share_typed_text = awareness and args.share_typed_text
    server.share_agent_sessions = plugins.on("coding_sessions") and args.share_agent_sessions
    server.share_screenshots = args.share_screenshots
    server.share_background_screenshots = awareness and args.share_background_screenshots
    if awareness or plugins.on("screen_reading"):
        capture = build_capture(server.feed, server.attention, state_dir, args.share_window_text,
                                budget_db=store_db, budget_lock=store_db._idle_lock)
        if server.share_screenshots or server.share_background_screenshots:
            # the screenshot grants must hold before startup_privacy reads them; its service comes after
            from character_agent.services.semantic import SemanticVision
            capture.vision = SemanticVision(None)
        server.capture = capture
    elif plugins.on("computer_use") and not plugins.on("screen_live"):
        # a fresh profile needs the shell's privacy rules even when it has no observation stores
        Blacklist(paths.blacklist(state_dir), server.errors)
    startup_privacy(server)


def start(server):
    if plugins.on("screen_awareness"):
        server.capture.on_image = server.character_agent.observations.ingest_image
        server.capture.budget.min_interval = 5
        server.capture.budget.per_hour = 120
        server.capture.budget.per_day = 1500
        start_optional(server, "observations", server.character_agent.observations.start)
