import logging
from pathlib import Path

from character.guide import SESSION as GUIDE_SESSION
from character_agent.services.work_list import SESSION_STATES, session_changed
from infra import paths, plugins
from sessions import approval_hooks
from sessions.claude_status import ClientLogs
from sessions.own import SessionManager, installed_argv
from tool_gateway.computer_use import ComputerControlClient, ComputerControlConfig, endpoint_path
from tools import install_hooks

LOG = logging.getLogger("daemon.main")


def start(server, args, store_db, hook_token):
    control = args.computer_control_socket and ComputerControlConfig(endpoint_path(args.computer_control_socket))
    if control:
        server.guide.client = ComputerControlClient(control, GUIDE_SESSION)

    def run_sessions():
        """The sessions coding_sessions and personal_agent share: there while either runs."""
        before = server.sessions
        if not (plugins.on("personal_agent") or plugins.on("coding_sessions")):
            server.sessions = None
            if before is not None:
                before.close()
        elif before is None:
            server.sessions = SessionManager(
                server.broker, server.announce, server.state_dir, f"http://127.0.0.1:{server.server_port}", hook_token,
                argv=installed_argv(server.character_agent.engine.program), store=store_db,
                reply_language=server.word_language, egress=server.egress,
                approval_mode=lambda: server.character_agent.settings.snapshot()["approval_mode"],
                claude_key=server.character_agent.engine.claude_key)
            server.sessions.on_change = own_session
            server.registry.on_session = lambda ev: server.feed.publish("session", ev)
            server.sessions.on_codex_done = lambda session_id, cwd: server.timed is not None and server.timed.happened(
                "session_done", agent="codex", session_id=session_id, project=cwd, dispatched=False)
            server.sessions.on_job_turn = server.character_agent.job_runner.coding_turn_ended
        if server.signals is not None:
            server.signals.sessions = server.sessions
        give_desktop()

    shown = {}  # own session id -> the state its work had last

    def own_session(event):
        server.feed.publish("session", event)
        if event["kind"] != "state":
            return
        ident, now = event["session_id"], SESSION_STATES[event["state"]]
        was, shown[ident] = shown.get(ident), now
        session = server.sessions and server.sessions.sessions.get(ident)
        # The other states of a turn for a job come with the job's own.
        if session is not None and (event["state"] == "subagent" or
                now != was and (session.run is None or session.run.job is None or "waiting" in (now, was))):
            session_changed(server, session)

    def give_desktop():
        server.computer_control = control if plugins.on("screen_reading") or plugins.on("computer_use") else None
        if server.sessions is not None:
            server.sessions.use_desktop(control if plugins.on("computer_use") else None)

    def switch_control(on):
        if not on:
            server.character_agent.tools.desktop.stop_working("plugin_off")
        give_desktop()

    def switch_reading(on):
        if not on:
            if server.guide.client is not None:
                server.guide.client.stop()
            server.guide.clear("plugin_off")
        # A turn still running holds ids of the old client's snapshots: without it they frame nothing.
        server.guide.client = ComputerControlClient(control, GUIDE_SESSION) if on and control else None
        give_desktop()

    def switch_jobs(on):
        if on:
            run_sessions()
            server.tell_cut_off()
            server.character_agent.take_jobs(True)
        else:
            server.character_agent.take_jobs(False)
            run_sessions()

    def switch_coding(on):
        if not on:
            stop_following(server)
        run_sessions()
    run_sessions()
    server.on_switch.update(computer_use=switch_control, screen_reading=switch_reading, personal_agent=switch_jobs,
                            coding_sessions=switch_coding)


def follow_clients(server, turned_off):
    """turned_off: the user turned coding sessions off; off by default is no wish to disconnect."""
    server.hook_files = {"claude": Path(paths.CLAUDE_SETTINGS).expanduser()}

    def logged(event, body):
        if server.observe_agent_event(event, body, logged=True):
            server.presence_feed.poke()
    server.session_logs = ClientLogs(server, logged)
    server.sync_session_logs()
    if turned_off:
        remove_approval_hook(server)


def stop_following(server):
    """Refuse open requests from the user's terminal sessions and stop following them."""
    own = {(session.target, session.native_id) for session in server.sessions.sessions.copy().values()} if server.sessions else set()
    with server.registry.cv:
        for card in server.broker.pending():
            if (card["source"], card["session_id"]) in server.registry.sessions.keys() - own:
                server.broker.decide(card["request_id"], card["generation"], "deny", by="setting")
        server.registry.keep_sessions(own)
        server.broker.granted = {grant for grant in server.broker.granted.copy() if grant[:2] in own}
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
