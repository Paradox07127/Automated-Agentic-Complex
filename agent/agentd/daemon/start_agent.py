import json
import logging
import threading

from character_agent.harness.transport import HarnessError
from daemon.start_storage import open_tally
from infra import plugins

LOG = logging.getLogger("daemon.main")


def warm_chat(agent):
    def warm():
        try:
            agent.prewarm()
        except ValueError as error:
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


def finish_old_deletions(db, lock, runs):
    """The conversation deletions an earlier version recorded and did not finish: their runs go."""
    with lock:
        records = db.execute("SELECT key,value FROM conversation_settings WHERE key GLOB 'delete:pending:*'").fetchall()
    for key, value in records:
        runs.forget_runs(json.loads(value)['run_ids'], conversation_id=key.rpartition(':')[2])
    with lock, db:
        db.execute("DELETE FROM conversation_settings WHERE key GLOB 'delete:*'")


def start(server, args, store_db, secret_store, enter):
    enter("character_agent.load")
    finish_old_deletions(store_db, store_db.lock, server.runs)
    from character_agent.integration import CharacterAgentController
    server.character_agent = CharacterAgentController(server, server.state_dir, harness_sites=args.harness_sites,
                                                      secrets=secret_store, enter=enter)
    server.runs.expire()  # the retention setting can be read from here on
    server.stack_view.refresh()  # its first read was before there were questions to read
    server.usage.limits = server.character_agent.settings.snapshot
    from character_agent.services.runtime_notice import RuntimeNotice
    server.runtime_notice = RuntimeNotice(server.character_agent.engine.runtime_snapshot, server.feed.publish)
    server.models.auth.on_change = server.character_agent.engine.mended

    def write_briefs(on):
        agent = server.character_agent
        if on:
            from character_agent.services.worklog import WorkLogService
            if server.tally is None:
                open_tally(server)
            agent.worklog = WorkLogService(agent)
            agent.worklog.start()
        else:
            agent.worklog.close()
            agent.worklog = None
        if server.signals is not None:
            server.signals.worklog = server.worklog if on else None
        # off, both end; on, what she does now begins to count
        server.desk.span("visible", server.avatar["visible"])
        server.desk.span("edge", server.spatial.director.diag()["parked"])
    server.on_switch["daily_brief"] = write_briefs
    enter("character_agent.discovery")
    if plugins.on("light_ai") and server.character_agent.settings.snapshot()["backend"] != "pi":
        server.character_agent.engine.discovery.warm()  # the runtime probes take seconds; the main window reads them first
    if server.capture.vision is not None:
        server.capture.vision.service = server.character_agent.semantic
