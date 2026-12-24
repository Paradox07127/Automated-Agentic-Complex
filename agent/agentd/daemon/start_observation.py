import logging

from daemon.optional import start_optional
from infra import paths, plugins
from observation.blacklist import Blacklist
from observation.capture import PER_DAY, CaptureManager
from observation.privacy import delete_stored

LOG = logging.getLogger("daemon.main")
AWARE_PER_DAY = 1500  # pictures in 24 hours with the background ones


def build_capture(feed, attention, state_dir, share_window_text, budget_db, errors=None):
    def focus():
        window = attention.focus() if attention is not None else None
        return None if window is None else {**window, "category": attention.app_category(window)}
    blacklist = attention.blacklist if attention is not None else Blacklist(paths.blacklist(state_dir), errors)
    return CaptureManager(feed, blacklist, focus, budget_db,
                          per_day=AWARE_PER_DAY if plugins.on("screen_awareness") else PER_DAY, share_text=share_window_text,
                          app_category=attention.app_category if attention is not None else None)


def startup_privacy(server):
    owed = server.consent.owed()
    if owed:
        delete_stored(server.activity_db)  # before a reader can start; the first sync deletes the rest
        server.consent.revoke(owed)
    with server.consent.lock:
        permissions = server.consent.snapshot()[0]
        known = server.consent.known()
        server.consent.startup_owed = not known and not server.consent.unread_at_start
    if not known:
        LOG.warning("config.json absent, unreadable or replaced by defaults at startup: nothing more deleted")
        return
    server.forget_switched_off(permissions)


def start_capture(server, args, store_db):
    awareness = plugins.on("screen_awareness")
    reads = awareness or plugins.on("screen_reading")
    server.share_typed_text = awareness and args.share_typed_text
    server.share_agent_sessions = plugins.on("coding_sessions") and args.share_agent_sessions
    server.share_screenshots = reads and args.share_screenshots
    server.share_background_screenshots = awareness and args.share_background_screenshots
    capture = build_capture(server.feed, server.attention, server.state_dir, reads and args.share_window_text, store_db,
                            server.errors)
    if server.share_screenshots or server.share_background_screenshots:
        # the screenshot grants must hold before startup_privacy reads them; its service comes after
        from character_agent.services.semantic import SemanticVision
        capture.vision = SemanticVision(None)
    server.capture, server.live.blacklist = capture, capture.blacklist
    startup_privacy(server)


def start(server):
    if plugins.on("screen_awareness"):
        server.capture.on_image = server.character_agent.observations.ingest_image
        start_optional(server, "observations", server.character_agent.observations.start)
