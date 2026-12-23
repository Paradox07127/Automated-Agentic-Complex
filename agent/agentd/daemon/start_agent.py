"""Starts the character agent, and its chat session ahead of the first typed turn."""
import logging
import threading

from character_agent.harness.transport import HarnessError
from infra import paths, plugins
from personal import conversation_deletion

LOG = logging.getLogger("daemon.main")  # one name for every start-up line of the log


def warm_chat(agent):
    """Starts the session ahead of the first typed turn, now and after each settings change that closes it."""
    def warm():
        try:
            agent.prewarm()
        except ValueError as error:
            # a settings change meanwhile prewarms again; a shutdown needs no session
            if str(error) not in ("runtime_changed", "shutting_down"):
                LOG.info("chat prewarm: %s", error)
        except HarnessError as error:
            LOG.info("chat prewarm: %s", error.code)
        except Exception:
            LOG.exception("chat prewarm failed")

    def start():
        thread = threading.Thread(target=warm, name="chat-prewarm", daemon=True)
        thread.start()
        return thread
    agent.on_configured = start
    return start()


def start(server, args, store_db, secret_store):
    if server.models is not None:
        from character_agent.integration import CharacterAgentController
        server.character_agent = CharacterAgentController(server, server.state_dir, harness_sites=args.harness_sites,
                                                          secrets=secret_store)
        server.usage.limits = server.character_agent.settings.snapshot
        from character_agent.services.runtime_notice import RuntimeNotice
        server.runtime_notice = RuntimeNotice(server.character_agent.engine.runtime_snapshot, server.feed.publish)
        # a ChatGPT sign-in ends in the browser, on the sign-in's own listener rather than an agentd write
        server.models.auth.on_change = server.runtime_notice.poke
    else:
        conversation_deletion.recover(store_db, store_db._idle_lock, paths.runs_db(server.state_dir))
    if plugins.on("harness_bridge"):
        server.character_agent.engine.discovery.warm()  # the runtime probes take seconds; the main window reads them first
    if plugins.on("screen_awareness"):
        from observation.facing_decisions import FacingDecisions
        server.facing_decisions = FacingDecisions()
    if server.capture is not None and server.capture.vision is not None:
        server.capture.vision.service = server.character_agent.semantic
