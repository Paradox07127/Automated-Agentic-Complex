import logging

from infra import paths, plugins
from observation.blacklist import Blacklist
from observation.capture import CaptureManager

LOG = logging.getLogger("daemon.main")


def build_capture(feed, attention, state_dir, share_text, budget_db, errors=None):
    def focus():
        window = attention.focus() if attention is not None else None
        return None if window is None else {**window, "category": attention.app_category(window)}
    blacklist = attention.blacklist if attention is not None else Blacklist(paths.blacklist(state_dir), errors)
    return CaptureManager(feed, blacklist, focus, budget_db, share_text=share_text,
                          app_category=attention.app_category if attention is not None else None)


def startup_privacy(server):
    owed = server.consent.owed()
    if owed:
        server.forget_stored(coding="agent_sessions" in owed)  # before a reader can start; the first sync deletes the rest
        server.mark_forgotten()
        server.consent.revoke(owed)
    with server.consent.lock:
        server.consent.snapshot()
        kept, known = server.consent.kept, server.consent.known()
        server.consent.startup_owed = not known and not server.consent.unread_at_start
    if not known:
        LOG.warning("config.json absent, unreadable or replaced by defaults at startup: nothing more deleted")
        return
    server.forget_switched_off(kept)


def start_capture(server, args, store_db):
    awareness = plugins.on("screen_awareness")
    reads = awareness or plugins.on("screen_reading")
    server.share_typed_text = awareness and args.share_typed_text
    server.share_agent_sessions = plugins.on("coding_sessions") and args.share_agent_sessions
    server.share_screenshots = reads and args.share_screenshots
    server.share_background_screenshots = awareness and args.share_background_screenshots
    capture = build_capture(server.feed, server.attention, server.state_dir, reads and args.share_screen_text, store_db,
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
