import logging
from pathlib import Path

from brain.language import localized
from character.guide import SESSION as GUIDE_SESSION
from infra import paths, plugins
from sessions import approval_hooks
from sessions.approvals import HOOK_TIMEOUT
from sessions.logs import SessionLogs
from sessions.own import SessionManager, installed_argv
from tool_gateway.computer_use import ComputerControlClient, ComputerControlConfig, endpoint_path
from tools import install_hooks

LOG = logging.getLogger("daemon.main")
GO_ON = {"zh-Hans": "继续", "en": "Continue", "ja": "続けて"}


def start(server, args, store_db, hook_token):
    control = args.computer_control_socket and ComputerControlConfig(endpoint_path(args.computer_control_socket))
    if control:
        server.guide.client = ComputerControlClient(control, GUIDE_SESSION)

    def run_sessions():
        """The sessions coding_sessions and personal_agent share: there while either runs."""
        jobs, before = plugins.on("personal_agent"), server.sessions
        if not (jobs or plugins.on("coding_sessions")):
            server.sessions = server.dispatcher.sessions = None
            if before is not None:
                before.close()
        elif before is None:
            server.sessions = server.dispatcher.sessions = SessionManager(
                server.broker, server.announce, server.state_dir, f"http://127.0.0.1:{server.server_port}", hook_token,
                HOOK_TIMEOUT, argv=installed_argv(server.character_agent.engine.program), store=store_db,
                reply_language=server.word_language, egress=server.egress)
            server.sessions.on_change = server.registry.on_session = lambda ev: server.feed.publish("session", ev)
            server.sessions.on_codex_done = lambda session_id: server.commitments is not None and server.commitments.fire(
                "session_done", {"agent": "codex", "session_id": session_id})
        server.dispatcher.tasks = server.tasks if jobs else None
        if server.sessions is not None:
            server.sessions.tasks = server.dispatcher.tasks
        if server.signals is not None:
            server.signals.sessions = server.sessions
        give_desktop()

    def give_desktop(_on=True):
        server.computer_control = control if plugins.on("screen_reading") or plugins.on("computer_use") else None
        if server.sessions is not None:
            server.sessions.use_desktop(control if plugins.on("computer_use") else None)

    def switch_control(on):
        if not on:
            server.character_agent.tools.desktop.end_tasks("plugin_off")
        give_desktop()

    def switch_jobs(on):
        if on:
            run_sessions()
            server.recover_tasks()
            server.character_agent.take_jobs(True)
            with server.tasks.lock:
                paused = store_db.execute("SELECT session_id FROM tasks WHERE state = 'interrupted'"
                                          " AND json_extract(result_json, '$.reason') = 'plugin_off'").fetchall()
            for (session_id,) in paused:
                server.sessions.message(session_id, localized(GO_ON, server.word_language()))
            return
        for card in server.broker.pending():
            if card["kind"] == "dispatch":
                server.broker.cancel_session(card["source"], card["session_id"])
        for session in list(server.sessions.sessions.values()):
            if session.busy and server.sessions.move_task(session.origin, "interrupted", result={"reason": "plugin_off"}):
                server.sessions.interrupt(session.session_id)
        server.character_agent.take_jobs(False)
        run_sessions()

    def switch_coding(on):
        if not on:
            stop_following(server)
        run_sessions()
    run_sessions()
    server.on_switch.update(computer_use=switch_control, screen_reading=give_desktop, personal_agent=switch_jobs,
                            coding_sessions=switch_coding)


def follow_clients(server):
    server.hook_files = {"claude": Path(paths.CLAUDE_SETTINGS).expanduser()}

    def logged(event, body):
        if server.observe_agent_event(event, body, logged=True):
            server.presence_feed.poke()
    server.session_logs = SessionLogs(logged)
    server.sync_session_logs()
    if not plugins.on("coding_sessions"):
        remove_approval_hook(server)


def stop_following(server):
    """What the user's own coding sessions still wait for is denied, as nothing answers them from now on."""
    own = {(session.target, session.native_id) for session in server.sessions.sessions.copy().values()} if server.sessions else set()
    with server.registry.cv:
        for card in server.broker.pending():
            if (card["source"], card["session_id"]) in server.registry.sessions.keys() - own:
                server.broker.decide(card["request_id"], card["generation"], "deny")
        server.registry.keep_sessions(own)
    server.presence_feed.poke()
    remove_approval_hook(server)


def remove_approval_hook(server):
    settings, url = Path(paths.CLAUDE_SETTINGS).expanduser(), f"http://127.0.0.1:{server.server_port}"
    try:
        with server._hook_edit_lock:
            had = approval_hooks.approval_installed(install_hooks.load(settings), url)
            install_hooks.disconnect(settings, url)
    except (install_hooks.Refused, OSError) as e:
        LOG.info("left the approval hook in %s: %s", settings, e)
    else:
        if had:
            LOG.info("removed the approval hook from %s because coding sessions is off", settings)
