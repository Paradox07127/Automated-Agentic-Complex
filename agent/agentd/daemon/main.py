import json
import logging
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import sqlite3
import sys
import threading
import time

from character_library import Library
from sessions.approvals import ApprovalBroker
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from personal.timed import Timed, merge
from daemon import (client_entries, start_agent, start_behavior, start_character, start_motion, start_observation, start_sessions,
                    start_storage, start_voice)
from daemon.agentd_server import AgentdServer
from daemon.arguments import ask_for_restart, carried_silence, carry_over_silence, parse_args
from daemon.error_record import FILE as ERROR_FILE, ErrorLog, appender, exception_detail, record_unhandled
from daemon.lifecycle import hold_state_dir
from daemon.optional import start_optional
from daemon.split_store import move_out
from traces.trace_store import TURN_TRACE
from character.gate import Gate
from character.interactions import preset
from personal.memory import Memory
from api.integration import SESSION as INTEGRATION, stop_all
from models import plugin_state
from plugins.store import UserPlugins
from infra import paths, plugins
from infra.localtime import wall
from infra.platform import make_private_tree
from infra.store import NewerStoreError, check_derived, open_store, path_of, sound
from infra.store_copy import RESTORED, restore, usable
from infra.tokens import ensure_state_dir, read_token, write_secret

LOG = logging.getLogger(__name__)


class TimestampedStderr:
    def __init__(self, stream):
        self.stream, self.start, self.turn = stream, True, None
        self.lock = threading.Lock()

    def write(self, text):
        with self.lock:
            for part in text.splitlines(keepends=True):
                if self.start:
                    self.stream.write(f"{wall()} pid={os.getpid()} ")
                    self.turn = None if part[:1].isspace() else TURN_TRACE.get()
                self.start = part.endswith("\n")
                if self.start and self.turn is not None:
                    part = f"{part[:-1]} trace_id={self.turn}\n"
                self.stream.write(part)
        return len(text)

    def flush(self):
        with self.lock:
            self.stream.flush()

    def __getattr__(self, name):
        return getattr(self.stream, name)


LOCK_WAIT = 10  # seconds a previous agentd may take to end
DISK_ROOM = 8 << 20  # bytes; with less the stores fail to open one after the other


def refuse(code, detail):
    """Ends agentd; the shell reads this last `error:` line as the failure. For what a restart cannot help."""
    print(f"error: {code}: {detail}", file=sys.stderr, flush=True)
    raise SystemExit(2)


def main(secret_store=None):
    stages = [("open", time.perf_counter())]
    os.umask(0o077)
    # on Windows the pipes would be in the ANSI code page, which lacks characters a user's name can have
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.stderr = TimestampedStderr(sys.stderr)
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)  # one INFO line per request, with its URL
    args = parse_args()
    # the shell passes <support>/tts_api-token, so its logs folder is beside it
    logs = (Path(args.tts_api_token_file).parent if args.tts_api_token_file else Path(args.state_dir)) / "logs"
    errors = ErrorLog(appender(logs / ERROR_FILE), build=os.environ.get("AAC_APP_BUILD"))
    try:
        run(args, secret_store, stages, errors)
    except sqlite3.DatabaseError as error:
        db = paths.agentd_db(Path(args.state_dir))
        if sound(db) or usable(paths.daily_copy(Path(args.state_dir))):  # another file's damage, or one the next start repairs
            raise
        refuse("store_damaged", f"{db}: {error}")
    except Exception as error:
        if stages[-1][0] != "ready":
            errors.record("startup_failed", f"agentd {stages[-1][0]}: {type(error).__name__}", detail=exception_detail(error),
                          error=error, stage="startup")
            error.add_note("(in agentd-error.jsonl)")  # the shell leaves out a record of its own (supervisor.ts exited)
        raise


def run(args, secret_store, stages, errors):
    def enter(stage):
        server.startup_stage = stage
        stages.append((stage, time.perf_counter()))

    plugins.resolve(args.plugin_on, args.plugin_off)
    light = plugins.on("light_ai")
    awareness = plugins.on("screen_awareness")
    interaction = preset(args.interaction_preset)
    state_dir = Path(args.state_dir)
    ensure_state_dir(state_dir)
    free = shutil.disk_usage(state_dir).free
    if free < DISK_ROOM:
        refuse("no_disk_space", f"{free} bytes free")
    state_lock = hold_state_dir(state_dir, LOCK_WAIT)
    if state_lock is None:
        LOG.error("another agentd is still running on %s", state_dir)
        raise SystemExit(1)
    make_private_tree(state_dir)
    from infra.platform import secret_store as system_store
    if secret_store is None:
        secret_store = system_store(state_dir)
    hook_path = paths.hook_token(state_dir)
    if not hook_path.exists():
        write_secret(hook_path, secrets.token_urlsafe(24) + "\n")
    hook_token = read_token(hook_path)
    ui_token = secrets.token_urlsafe(24)
    events_token = secrets.token_urlsafe(24)
    integration_token = secrets.token_urlsafe(24)
    repository = args.repository
    db = paths.agentd_db(state_dir)
    restore(state_dir, start_storage.settle_copy)
    try:
        store_db = open_store(db, move_out, merge)
    except NewerStoreError as error:
        refuse(error.code, error)
    silenced = carried_silence(store_db)
    memory = Memory(store_db)
    from models.model_backends import ModelSettings
    from brain.provider import Mouth
    models = ModelSettings(state_dir, secret_store, args.llm_url)
    from motion.edits import MotionEdits
    from motion.settings import MotionSettings
    from mocap.settings import MocapSettings
    motion_edits = MotionEdits(paths.motion_edits(state_dir), args.privacy_config)
    motion_settings = MotionSettings(state_dir, secret_store, args.motion_url)
    mocap_settings = MocapSettings(state_dir, secret_store, args.mocap_url)
    from brain.egress import EgressPolicy
    egress = EgressPolicy(redact=args.redact)
    from models.usage import UsageMeter
    usage = UsageMeter(store_db)
    factory = lambda cid: Mouth(lore=repository.lore_file(cid))  # noqa: E731
    mouth = factory(args.character) if light and args.character is not None else None
    mouth_off = "no_character" if args.character is None else "plugin_off"
    record_unhandled(errors)
    attention = AttentionStore(paths.attention_db(state_dir), Blacklist(paths.blacklist(state_dir), errors)) \
        if awareness else None
    server = AgentdServer(("127.0.0.1", args.port), hook_token, ui_token,
                          broker=ApprovalBroker(),
                          gate=Gate(enabled=args.proactive and not silenced, interaction=interaction,
                                    db=store_db),
                          mouth=mouth, events_token=events_token, integration_token=integration_token,
                          attention=attention, share_screen_text=awareness and args.share_screen_text,
                          interaction=interaction, repository=repository, character=args.character,
                          motion_edits=motion_edits, shared_stickers=args.shared_stickers)
    # bound: /health answers from here while the rest starts
    server.state_dir, server.not_loaded, server.egress = state_dir, args.not_loaded, egress
    server.user_plugins = UserPlugins(state_dir / "plugins", lambda: plugin_state.account(server))
    server.user_plugins.scan()
    server.errors = errors
    server.inbox.keep(state_dir / "inbox.json", os.environ.get("AGENTD_SHELL_LAUNCH"))
    threading.Thread(target=server.stack_view.follow, args=(server._stopped,), name="stack", daemon=True).start()
    enter("init")
    # a previous run's files would hand clients its tokens
    runtime_files = (paths.ui_runtime(state_dir), paths.events_runtime(state_dir), paths.integration_runtime(state_dir))
    for stale in runtime_files:
        stale.unlink(missing_ok=True)
    woken, waker = socket.socketpair()  # a byte comes with each signal and once serving has ended
    waker.setblocking(False)  # as set_wakeup_fd wants it
    served = threading.Event()

    def serve():
        try:
            server.serve_forever()
        finally:
            served.set()  # before the byte: the main thread reads it while this one is still ending
            waker.send(b"\0")
    threading.Thread(target=serve, daemon=True).start()
    enter("storage")
    start_storage.start(server, args, store_db, memory, models, factory if light else None, secret_store)
    if (made := memory.setting(RESTORED)) is not None:
        server.tell_restored(float(made))
        memory.set_setting(RESTORED, None)
    start_motion.start(server, args, motion_settings, mocap_settings)
    start_character.start(server, args)
    server.usage = usage
    egress.on_masked = server.egress_masked
    usage.language = server.word_language
    usage.on_near_cap = lambda headline: server.announce({
        "ts": server.clock(), "level": "P2", "kind": "usage_near_cap", "headline": headline, "project": None,
        "session_id": None, "detail": None, "origin": None})
    start_observation.start_capture(server, args, store_db)
    server.timed_held = True
    server.jobs_held = True
    server.timed = Timed(store_db, changed=lambda: server.feed.publish("timed", {}))
    enter("character_agent")
    start_agent.start(server, args, store_db, secret_store, enter)
    enter("observation")
    start_observation.start(server)
    enter("sessions")
    start_sessions.start(server, args, store_db, hook_token)
    if plugins.on("voice"):
        enter("speech")
    start_voice.start(server, args, secret_store)
    enter("recovery")
    if plugins.on("personal_agent"):
        start_optional(server, "tell_cut_off", server.tell_cut_off)  # once the voice is set up, so its announcements can be spoken
    start_optional(server, "dailies", lambda: [game.resume(plugins.on("game_dailies")) for game in server.dailies.values()])
    enter("memory")
    start_optional(server, "finish_erasures", server._finish_erasures)
    server.timed_held = False
    if light:
        start_optional(server, "memory_pipeline", server.character_agent.memory_pipeline.start)
    if plugins.on("daily_brief"):
        start_optional(server, "worklog", server.character_agent.worklog.start)
    enter("behavior")
    # defaults for a damaged config.json, one that did not read, or AI chat off, are no wish to disconnect
    turned_off = lambda plugin: plugin in args.plugin_off and not args.settings_missed  # noqa: E731
    start_sessions.follow_clients(server, turned_off("coding_sessions"))
    start_behavior.start(server, store_db)
    asked = threading.Event()  # to stop, which begins once the start is over: its last steps read the stores a stop closes

    def stop(*_):
        asked.set()
        waker.send(b"\0")  # the byte of set_wakeup_fd can be read before this runs

    def close():
        try:
            server.shut_programs_out()
        finally:
            server.shutdown_cleanly()
    signal.set_wakeup_fd(waker.fileno())
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    if light and args.character is not None:
        start_agent.warm_chat(server.character_agent)
    runtime = paths.ui_runtime(state_dir)

    def publish(path, key, token):
        write_secret(path, json.dumps({"schema": 1, "base_url": f"http://127.0.0.1:{server.server_port}", key: token}, indent=2))

    def let_agents_in(on, turned_off=True):
        # A null integration_token tells the program outside agents run that 外部智能体接入 is off.
        if not on:  # before the file, which a full disk refuses
            server.shut_programs_out()
            for card in server.broker.pending():
                if card["session_id"] == INTEGRATION:
                    server.broker.cancel_session(card["source"], INTEGRATION)
        publish(paths.integration_runtime(state_dir), "integration_token", integration_token if on else None)
        if not on and turned_off and args.privacy_config is not None:  # the shell's config.json, beside the bin folder of its launcher
            client_entries.remove(Path(args.privacy_config).parent / "bin")

    def switch_agents(on):
        if not on:
            threading.Thread(target=stop_all, args=(server,), daemon=True).start()  # it waits for the shell
        let_agents_in(on)
    server.on_switch["external_access"] = switch_agents
    enter("publishing")
    # once every route answers: tools wait for these files before their first request
    publish(runtime, "ui_token", ui_token)
    publish(paths.events_runtime(state_dir), "events_token", events_token)
    let_agents_in(plugins.on("external_access"), turned_off("external_access"))
    try:
        server.apply_saved_settings(server.ui_language)  # what was saved while it started
    except (OSError, ValueError):
        LOG.warning("config.json unreadable: the settings stay as they were at the start")
    if silenced:
        server.gate.set_interaction(False, server.interaction)
    enter("ready")
    LOG.info("STARTUP total=%d %s", round((stages[-1][1] - stages[0][1]) * 1000),
             " ".join(f"{name}={round((next(t for n, t in stages[i:] if not n.startswith(name)) - start) * 1000)}"
                      for i, (name, start) in enumerate(stages[:-1])))
    print(f"agentd listening on 127.0.0.1:{server.server_port}; hook token: {hook_path.resolve()}; "
          f"ui runtime: {runtime.resolve()}; character: {args.character}; "
          f"mouth: {'on' if mouth else f'off ({mouth_off})'}",
          flush=True)
    derived = [path_of(store.db) for store in (server.tally, server.seen_stores["timeline"], server.trace)]
    threading.Thread(target=check_derived, args=(derived,), name="derived-check", daemon=True).start()
    if args.settings_missed:
        LOG.warning("config.json did not read at the start: every plug-in is off and the settings are the defaults until the shell restarts agentd")
        threading.Thread(target=ask_for_restart, args=(server, args.privacy_config), name="settings-restart", daemon=True).start()
    if silenced and args.privacy_config is not None:
        threading.Thread(target=carry_over_silence, args=(server, store_db), name="carry-silence", daemon=True).start()
    if args.character_catalog is not None:
        threading.Thread(target=Library.prune, args=(args.character_catalog, LOG.info), name="library-prune", daemon=True).start()
    try:
        while not served.is_set():
            woken.recv(1)  # no wait for a thread or an event: on Windows a signal does not end one
            if asked.is_set():
                asked.clear()
                threading.Thread(target=close).start()  # it waits for serve() to return, which ends this loop
    except KeyboardInterrupt:
        pass
    finally:
        for published in runtime_files:
            published.unlink(missing_ok=True)
        server.server_close()
    print("agentd: shut down cleanly", file=sys.stderr, flush=True)
