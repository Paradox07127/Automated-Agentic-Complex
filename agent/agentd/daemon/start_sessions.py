"""Starts her own coding sessions and reads the user's, and takes agentd out of the clients a switch turned off."""
import logging
from pathlib import Path
import threading

from character.guide import SESSION as GUIDE_SESSION
from infra import paths, plugins
from sessions import approval_hooks
from sessions.logs import SessionLogs
from sessions.own import SessionManager, installed_argv, real_argv
from tool_gateway.computer_use import ComputerControlClient, ComputerControlConfig, endpoint_path
from tools import agentic_complex, install_hooks

LOG = logging.getLogger("daemon.main")  # one name for every start-up line of the log


def start(server, args, store_db, hook_token):
    control = args.computer_control_socket and ComputerControlConfig(endpoint_path(args.computer_control_socket))
    # with either plug-in on; desktop_act and desktop_verify come with computer_use (integration)
    if control and (plugins.on("screen_reading") or plugins.on("computer_use")):
        server.computer_control = control
    if control:  # reading and pointing need screen_reading only, which each turn checks
        server.guide.client = ComputerControlClient(control, GUIDE_SESSION)
    if plugins.on("coding_sessions") or plugins.on("personal_agent"):
        server.sessions = server.dispatcher.sessions = SessionManager(
            server.broker, server.announce, server.state_dir, f"http://127.0.0.1:{server.server_port}", hook_token,
            args.hook_timeout,
            argv=installed_argv(server.character_agent.engine.program) if server.character_agent else real_argv,
            store=store_db, computer_control=server.computer_control if plugins.on("computer_use") else None,
            reply_language=server.reply_language_code, egress=server.egress)
        server.sessions.on_change = lambda ev: server.feed.publish("session", ev)
        server.registry.on_session = server.sessions.on_change
        server.sessions.tasks = server.dispatcher.tasks = server.tasks


def follow_clients(server, args):
    if plugins.on("coding_sessions"):
        server.hook_files = {"claude": Path(paths.CLAUDE_SETTINGS).expanduser()}

        def logged(event, body):
            if server.observe_agent_event(event, body, logged=True):
                server.presence_feed.poke()
        server.session_logs = SessionLogs(logged, hides=server.title_hidden)
        server.sync_session_logs()  # runs only while sharing coding sessions is on and nothing pauses observation
    else:
        # with the plug-in off its settings row is disabled, so nothing else can disconnect this hook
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
    if not plugins.switched("external_access"):
        def remove_mcp_entries():
            for client in agentic_complex.CLIENTS:
                try:
                    removed = agentic_complex.uninstall(client, args.bin_dir, server.state_dir)
                except (ValueError, OSError) as e:
                    LOG.info("left the %s MCP server in %s: %s", agentic_complex.NAME, agentic_complex.config_path(client), e)
                else:
                    if removed:
                        LOG.info("removed the %s MCP server from %s because external access is off",
                                 agentic_complex.NAME, agentic_complex.config_path(client))
        # the claude CLI can take seconds
        threading.Thread(target=remove_mcp_entries, name="mcp-entry-removal", daemon=True).start()
