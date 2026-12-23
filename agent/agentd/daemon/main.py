"""The agentd bootstrap: arguments, tokens, optional services and the serve loop."""
import argparse
import datetime
import json
import logging
import os
from pathlib import Path
import secrets
import signal
import sys
import threading
import time

from fsutil import atomic_write_json
from api.handler import C6_CONTRACT
from character_agent.harness.transport import PROTOCOL_VERSION as C8_PROTOCOL, HarnessError
from sessions.approvals import ApprovalBroker
from observation.attention import AttentionStore
from observation.timeline import Timeline
from character.behavior import Behavior
from character.binding import Bindings, effective
from observation.blacklist import Blacklist
from brain import characters
from observation.capture import CaptureManager
from observation.privacy import saved_settings, saved_value
from character.character_state import CharacterState
from character.desk_log import DeskLog
from personal.commitments import Commitments
from personal import conversation_deletion
from tool_gateway.computer_use import ComputerControlClient, ComputerControlConfig, endpoint_path
from character.guide import SESSION as GUIDE_SESSION
from daemon.agentd_server import AgentdServer
from daemon.error_record import FILE as ERROR_FILE, RESTARTED, WINDOW_S, ErrorLog, appender
from daemon.lifecycle import reset_local_data
from daemon.switches import SAVED_LIVE
from traces.trace_store import TURN_TRACE
from personal.episodes import Episodes
from components.index import Index as ComponentIndex
from components.store import Store as ComponentStore
from character.focus import Focus
from character.gate import Gate
from personal.history import History
from character.interactions import preset
from character.judge import Judge
from sessions.day_summary import DEFAULT_ROOT
from personal.memory import Memory
from personal.worklog import WorkLog, work_row_allowed
from models import plugin_state
from plugins.store import UserPlugins
from infra import paths, plugins
from infra.localtime import wall
from infra.urls import api_url_problem, is_loopback
from character.proactive import Proactive
from character.proactive_log import ProactiveLog
from character.signals import Signals
from character_agent.services.worklog_digest import project
from character.thoughts import Thoughts
from personal.rituals import Rituals
from sessions.logs import SessionLogs
from sessions.own import SessionManager, installed_argv, real_argv
from sessions.titles import clean as clean_title
from sessions import approval_hooks
from infra.platform import (COMPONENT_PLATFORM, MODEL_MEMORY, make_private_tree,
                            watch_parent as watch_parent_process)
from infra.secrets import ModelError
from infra.store import NewerStoreError, checkpoint, open_store
from sessions.tasks import TaskLedger
from infra.tokens import ensure_state_dir, read_token, write_secret
from traces.trace_store import TraceStore
from tools import agentic_complex, install_hooks
from motion.provider import GENERATE_TIMEOUT, HttpMotionProvider, ServiceError
from voice.providers.breeze_cpp_proc import BreezeSpeed, list_devices
from voice.providers.gsv_cpp_proc import VoiceSpeed
from voice.breeze_models import BreezeModels
from voice.reasons_generated import PLUGIN_OFF, START_FAILED
from voice.speech import TEXT_LANGUAGES
from voice.tuning import VoiceTuning, request_fields, speech_gain
from voice.voice_provider import (ENGINE_INFO, SERVICES, NoVoice, EngineVoice, VramHandoff, gsv_base,
                                  make_provider, without_character)

LOG = logging.getLogger(__name__)

# C9 `--describe`: the contract versions this agentd implements.
DESCRIBE = {"component": "agentd", "c1_contract": "v2.6", "c6_contract": C6_CONTRACT, "c8_protocol": C8_PROTOCOL,
            "c9_contract": "v1"}


def build_capture(feed, attention, state_dir, share_window_text, *, budget_db=None, budget_lock=None):
    """Local capture judgment, with no vision until main gives it the character agent's (see share_screenshots and share_background_screenshots)."""
    def focus():
        window = attention.focus() if attention is not None else None
        return None if window is None else {**window, "category": attention.app_category(window)}
    blacklist = attention.blacklist if attention is not None else Blacklist(paths.blacklist(state_dir))
    return CaptureManager(feed, blacklist, focus, paths.capture_log(state_dir),
                          judge_log=paths.capture_judge_log(state_dir), budget_db=budget_db, budget_lock=budget_lock,
                          spawn=lambda fn: threading.Thread(target=fn, daemon=True).start(), share_text=share_window_text,
                          app_category=attention.app_category if attention is not None else None)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=paths.AGENTD_PORT)
    parser.add_argument("--state-dir", default=paths.STATE_DIR_DEFAULT,
                        help="holds hook.token and ui-runtime.json (both 0600)")
    parser.add_argument("--bin-dir", help="the shell's <support>/bin; agentd removes MCP server entries that run its launcher "
                                          "only when given")
    parser.add_argument("--computer-control-socket", help="Companion native desktop JSONL socket; omitted disables MCP bridge")
    parser.add_argument("--privacy-config", help="Native config.json: the saved settings, read at start and on POST /settings/changed; the table defaults without it")
    parser.add_argument("--settings-defaulted", action="store_true",
                        help="the shell put its defaults in place of an unreadable config.json at this launch: no switch "
                             "in it is the user's, and startup deletes nothing")
    parser.add_argument("--hook-timeout", type=float, default=60.0,
                        help="PermissionRequest hook timeout configured in Claude/Codex")
    parser.add_argument("--margin", type=float, default=5.0,
                        help="approval deadline = hook timeout - margin")
    parser.add_argument("--character-catalog", type=Path,
                        help="verified CharacterLibrary/current.json; AGENTD_DEV_CATALOG when absent, else no library and no character")
    parser.add_argument("--character",
                        help="character id: card, lore, TTS voice; default: the catalog's default_character, "
                        "none for a library without characters")
    parser.add_argument("--harness-site", dest="harness_sites", action="append", default=[], metavar="ID=DIR",
                        help="component site directory for harness.pi (node/bin/node and pi-runtime/)")
    parser.add_argument("--tts-url", help="remote TTS service base URL, e.g. http://127.0.0.1:9888 over ssh -L")
    parser.add_argument("--tts-ssh-host", help="ssh host of the remote TTS whenever --tts-url is its tunnel")
    parser.add_argument("--tts-ensure-host",
                        help="ssh host that runs --tts-ensure-script to start the remote TTS host's service on demand")
    parser.add_argument("--tts-ensure-script", default=None,
                        help="script on the remote TTS host whose `ensure` starts the TTS and answers ready or fail")
    for service, interface in (("tts_api", "GPT-SoVITS /tts service"), ("tts_openai", "OpenAI-compatible speech service"),
                               ("tts_breeze", "Breeze server")):
        parser.add_argument(f"--{service}-url", help=f"{interface} base URL")
        parser.add_argument(f"--{service}-ssh-host", help=f"ssh host of the {interface} whenever --{service}-url is its tunnel")
        parser.add_argument(f"--{service}-ensure-host",
                            help=f"ssh host that runs --{service}-ensure-script to start the {interface} on demand")
        parser.add_argument(f"--{service}-ensure-script",
                            help=f"script on that host whose `ensure` starts the {interface} and answers ready or fail")
        parser.add_argument(f"--{service}-token-file", help=f"{interface} credential reference basename; default "
                            f"{service}-token beside the TTS one")
    parser.add_argument("--voice-provider",
                        choices=("gsv_cpp", "breeze_cpp", "breeze_api", "gsv_api", "openai_speech", "gsv_remote"),
                        default="breeze_cpp",
                        help="the TTS engine every character speaks through: breeze_cpp (default), the local Breeze "
                        "engine at --breeze-server on the current Breeze model; breeze_api, the Breeze server at "
                        "--tts_breeze-url; gsv_cpp, the local gsv.cpp engine; gsv_api, the GPT-SoVITS /tts service at --tts_api-url; openai_speech, the OpenAI-compatible "
                        "speech service at --tts_openai-url; or gsv_remote, the remote service at --tts-url")
    parser.add_argument("--gsv-server", help="gsv.cpp's gsv_server program; gsv_cpp is text only without it, "
                        "--gsv-sidecar-python and --gsv-sidecar-script")
    parser.add_argument("--breeze-server", help="Breeze-TTS-2.cpp's breeze-server program, the local Breeze engine")
    parser.add_argument("--gsv-sidecar-python", help="the Python that runs gsv.cpp's text sidecar")
    parser.add_argument("--gsv-sidecar-script", help="gsv.cpp's tools/text_sidecar.py")
    parser.add_argument("--gsv-variant", choices=("v5turbo", "v5dev"), default="v5turbo",
                        help="the base model every gsv_cpp voice runs on: v5turbo, 4 steps; v5dev, 32 steps with cfg")
    parser.add_argument("--motion-url", help="External motion generation service base URL; no generated motion without it")
    parser.add_argument("--motion-ssh-host",
                        help="ssh host of the motion service whenever --motion-url is its tunnel; part of its endpoint")
    parser.add_argument("--motion-ensure-host",
                        help="ssh host that runs --motion-ensure-script to start the motion service on demand")
    parser.add_argument("--motion-ensure-script",
                        help="script on the motion host whose `ensure` starts the service and answers ready or fail")
    parser.add_argument("--mocap-url", help="video mocap service base URL; no video mocap without it")
    parser.add_argument("--mocap-app", action="store_true",
                        help="use the mocap service installed as the component service.mocap, in place of --mocap-url")
    parser.add_argument("--mocap-ssh-host",
                        help="ssh host of the mocap service whenever --mocap-url is its tunnel; part of its endpoint")
    parser.add_argument("--mocap-ensure-host",
                        help="ssh host that runs --mocap-ensure-script to start the mocap service on demand")
    parser.add_argument("--mocap-ensure-script",
                        help="script on the mocap host whose `ensure` starts the service and answers ready or fail")
    parser.add_argument("--llm-url", help="OpenAI-compatible model API base URL, e.g. http://127.0.0.1:11434/v1; "
                        "the compatible provider is off without it")
    parser.add_argument("--llm-ssh-host",
                        help="ssh host of the model API whenever --llm-url is its tunnel; part of its endpoint")
    parser.add_argument("--llm-ensure-host",
                        help="ssh host that runs --llm-ensure-script to start the model API on demand")
    parser.add_argument("--llm-ensure-script",
                        help="script on the model API host whose `ensure` starts the API and answers ready or fail")
    parser.add_argument("--plugin-on", action="append", choices=plugins.DEFAULTS, default=[], metavar="ID")
    parser.add_argument("--plugin-off", action="append", choices=plugins.DEFAULTS, default=[], metavar="ID")
    parser.add_argument("--tts-token-file", default=os.environ.get("AAC_TTS_TOKEN_FILE"), help="TTS credential reference basename; default $AAC_TTS_TOKEN_FILE, "
                        "else tts-token in the app support directory")
    parser.add_argument("--ui-language", choices=("zh-Hans", "en", "ja"), default="zh-Hans",
                        help="the app's display language, which her replies follow while reply_language is auto")
    parser.add_argument("--ledger-root", default=DEFAULT_ROOT,
                        help="harness event ledger the day summaries read (read only)")
    parser.add_argument("--exit-with-parent", action=argparse.BooleanOptionalAction, default=True,
                        help="shut down cleanly when the process that started agentd exits; on by default")
    parser.add_argument("--component-index", help="URL of components-index.json; no component catalog "
                        "without it")
    parser.add_argument("--component-store", type=Path,
                        help="where downloaded components are installed; default: components in the local support dir")
    parser.add_argument("--describe", action="store_true",
                        help="print one JSON line with the contract versions and exit, touching no port or state dir")
    parser.add_argument("--reset-local-data", action="store_true",
                        help="POST /reset's deletion in --state-dir while no agentd runs; prints its JSON body as one "
                        "line and exits, 1 when it failed; the other arguments are not checked")
    args = parser.parse_args(argv)
    if args.reset_local_data:
        status, body = reset_local_data(Path(args.state_dir))
        print(json.dumps(body, sort_keys=True, separators=(",", ":")), flush=True)
        sys.exit(0 if status == 200 else 1)
    harness_sites = {}
    for pair in args.harness_sites:
        component, separator, directory = pair.partition("=")
        if not separator:
            parser.error("--harness-site: expected ID=DIR")
        if component != "harness.pi":
            parser.error(f"--harness-site: unknown harness component {component}")
        if component in harness_sites:
            parser.error(f"--harness-site: duplicate harness component {component}")
        if not Path(directory).is_absolute():
            parser.error("--harness-site: DIR must be an absolute directory")
        if not Path(directory).is_dir():
            parser.error(f"--harness-site: directory does not exist: {directory}")
        harness_sites[component] = directory
    args.harness_sites = harness_sites
    # Over http:// a bearer token, a voice service key or the index that pins every download's sha256 travels in the clear.
    for option, strip in (("--motion-url", True), ("--mocap-url", True), ("--llm-url", True), ("--tts-url", False),
                          ("--tts_api-url", False), ("--tts_openai-url", False), ("--tts_breeze-url", False),
                          ("--component-index", False)):
        attribute = option[2:].replace("-", "_")
        url = getattr(args, attribute)
        if url is None:
            continue
        problem = api_url_problem(url)
        if problem == "malformed":
            parser.error(f"{option}: expected an http:// or https:// URL without user information")
        if problem == "insecure":
            parser.error(f"{option}: http:// only to a local address; use https://")
        if strip:
            setattr(args, attribute, url.rstrip("/"))
    for service in ("tts", "tts_api", "tts_openai", "tts_breeze", "motion", "mocap", "llm"):
        host = getattr(args, f"{service}_ssh_host")
        if host is not None and (not host or any(c.isspace() for c in host) or getattr(args, f"{service}_url") is None):
            parser.error(f"--{service}-ssh-host: expected a host name, given with --{service}-url")
    args.settings_unread = args.settings_defaulted
    try:
        saved = saved_settings(args.privacy_config, SAVED_LIVE)
    except (OSError, ValueError):
        # Absent or unreadable, no switch is known: this run shares nothing and startup_privacy deletes nothing.
        args.settings_unread = True
        saved = saved_settings(None, SAVED_LIVE)  # the table's defaults: every sharing switch off
    for key, value in saved.items():
        setattr(args, {"proactive_speech": "proactive", "redact_sensitive": "redact"}.get(key, key), value)
    if args.describe:
        print(json.dumps(DESCRIBE, sort_keys=True, separators=(",", ":")))
        sys.exit(0)
    args.repository = characters.Repository(args.character_catalog)
    args.character = args.repository.startup(args.character)
    return args


def ensurer(service, host, script):
    """The ServiceEnsurer of --<service>-ensure-host and --<service>-ensure-script, or None without both."""
    from infra.service_ensure import ServiceEnsurer
    return ServiceEnsurer(service, host, script) if host and script else None


def service_endpoint(args, service):
    """The endpoint a service's credential belongs to: its --<service>-url and --<service>-ssh-host, "" when absent."""
    return {"url": getattr(args, f"{service}_url") or "", "ssh_host": getattr(args, f"{service}_ssh_host") or ""}


def clear_moved_credentials(state_dir, services):
    """services: {id: (endpoint, clear)}. Runs clear for each service whose endpoint differs from the one recorded at
    the last start, then records this start's endpoints; a service without a record is only recorded. clear returns
    False when the credential's settings could not be read: its old endpoint stays recorded for the next start."""
    path = Path(state_dir) / "service-endpoints.json"
    try:
        recorded = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        recorded = {}
    except (OSError, ValueError):
        recorded = None
    if not isinstance(recorded, dict):
        LOG.warning("service-endpoints.json unreadable; taken as absent")
        recorded = {}
    for service, (endpoint, clear) in services.items():
        if service in recorded and recorded[service] != endpoint:
            if not clear():
                LOG.warning("%s endpoint changed; credential kept until its settings read", service)
                continue
            LOG.warning("%s endpoint changed; credential cleared", service)
        recorded[service] = endpoint
    atomic_write_json(path, recorded)


def record_endpoint(state_dir, service, endpoint):
    """Records endpoint as service's last one: a credential the user saved this run belongs to it. Leaves a record
    that does not read as it is."""
    path = Path(state_dir) / "service-endpoints.json"
    try:
        recorded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if isinstance(recorded, dict):
        atomic_write_json(path, {**recorded, service: endpoint})


def flush_errors(server):
    """Writes the error counts whose minute is over, until agentd stops."""
    while not server._stopped.wait(WINDOW_S):
        server.errors.flush()


def startup_privacy(server):
    """What a switch that is off covers goes at startup: turning it off restarts agentd, and agentd may have been
    stopped then, so the first snapshot never sees the revocation. Only summaries that depend on a switch now off go,
    with what was derived from them. While config.json is absent, unreadable or the shell's defaults for an unreadable one,
    no switch is known to be off and nothing goes."""
    with server.consent.lock:
        permissions = server.consent.snapshot()[0]
        known = server.consent.known()
    if not known:
        LOG.warning("config.json absent, unreadable or replaced by defaults at startup: nothing deleted")
        return
    server.forget_rescoped_observations()
    if not permissions["typed_text"]:
        if server.attention is not None:
            server.attention.clear_typed_text()
        if server.timeline is not None:
            server.timeline.clear_typed_text()
    if not permissions["agent_sessions"] and server.attention is not None:
        server.attention.clear_agent_sessions()
    if not permissions["page_text"] and server.attention is not None:
        server.attention.clear_browser_text()
    # window_text may have been turned off, or the level narrowed past "focused", while agentd was stopped.
    if not permissions["window_text"] and server.timeline is not None:
        server.timeline.clear_trees()
    off = {kind for kind, on in permissions.items() if not on}
    worklog = server.stored_worklog()
    if off and worklog is not None:
        worklog.delete_permissions(off)
    if server.episodes is None:
        return
    if not off:
        return
    deleted = server.episodes.delete_permissions(off)
    server._forget_derived(deleted)
    if deleted:
        checkpoint(server.episodes)


def start_optional(server, name, start):
    """Run an optional subsystem's startup step; a failure goes to stderr and into server.degraded instead of ending
    agentd. Whether it started."""
    try:
        start()
    except Exception:
        LOG.exception("%s failed to start; running without it", name)
        server.degraded.append(name)
        return False
    return True


def use_voice(server, args, cid):
    """Makes cid's voice provider server.voice, its relay server.speech and its ensurer server.tts_ensurer, and probes
    an engine; server.voice_kind is the binding provider it was built for, None when the build failed. Only a remote
    engine with its URL given reads its service's credential. A failed build leaves the lines text only and "speech"
    in server.degraded."""
    server.voice_kind = None

    def build():
        kind = server.bindings.voice_provider
        service = SERVICES.get(kind)
        remote = service is not None and getattr(args, f"{service}_url")
        try:
            token = server.tts_credentials[service].get() if remote else None
        except ModelError as error:
            server.voice = NoVoice(str(error))
            server.degraded.append("speech")
            return
        if remote and token is None and kind == "gsv_remote":  # the other interfaces may run without a token
            server.errors.record("tts_token_missing", "no TTS token saved; set it in 设置 or run tools/tts_token.py ensure")
        # main() builds both before the voice; Breeze alone reads them.
        server.voice = make_provider(args, server.bindings, cid, server.registry.epoch, token,
                                     models=server.breeze_models, tuning=server.voice_tuning, muted=server.muted,
                                     hidden=not server.avatar["visible"], handoff=server.vram_handoff)
        server.voice_kind = kind
        if server.voice.relay() is not None:
            server.voice.relay().on_event = server.on_speech_event
            server.voice.relay().tuning = lambda: request_fields(server.voice_tuning.get(server.character))
            server.voice.relay().text_language = lambda: TEXT_LANGUAGES.get(server.reply_language_now())
            server.voice.relay().on_screen = lambda: server.character
            server.voice.relay().gain = lambda: speech_gain(server.voice_volume,
                                                            server.voice_tuning.get(server.character)["loudness_db"])
    if not start_optional(server, "speech", build):
        server.voice = NoVoice(START_FAILED)  # text-only, as without --tts-url
    server.speech, server.tts_ensurer = server.voice.relay(), server.voice.ensurer
    if isinstance(server.voice, EngineVoice):
        # The first line's audio goes through numpy; import it before that line, off the start path.
        threading.Thread(target=__import__, args=("voice.postprocess",), name="voice-import", daemon=True).start()
        server.voice.probe()


def follow_breeze_model(server, path):
    """BreezeModels' on_current under breeze_cpp: a running Breeze voice runs on the new current model at path and its
    state follows that model's start; with none (path None, before its file is deleted) her voice is rebuilt text only,
    its server stopped, and rebuilt again once a model is current. Under the voice rebuild's lock, which none of
    BreezeModels' callers holds."""
    with server._voice_lock:
        if server.voice_kind != "breeze_cpp" or server.rebuild_voice is None:
            return
        if path is not None and isinstance(server.voice, EngineVoice):
            server.voice.processes.set_model(path)
            server.voice.probe()
        else:
            server._rebuild_voice_locked()


def voice_speed(args, state_dir):
    """GET /capabilities' VoiceSpeed for the local engine --voice-provider names, when its program is given; else
    None."""
    if args.gsv_server and ENGINE_INFO[args.voice_provider].model == "gsv_base":
        return VoiceSpeed(args.gsv_server, state_dir)
    if args.breeze_server and args.voice_provider == "breeze_cpp":
        return BreezeSpeed(args.breeze_server, state_dir)
    return None


class HandedOff:
    """A motion client whose generate holds the graphics card through a VramHandoff, for at most its timeout."""

    def __init__(self, client, handoff):
        self.client, self.handoff = client, handoff

    def generate(self, *args, timeout=None, **kwargs):
        budget = GENERATE_TIMEOUT if timeout is None else timeout
        deadline = time.monotonic() + budget
        release = self.handoff.hold(budget)
        try:
            left = deadline - time.monotonic()
            if left <= 0:
                raise ServiceError("timeout")
            return self.client.generate(*args, timeout=left, **kwargs)
        finally:
            release()

    def warm(self, *args, **kwargs):
        """Nothing: its text encoder loads inside generate's hold, not beside a resident Breeze."""
        return None

    def __getattr__(self, name):
        return getattr(self.client, name)


def vram_handoff(args, server, generation):
    """The VramHandoff from server.voice's Breeze to local motion generation: while the motion_generation plug-in asks a
    motion service on this machine (--motion-url on loopback, no --motion-ssh-host), breeze_cpp speaks and a speech
    model sits in graphics memory (Windows); else None."""
    if not (generation and args.motion_url and is_loopback(args.motion_url) and args.motion_ssh_host is None
            and args.voice_provider == "breeze_cpp" and args.breeze_server and MODEL_MEMORY == "win_vram_gib"):
        return None
    return VramHandoff(lambda: server.voice, lambda: list_devices(args.breeze_server, args.state_dir),
                       lambda: plugins.on("voice"))


def warm_chat(agent):
    """Start agent's chat session on a thread of its own ahead of the first typed turn, now and after each settings
    change that closes it; a failure leaves that turn to start the session. The thread started now."""
    def warm():
        try:
            agent.prewarm()
        except ValueError as error:
            # A settings change meanwhile prewarms again; a shutdown needs no session.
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


def thought_work(server, allowed, cwds):
    """Up to 2 active cards of the cwds' projects with their next steps, and today's headline; allowed(row): the
    row's consents hold."""
    projects = {project(cwd) for cwd in cwds} - {None}
    cards = [c for c in server.worklog.tasks(("active",)) if c["project"] in projects and allowed(c)][:2]
    lines = [f"- Active task: {c['title']}" + (f"; next step: {c['next_step']}" if c["next_step"] else "") for c in cards]
    today = server.worklog.day(datetime.date.fromtimestamp(server.clock()).isoformat())
    if today is not None and today["headline"] and allowed(today):
        lines.append(f"Today so far: {today['headline']}")
    return "\n".join(lines)[:400]


def session_judge(server):
    """The registry snapshot and shown(row): whether the coding-session consent, pause and blacklist let her name the
    session of row, a registry session, outcome or approval card. Each is judged by _signals_allowed with the name
    /rename gave it, else its kept title, and goes with its registry session; one the session logs hid by a prompt
    stays out."""
    snapshot, titles, logs = server.registry.snapshot(), server.registry.titles(), server.session_logs

    def allowed(row):
        named = clean_title(logs.title(row["source"], row["session_id"])) if logs is not None else None
        return server._signals_allowed({**row, "title": named or titles.get(row["display_session"])}) \
            and not (logs is not None and logs.hidden(row["source"], row["session_id"]))

    hidden = {s["display_session"] for s in snapshot["sessions"] if not allowed(s)}
    return snapshot, lambda row: row["display_session"] not in hidden and allowed(row)


def named_sessions(server, judged=None):
    """The registry snapshot with only the sessions and outcomes session_judge shows; judged: a session_judge result."""
    snapshot, shown = judged or session_judge(server)
    return {**snapshot, "sessions": [s for s in snapshot["sessions"] if shown(s)],
            "outcomes": [o for o in snapshot["outcomes"] if shown(o)]}


def main(secret_store=None):
    started = last = time.perf_counter()
    steps = []

    def step(name):
        nonlocal last
        now = time.perf_counter()
        steps.append((name, now - last))
        last = now

    os.umask(0o077)
    class TimestampedStderr:
        def __init__(self, stream):
            self.stream, self.start, self.turn = stream, True, None
            self.lock = threading.Lock()

        def write(self, text):
            with self.lock:
                for part in text.splitlines(keepends=True):
                    if self.start:
                        self.stream.write(f"{wall()} pid={os.getpid()} ")
                        # A traceback's indented lines continue the line above and stay untagged.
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

    # The shell reads both pipes as UTF-8; on Windows they would be in the ANSI code page, which lacks characters a user's
    # name, and so the paths printed below, can have.
    sys.stdout.reconfigure(encoding="utf-8"); sys.stderr.reconfigure(encoding="utf-8")
    sys.stderr = TimestampedStderr(sys.stderr)
    # The stream stamps each line with its time and pid; INFO and above, so logger.info lines reach agentd.log.
    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)  # one INFO line per request, with its URL
    parent = os.getppid()
    args = parse_args()
    plugins.resolve(args.plugin_on, args.plugin_off)
    light = plugins.on("light_ai")
    awareness = plugins.on("screen_awareness")
    needs_runtime = light or awareness or any(plugins.on(i) for i in (
        "screen_reading", "screen_live", "daily_brief", "personal_agent", "harness_bridge"))
    interaction = preset(args.interaction_preset)
    step("open.args")
    state_dir = Path(args.state_dir)
    ensure_state_dir(state_dir)
    make_private_tree(state_dir)
    from infra.platform import secret_store as system_store
    from voice.credential import TtsCredential
    if secret_store is None:
        secret_store = system_store(state_dir)
    step("open.secret_store")
    hook_path = paths.hook_token(state_dir)
    if not hook_path.exists():
        write_secret(hook_path, secrets.token_urlsafe(24) + "\n")
    hook_token = read_token(hook_path)
    ui_token = secrets.token_urlsafe(24)
    events_token = secrets.token_urlsafe(24)
    integration_token = secrets.token_urlsafe(24) if plugins.on("external_access") else None
    repository = args.repository
    db = paths.agentd_db(state_dir)
    try:
        store_db = open_store(db)
    except NewerStoreError as error:
        # The shell reads this last `error:` line as the failure; restarting cannot help.
        print(f"error: {error.code}: {error}", file=sys.stderr, flush=True)
        raise SystemExit(2)
    store_lock = store_db._idle_lock
    step("open.store")
    memory = Memory(store_db, lock=store_lock)
    step("open.memory")
    from models.model_backends import ModelSettings
    from brain.provider import Mouth
    models = ModelSettings(state_dir, secret_store, llm_url=args.llm_url,
                           llm_ensurer=ensurer("llm", args.llm_ensure_host, args.llm_ensure_script)) if needs_runtime else None
    from motion.settings import MotionSettings
    from mocap.settings import MocapSettings
    motion_settings = MotionSettings(state_dir, secret_store)
    mocap_settings = MocapSettings(state_dir, secret_store)
    moved = {
        "motion": (service_endpoint(args, "motion"), motion_settings.clear_token),
        "mocap": (service_endpoint(args, "mocap"), mocap_settings.clear_token),
    }
    if models is not None:
        moved["llm"] = (service_endpoint(args, "llm"), lambda: models.clear_key("compatible"))
    clear_moved_credentials(state_dir, moved)
    if models is not None:
        models.key_saved = lambda: record_endpoint(state_dir, "llm", service_endpoint(args, "llm"))
    step("open.model_settings")
    from brain.egress import EgressPolicy
    # One policy for every model call, so the diagnostics see one set of mask counts.
    egress = EgressPolicy(redact=args.redact)
    from models.usage import UsageMeter
    usage = UsageMeter(store_db, lock=store_lock)
    step("open.usage")
    def motion_phrases(cid):
        """The phrases of cid's game gestures for the [motion:] rule; none for the development sources."""
        from motion import catalog
        try:
            root = repository.package(cid).root
        except ValueError:
            return []
        return catalog.phrases(catalog.load(root))
    factory = lambda cid: Mouth(persona=repository.card_file(cid), lore=repository.lore_file(cid),
                                motion_phrases=motion_phrases(cid))  # noqa: E731
    # No character: no mouth, and the routes in api.handler.CHARACTER_ROUTES answer 409 no_character.
    chat = light or plugins.on("harness_bridge")
    mouth = factory(args.character) if chat and args.character is not None else None
    mouth_off = "no_character" if args.character is None else "plugin_off"
    step("open.mouth")
    # The shell passes <support>/tts-token, so its logs folder is beside it (C9, C10).
    logs = Path(args.tts_token_file).parent / "logs" if args.tts_token_file else state_dir / "logs"
    errors = ErrorLog(appender(logs / ERROR_FILE))
    attention = AttentionStore(paths.attention_db(state_dir), Blacklist(paths.blacklist(state_dir), errors)) \
        if awareness else None
    step("open.attention")
    server = AgentdServer(("127.0.0.1", args.port), hook_token, ui_token,
                          broker=ApprovalBroker(args.hook_timeout, args.margin),
                          gate=Gate(enabled=args.proactive, interaction=interaction, state_scale=lambda: server.state_view.comment_scale(), db=store_db, db_lock=store_lock),
                          mouth=mouth, events_token=events_token, integration_token=integration_token,
                          attention=attention, share_page_text=awareness and args.share_page_text,
                          interaction=interaction, repository=repository, character=args.character)
    # The socket is bound: /health answers from here while the rest starts; daemon, so a fatal init error still exits.
    server.state_dir = state_dir
    server.user_plugins = UserPlugins(state_dir / "plugins", lambda: plugin_state.account(server))
    server.user_plugins.scan()
    server.errors = errors
    threading.Thread(target=flush_errors, args=(server,), daemon=True).start()
    server.inbox.keep(state_dir / "inbox.json", os.environ.get("AGENTD_SHELL_LAUNCH"))
    threading.Thread(target=server.inbox.follow, args=(server.feed, server._stopped), name="inbox", daemon=True).start()
    threading.Thread(target=server.stack_view.follow, args=(server.feed, server._stopped), name="stack", daemon=True).start()
    step("open.server")
    server.startup_stage, server.degraded = "init", []
    # A previous run's files would hand clients its tokens until publishing writes this run's.
    runtime_files = (paths.ui_runtime(state_dir), paths.events_runtime(state_dir), paths.integration_runtime(state_dir))
    for stale in runtime_files:
        stale.unlink(missing_ok=True)
    serving = threading.Thread(target=server.serve_forever, daemon=True)
    serving.start()
    step(server.startup_stage)
    server.startup_stage = "storage"
    if awareness:
        server.timeline = Timeline(paths.timeline_db(state_dir), attention.blacklist)
    server.mouth_factory = factory if chat else None
    server.models = models
    if plugins.on("screen_live"):
        from live.credential import LiveCredential
        server.live_key = LiveCredential(state_dir, secret_store)
        server.live.blacklist = attention.blacklist if attention is not None else Blacklist(paths.blacklist(state_dir), errors)
    server.privacy_config = args.privacy_config
    server.consent.unread_at_start = args.settings_unread
    server.muted = args.mute
    server.voice_volume = args.voice_volume
    server.ui_language = args.ui_language
    if chat or plugins.on("personal_agent"):
        history = History(store_db, lock=store_lock, character_id=server.character)
        for turn_id, source in history.recover():  # before this process begins a turn of its own
            errors.record(RESTARTED, f"{source} turn failed: {RESTARTED}", turn_id=turn_id)
        server.history = history
    step("storage.history")
    if light:
        server.proactive_log = ProactiveLog(store_db, lock=store_lock)
        server.proactive_log.prune()
    lists = server.stored_blacklist()
    memory.blacklist = lists
    if light or plugins.on("daily_brief"):
        server.episodes = Episodes(store_db, lock=store_lock, blacklist=lists)
    if plugins.on("daily_brief"):
        server.worklog = WorkLog(store_db, lambda: server.character, lock=store_lock, blacklist=lists)
    if plugins.on("personal_agent"):
        server.tasks = TaskLedger(store_db, lock=store_lock)
        server.tasks.on_change = lambda t: server.feed.publish("task", {"task_id": t["task_id"], "state": t["state"]})
    server.ledger_root = args.ledger_root
    server.memory = memory
    server.load_pause()
    server.focus = Focus(paths.focus(state_dir), clock=lambda: server.clock(),
                         language=lambda: server.character_agent.semantic.reply() if server.character_agent else None)
    server.gate.focus = server.focus.running()
    server.user_now.set_overrides(focus_timer=server.gate.focus)
    step("storage.focus")
    server.load_receipts(store_db, lock=store_lock)
    step("storage.load_receipts")
    server.trace = TraceStore(store_db, lock=store_lock, producer_epoch=server.registry.epoch, retention=server.history_retention)
    server.desk = DeskLog(store_db, lock=store_lock, retention=server.history_retention)
    step("storage.trace")
    if attention is None and plugins.on("daily_brief"):
        server.her_tally = AttentionStore(paths.attention_db(state_dir), Blacklist(paths.blacklist(state_dir), errors))
    if server.tally is not None:
        server.tally.retention = server.history_retention
    server.spatial.director.parked = lambda on: server.desk.span("edge", on)
    from motion.performer import Performer
    from mocap.installed import COMPONENT, Server as InstalledMocap
    from mocap.service import MocapService
    generation = plugins.on("motion_generation")
    server.vram_handoff = vram_handoff(args, server, generation)
    # Off, the performer plays the game's motions only: without a service URL or ensurer it never reaches the service.
    server.motion = Performer(motion_settings, server.registry.publish_event,
                              lambda: server.characters.package(server.character), state_dir / "motion-cache",
                              offer=server.spatial.offer, stage=lambda: server.spatial.motion_stage(), trace=server._trace,
                              generation=server.spatial.generation,
                              client=None if server.vram_handoff is None
                              else HandedOff(HttpMotionProvider(), server.vram_handoff),
                              service_url=args.motion_url if generation else None,
                              ensurer=ensurer("motion", args.motion_ensure_host, args.motion_ensure_script) if generation else None)
    server.spatial.asked_acting = server.motion.acting
    if generation:
        from motion.ambient import Ambient
        server.spatial.director.ambient = Ambient(server.motion, lambda: effective(server)["motion"]["driver"],
                                                  lambda: server.turn_generation,
                                                  lambda: server.user_now.snapshot()["stage"])
    server.component_store = ComponentStore(args.component_store or paths.local_support_dir(state_dir) / "components")
    server.mocap = MocapService(mocap_settings,
                                lambda: server.characters.package(server.character), state_dir / "mocap-cache",
                                service_url=args.mocap_url,
                                ensurer=ensurer("mocap", args.mocap_ensure_host, args.mocap_ensure_script),
                                installed=InstalledMocap(state_dir / "mocap-run", lambda: server.component_store.payload(COMPONENT))
                                if args.mocap_app else None) \
        if plugins.on("motion_capture") else None
    step("storage.motion")
    server.bindings = Bindings(state_dir, repository, lambda: server.motion.settings.backend, args.voice_provider)
    server.voice_tuning = VoiceTuning(state_dir)
    server.component_index = ComponentIndex(args.component_index, COMPONENT_PLATFORM)
    start_optional(server, "components", server.component_store.clean)
    step("storage.component_store")
    server.character_voice_enabled = args.character is not None and server.bindings.voice(args.character) is not None
    if mouth is not None:
        from character.binding import motion_service_available
        mouth.refresh_system(effective(server), service_available=motion_service_available(server))
    step("storage.mouth")
    if generation:
        server.motion.prewarm(server.motion.settings.backend if args.character is None else effective(server)["motion"]["driver"])
    if args.character is not None:  # without a character server.state stays None and records nothing
        server.state = CharacterState(store_db, lambda cid: repository.load_card(cid).get("state_profile"))
        server.state.retention = server.history_retention
        server.state.use(args.character)
    step("storage.state")
    server.spatial.director.state = server.state_view
    server.spatial.stage = lambda: server.user_now.snapshot()["stage"]
    server.spatial.avatar_visible = lambda: server.avatar["visible"]
    server.spatial.keep(paths.spatial(state_dir))
    if mouth is not None:
        server.load_window()
    server.egress, server.usage = egress, usage
    egress.on_masked = server.egress_masked
    usage.language = server.reply_language_code
    usage.on_near_cap = lambda headline: server.announce({
        "ts": server.clock(), "level": "P2", "kind": "usage_near_cap", "headline": headline, "project": None,
        "session_id": None, "detail": None, "origin": None})
    from character_agent.integration import CharacterAgentController
    from character_agent.services.semantic import SemanticJudge, SemanticVision
    server.share_typed_text = awareness and args.share_typed_text
    server.share_agent_sessions = plugins.on("coding_sessions") and args.share_agent_sessions
    server.share_screenshots = args.share_screenshots
    server.share_background_screenshots = awareness and args.share_background_screenshots
    if awareness or plugins.on("screen_reading"):
        capture = build_capture(server.feed, attention, state_dir, args.share_window_text,
                                budget_db=store_db, budget_lock=store_lock)
        if server.share_screenshots or server.share_background_screenshots:
            # The screenshot grants must hold before startup_privacy and the controller read them; its service comes after.
            capture.vision = SemanticVision(None)
        server.capture = capture
    elif plugins.on("computer_use") and not plugins.on("screen_live"):
        # A fresh profile needs the shell's privacy rules even when it has no observation stores.
        Blacklist(paths.blacklist(state_dir), errors)
    step("storage.capture")
    startup_privacy(server)
    step(server.startup_stage)
    server.startup_stage = "character_agent"
    if needs_runtime:
        server.character_agent = CharacterAgentController(server, state_dir, harness_sites=args.harness_sites,
                                                          secrets=secret_store)
        step("character_agent.controller")
        usage.limits = server.character_agent.settings.snapshot  # the daily caps and the unpriced rate
        from character_agent.services.runtime_notice import RuntimeNotice
        server.runtime_notice = RuntimeNotice(server.character_agent.runtime_snapshot, server.feed.publish)
        # A ChatGPT sign-in ends in the browser, on the sign-in's own listener rather than an agentd write.
        server.models.auth.on_change = server.runtime_notice.poke
        step("character_agent.runtime_notice")
    else:
        conversation_deletion.recover(store_db, store_lock, paths.runs_db(state_dir))
        step("character_agent.conversation_deletion")
    if plugins.on("harness_bridge"):
        server.character_agent.discovery.warm()  # the runtime probes take seconds; the main window reads them first
    step("character_agent.discovery")
    if awareness:
        from observation.facing_decisions import FacingDecisions
        server.facing_decisions = FacingDecisions()
    step("character_agent.facing_decisions")
    if server.capture is not None and server.capture.vision is not None:
        server.capture.vision.service = server.character_agent.semantic
    step(server.startup_stage)
    server.startup_stage = "observation"
    if awareness:
        server.capture.on_image=server.character_agent.observations.ingest_image
        server.capture.budget.min_interval=5
        server.capture.budget.per_hour=120
        server.capture.budget.per_day=1500
        start_optional(server, "observations", server.character_agent.observations.start)
    step(server.startup_stage)
    server.startup_stage = "sessions"
    # Her desktop tools read with either plug-in on; desktop_act and desktop_verify come with computer_use (integration).
    if (plugins.on("screen_reading") or plugins.on("computer_use")) and args.computer_control_socket:
        server.computer_control = ComputerControlConfig(endpoint_path(args.computer_control_socket))
    if args.computer_control_socket:  # reading and pointing need screen_reading only, which each turn checks
        server.guide.client = ComputerControlClient(ComputerControlConfig(endpoint_path(args.computer_control_socket)),
                                                    GUIDE_SESSION)
    step("sessions.computer_control")
    if plugins.on("coding_sessions") or plugins.on("personal_agent"):
        server.sessions = server.dispatcher.sessions = SessionManager(
            server.broker, server.announce, state_dir, f"http://127.0.0.1:{server.server_port}", hook_token,
            args.hook_timeout, argv=installed_argv(server.character_agent.program) if server.character_agent else real_argv,
            store=store_db, computer_control=server.computer_control if plugins.on("computer_use") else None,
            reply_language=server.reply_language_code, egress=egress)
        server.sessions.on_change = lambda ev: server.feed.publish("session", ev)
        server.registry.on_session = server.sessions.on_change
        server.sessions.tasks = server.dispatcher.tasks = server.tasks
    step("sessions.session_manager")
    voice_on = plugins.on("voice")
    if voice_on and args.tts_url:
        step(server.startup_stage)
        server.startup_stage = "speech"

    # The voice steps below run in speech when it was set, else still in sessions.
    server.tts_credentials = {service: TtsCredential(getattr(args, f"{service}_token_file")
                                                     or paths.TTS_TOKEN_FILE.with_name(f"{service}-token"), secret_store)
                              for service in SERVICES.values()}
    step(f"{server.startup_stage}.tts_credentials")
    # Read by GET /capabilities even with the plug-in off, so a slow machine can say so before voice is turned on.
    server.voice_speed = voice_speed(args, state_dir)
    step(f"{server.startup_stage}.voice_speed")
    server.breeze_models = BreezeModels(paths.local_support_dir(state_dir),
                                        lambda: saved_value(args.privacy_config, "voice_model_source"),
                                        on_current=lambda path: follow_breeze_model(server, path))
    step(f"{server.startup_stage}.breeze_models")
    # The /voice/base routes manage it under any engine; the gsv_cpp provider gets this same object.
    server.gsv_base = gsv_base(args)
    step(f"{server.startup_stage}.gsv_base")
    if not voice_on:
        server.voice = NoVoice(PLUGIN_OFF)
    else:
        server.tts_urls = {service: getattr(args, f"{service}_url") for service in SERVICES.values()}
        server.gsv_variant = args.gsv_variant
    if voice_on and args.character is not None:
        use_voice(server, args, args.character)
        server.rebuild_voice = lambda cid: use_voice(server, args, cid)
    elif voice_on:
        server.voice = without_character(args)
    step(f"{server.startup_stage}.voice_provider")
    server.startup_stage = "recovery"
    if server.tasks is not None:
        start_optional(server, "recover_tasks", server.recover_tasks)  # once the voice is set up, so its announcements can be spoken
    commitments = Commitments(store_db, lock=store_lock)
    # server.commitments stays None on a failure, which the reminder routes and ticks answer as unavailable
    start_optional(server, "recover_commitments", lambda: server.recover_commitments(commitments))
    step(server.startup_stage)
    server.startup_stage = "memory"
    if light:
        start_optional(server, "memory_pipeline", server.character_agent.memory_pipeline.start)
    if plugins.on("daily_brief"):
        start_optional(server, "worklog", server.character_agent.worklog.start)
    step(server.startup_stage)
    server.startup_stage = "behavior"
    if plugins.on("coding_sessions"):
        server.hook_files = {"claude": Path(paths.CLAUDE_SETTINGS).expanduser()}  # tools/install_hooks.py default

        def logged(event, body):
            if server.observe_agent_event(event, body, logged=True):
                server.presence_feed.poke()
        server.session_logs = SessionLogs(logged, hides=server.title_hidden)
        server.sync_session_logs()  # runs only while sharing coding sessions is on and nothing pauses observation
    else:
        # With the plug-in off its settings row is disabled, so nothing else can disconnect this hook.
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
                    removed = agentic_complex.uninstall(client, args.bin_dir, state_dir)
                except (ValueError, OSError) as e:
                    LOG.info("left the %s MCP server in %s: %s", agentic_complex.NAME, agentic_complex.config_path(client), e)
                else:
                    if removed:
                        LOG.info("removed the %s MCP server from %s because external access is off",
                                 agentic_complex.NAME, agentic_complex.config_path(client))
        # The claude CLI can take seconds.
        threading.Thread(target=remove_mcp_entries, name="mcp-entry-removal", daemon=True).start()
    server.rituals = Rituals(store_db, memory=memory, character=lambda: server.character, lock=store_lock,
                             summary=server.day_session_summary if plugins.on("daily_brief") else None,
                             arc=server.day_arc if plugins.on("daily_brief") else None, on_change=server.ritual_check,
                             greeted=server.returning.welcomed_on)
    if awareness and light:
        server.proactive = Proactive(attention, server.gate, server.feed.publish,
                                     lambda: server.live.active() or server.busy(),
                                     judge=Judge(SemanticJudge(server.character_agent.semantic, "proactive_decide"),
                                                 paths.proactive_judge_log(state_dir)), activity=server.activity, claim=server.claim_line,
                                     sessions=lambda: named_sessions(server),
                                     log=server.proactive_log, user=server.user_title,
                                     language=server.character_agent.semantic.reply,
                                     absence=lambda: server.user_now.snapshot()["absence"],
                                     presence=lambda: server.user_now.snapshot()["presence"],
                                     work=(lambda cwds: thought_work(server, lambda row: work_row_allowed(server, row), cwds)) if server.worklog else None)

    if light:
        server.thoughts = Thoughts(server.gate, server._proactive_publish, server.character_agent.semantic,
                                   scene=server.activity, context=server._attention_context,
                                   sessions=lambda: named_sessions(server),
                                   consent=server.page_text_allowed,
                                   egress=egress, work=(lambda cwds: thought_work(server, lambda row: work_row_allowed(server, row), cwds)) if server.worklog else None,
                                   log=server.proactive_log, user=server.user_title,
                                   presence=lambda: server.user_now.snapshot()["presence"])
        server.thoughts.on_decision = server._decision

    def interpreted(character, body):
        """The continuous interpreter's committed analysis of the shown character reaches her thoughts and lines."""
        if character == server.character:
            server.thoughts.interpreted(body)
            server.proactive.interpreted(body)

    if server.proactive is not None:
        server.character_agent.observations.listeners.append(interpreted)

    if light:
        server.signals = Signals(server.gate, server.thoughts, server.registry, sessions=server.sessions,
                                 presence=lambda: server.user_now.snapshot()["presence"],
                                 allowed=lambda row: server.attention is not None and server._signals_allowed(row),
                                 pending=server.broker.pending, clock=server.clock, worklog=server.worklog,
                                 semantic=server.character_agent.semantic,
                                 report_time=server.rituals.report_time, egress=egress,
                                 work_allowed=lambda row: work_row_allowed(server, row),
                                 absent=lambda: server.user_now.snapshot()["absence"] is not None,
                                 look=lambda app: server.spatial.computer_use(
                                     app, server.attention.front_window(app) if server.attention else None))
    server.behavior = Behavior(server.registry.set_activity, server._decision, routine=server.spatial.director.routine,
                               state=server.state_view)
    # the Director decides her body activity on the behavior snapshot and publishes it through her Behavior
    server.spatial.director.behavior, server.spatial.director.facts = server.behavior, server.situation
    if server.capture is not None:
        server.capture.judge.on_decision = server._decision
    if server.proactive is not None and server.proactive.judge is not None:
        server.proactive.judge.on_decision = server._decision
    if server.character_agent is not None:
        server.character_agent.semantic.on_usage = server._decision
    server.spatial_thread = threading.Thread(target=server.spatial.run, args=(server._stopped, server.polls_paused),
                                             daemon=True)
    server.spatial_thread.start()
    threading.Thread(target=server.presence_feed.run, args=(server._stopped,), daemon=True).start()
    threading.Thread(target=server.user_now.run, args=(server._stopped,), daemon=True).start()
    # shutdown_cleanly waits for serve_forever to return, so it cannot run inside the handler.
    stop = lambda *_: threading.Thread(target=server.shutdown_cleanly).start()  # noqa: E731
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    if args.exit_with_parent:
        watch_parent_process(parent, lambda: threading.Thread(target=server.shutdown_cleanly).start())
    if chat and args.character is not None and server.character_agent is not None:
        warm_chat(server.character_agent)
    step(server.startup_stage)
    server.startup_stage = "publishing"
    # Written once every route answers: tools wait for these files before their first request.
    runtime = paths.ui_runtime(state_dir)
    base_url = f"http://127.0.0.1:{server.server_port}"
    for path, key, token in ((runtime, "ui_token", ui_token), (paths.events_runtime(state_dir), "events_token", events_token),
                             (paths.integration_runtime(state_dir), "integration_token", integration_token)):
        if token:  # no integration token while external access is off
            write_secret(path, json.dumps({"schema": 1, "base_url": base_url, key: token}, indent=2))
        else:
            path.unlink(missing_ok=True)
    step(server.startup_stage)
    server.startup_stage = "ready"
    LOG.info("STARTUP total=%d %s", round((last - started) * 1000),
             " ".join(f"{name}={round(seconds * 1000)}" for name, seconds in steps))
    print(f"agentd listening on 127.0.0.1:{server.server_port}; hook token: {hook_path.resolve()}; "
          f"ui runtime: {runtime.resolve()}; character: {args.character}; "
          f"mouth: {'on' if mouth else f'off ({mouth_off})'}",
          flush=True)
    try:
        while serving.is_alive():  # a timed join lets the main thread take signals
            serving.join(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        for published in runtime_files:
            published.unlink(missing_ok=True)
        if models is not None:
            models.auth.cancel()
        server.shutdown_cleanly()
        server.voice.close()
        if server.mocap is not None:
            server.mocap.close()
        server.server_close()
        server.errors.flush(everything=True)
    print("agentd: shut down cleanly", file=sys.stderr, flush=True)
