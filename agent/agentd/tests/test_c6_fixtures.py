"""The GET body of each route_registry entry with a `response` schema fits it as an in-process agentd answers, a body
that breaks a route's `request` schema is answered 400, and one that fits it gets no 500 and a reply that fits."""
import datetime
import io
import json
import os
from pathlib import Path
import random
import re
import socket
import sys
import tempfile
import threading
import time
import traceback
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import quote
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.schema import problems
from infra.secrets import MemorySecrets
from support import enable_plugins, dev_character
from brain.egress import EgressPolicy  # noqa: E402
from brain.provider import Mouth  # noqa: E402
from character_agent.integration import CharacterAgentController  # noqa: E402
from character_agent.services.observation_briefs import window  # noqa: E402
from character.character_state import CharacterState  # noqa: E402
from personal.commitments import Commitments  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from sessions.own import OwnSession, SessionManager  # noqa: E402
from personal.history import History  # noqa: E402
from personal.memory import Memory  # noqa: E402
from fsutil import atomic_write_json  # noqa: E402
from models.model_backends import ModelSettings  # noqa: E402
from models.usage import UsageMeter  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import NO_LOG, NO_SESSIONS, add_episode, deny_blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from personal.rituals import Rituals  # noqa: E402
from character.proactive import Proactive  # noqa: E402
from route_registry import (CHARACTER_BINDING_PATH, CHARACTER_MOTION_GROUPS_PATH, CHARACTER_VOICE_BREEZE_PATH,  # noqa: E402
                            CHARACTER_VOICE_PATH, CHARACTER_VOICE_REFERENCES_PATH, REGISTRY)
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
from test_character_agent_runtime import FakeSession  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from observation.timeline import Timeline  # noqa: E402
import test_integration_routes  # the module, not its TestCase, so unittest does not collect its tests here again
from test_plugin_routes import request
from test_route_registry import SAMPLES, concretise
from test_user_plugins import EXAMPLE as PLUGIN_EXAMPLE, package
from test_worklog_http import seed_worklog
from plugins.store import UserPlugins  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.breeze_models import BreezeModels  # noqa: E402
from voice.credential import TtsCredential  # noqa: E402
from voice.tuning import VoiceTuning  # noqa: E402
from voice.voice_provider import SERVICES, gsv_base  # noqa: E402
from live.credential import LiveCredential  # noqa: E402
from character.binding import Bindings  # noqa: E402
from components.index import Index as ComponentIndex  # noqa: E402
from components.store import Store as ComponentStore  # noqa: E402
from infra.platform import COMPONENT_PLATFORM  # noqa: E402
from infra.request_schemas_generated import REQUEST_SCHEMAS  # noqa: E402
from api.handler import Handler  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "fixtures"
SCHEMAS = FIXTURES.parent / "schemas"
HOOK, UI, EVENTS, INTEGRATION = "hook-token", "ui-token", "events-token", "integration-token"
TOKENS = {"hook_token": HOOK, "ui_token": UI, "events_token": EVENTS, "integration_token": INTEGRATION}
PROFILE = "00000000-0000-4000-8000-000000000001"


def schema(name):
    return json.loads((SCHEMAS / name).read_text(encoding="utf-8"))


def at(value, path):
    """The values at a dotted path; a "[]" part steps into each array item."""
    values = [value]
    for part in path.split("."):
        name = part.removesuffix("[]")
        values = [v[name] for v in values if isinstance(v, dict) and name in v]
        if part.endswith("[]"):
            values = [item for v in values if isinstance(v, list) for item in v]
    return values


# One body per request schema that breaks it, and the first path agentd names.
BAD_BODIES = {
    "plugins-install-decision.json": ({"confirm": "yes"}, "confirm"),
    "plugin-action.json": ({"typed": "hi", "tools": True}, "tools"),
    "privacy-sync.json": ({"revoke": ["camera"]}, "revoke[0]"),
    "voice-test.json": ({"url": 9880}, "url"),
    "blacklist-mode.json": ({"mode": "block"}, "mode"),
    "behavior-user-play.json": ({}, "$"),
    "interaction-record.json": ({"kind": "kick"}, "kind"),
    "observation-meeting.json": ({"on": 1}, "on"),
    "character-state-switch.json": ({"affects_behavior": None}, "affects_behavior"),
    "memory-paused.json": ([], "$"),
    "agent-artifact-revert-request.json": ({"run_id": "r", "path": "a.md", "expected_version": "2"}, "expected_version"),
    "agent-delivery-opened-request.json": ({"artifact_id": 1}, "artifact_id"),
    "agent-delivery-receipt-request.json": ({"expected_revision": 1}, "$"),
    "agent-task-decision-request.json": ({"expected_revision": 1, "generation": 1, "delivery_id": None}, "delivery_id"),
    "agent-goal-request.json": ({"title": "t", "objective": "o", "due": 1}, "due"),
    "agent-goal-update-request.json": ({"expected_version": 1, "state": "done"}, "state"),
    "agent-interaction-request.json": ({"expected_version": "1"}, "expected_version"),
    "agent-job-request.json": ({"title": "t"}, "$"),
    "agent-job-action-request.json": ({"use_current_backend": "yes"}, "use_current_backend"),
    "agent-run-cancel-request.json": ({"generation": True}, "generation"),
    "agent-scope-request.json": ({"output_root": "/tmp"}, "$"),
    "agent-scope-revoke-request.json": ([], "$"),
    "agent-web-search-request.json": ({"provider": "google"}, "provider"),
    "annotation-gone-request.json": ({"id": "a", "reason": "closed"}, "reason"),
    "annotation-pressed-request.json": ({"id": 1}, "id"),
    "approval-decision-request.json": ({"decision": "allow", "generation": 1, "note": "x"}, "note"),
    "character-task-request.json": ({"text": 1}, "text"),
    "commitment-seen-request.json": ({"revision": "2"}, "revision"),
    "conversation-action-request.json": ({"text": 1}, "text"),
    "conversation-create-request.json": ({"title": 1}, "title"),
    "conversation-update-request.json": ({"title": "t"}, "$"),
    "feedback-request.json": ({"line_id": "l", "value": "great"}, "value"),
    "focus-request.json": ({"minutes": 2.5}, "minutes"),
    "gift-request.json": ({"action_id": 5}, "action_id"),
    "look-preview-request.json": ({"code": "x", "detail": None, "records": [],
                                   "app": {"version": "1", "os": "m", "processes": {"a": 1}}}, "app.processes.a"),
    "look-request.json": ({"code": "x", "items": [{"id": "logs", "text": "t"}]}, "items[0].id"),
    "say-request.json": ({"text": "hi", "look": "yes"}, "look"),
    "session-start-request.json": ({"target": "gemini", "cwd": "/tmp", "prompt": "p"}, "target"),
    "session-update-request.json": ({"expected_version": 1, "pinned": "yes"}, "pinned"),
    "tap-request.json": ({"count": "2"}, "count"),
    "task-understanding-correction-request.json": ({"revision": 1, "action": "reject", "text": "x"}, "action"),
    "trace-events-request.json": ({"events": {}}, "events"),
    "turn-cancel-request.json": ({"reason": "stop"}, "reason"),
    "desktop-sessions-seen-request.json": ({"session_id": 7}, "session_id"),
    "desktop-inbox-unread-request.json": ({"kind": "card", "id": "c1", "text": "x"}, "kind"),
    "desktop-inbox-read-request.json": ({"all": False}, "all"),
    "stack-card-presented-request.json": ({"posted": "yes"}, "posted"),
    "schedules-request.json": ({"title": "日报", "instruction": "总结"}, "$"),
    "schedule-request.json": ({"pause": True}, "pause"),
    "integration-line-request.json": ({"text": 1}, "text"),
    "integration-motion-request.json": ({"phrase": "nods her head", "source": "codex"}, "source"),
    "integration-reminders-request.json": ({"text": "交周报", "due_at": "tomorrow"}, "due_at"),
    "integration-memory-request.json": ({"text": "生日是五月", "kind": "birthday"}, "kind"),
    "hooks-disconnect-request.json": ({"target": "codex"}, "target"),
    "memory-task-request.json": ({"expected_revision": 1, "status": "closed"}, "status"),
    "observation-briefs-request.json": ({"retry": "yes"}, "retry"),
    "observation-briefs-settings-request.json": ({"minute": "9:00"}, "minute"),
    "context-browser-request.json": ({"type": "visit"}, "type"),
    "user-coarse-request.json": ({"ts": 1, "idle_s": 0, "front": {}}, "front"),
    "context-attention-request.json": ({"ts": 1, "idle_s": 0}, "$"),
    "context-events-request.json": ({"events": {}}, "events"),
    "context-panel-request.json": ({"panel": "comms", "open": True, "side": "top"}, "side"),
    "context-timeline-request.json": ({"records": None}, "records"),
    "context-text-request.json": ({"window_id": "101", "app": "Code", "text": "", "source": "ax"}, "window_id"),
    "context-image-request.json": ({"request_id": 1, "window_id": 101}, "request_id"),
    "memory-facts-request.json": ({"text": "喜欢咖啡", "kind": "secret"}, "kind"),
    "blacklist-request.json": ({"field": "apps", "value": "Slack", "delete_existing": True}, "field"),
    "reset-request.json": ({"confirm": "yes"}, "confirm"),
    "model-settings-request.json": ({"provider": "gemini"}, "provider"),
    "model-request.json": ([], "$"),
    "model-catalog-request.json": ({"providers": 1}, "providers"),
    "model-chatgpt-request.json": ({"profile_id": 1}, "profile_id"),
    "memory-fact-version-request.json": ({"expected_version": "1"}, "expected_version"),
    "memory-fact-patch-request.json": ({"text": "回答先给结论"}, "$"),
    "memory-fact-mark-request.json": ({"locked": "yes"}, "locked"),
    "observation-paused-request.json": ({"minutes": 1.5}, "minutes"),
    "observation-quiet-request.json": ({}, "$"),
    "proactive-settings-request.json": ({"quiet_ranges": [[1320, "7:00"]]}, "quiet_ranges[0][1]"),
    "context-activity-request.json": ({"activity": "unknown", "minutes": 30}, "activity"),
    "settings-changed-request.json": ({"ui_language": "fr"}, "ui_language"),
    "behavior-receipts-request.json": ({"behavior_id": "b", "phase": "done", "at_ms": 1, "turn_generation": 0}, "phase"),
    "behavior-unit-states-request.json": ({"behavior_id": "b", "phase": "arrived", "at_ms": 1, "point": ["x", 0]},
                                          "point[0]"),
    "behavior-motion-state-request.json": ({"behavior_id": None, "origin": "robot", "phase": "started", "resting": False,
                                            "busy": True, "clip": "wave"}, "origin"),
    "behavior-body-state-request.json": ({"rev": 1, "at_ms": 1, "holder": None, "blocks": ["asleep"], "places": {}},
                                         "blocks[0]"),
    "behavior-body-action-request.json": ({"at_ms": 1, "kind": "fly", "phase": "started", "behavior_id": None,
                                           "window_id": None, "reason": None, "from_x": None, "to_x": None}, "kind"),
    "behavior-window-scene-request.json": ({"session": "s", "seq": 1.5, "scene": None}, "seq"),
    "behavior-capabilities-request.json": ({"character_id": "birch", "capabilities": {"fly": None}}, "capabilities.fly"),
    "behavior-motion-prefs-request.json": ({"character_id": "birch", "action_switches": {"touch_tap": "off"},
                                            "motion_overrides": {"chains": {}, "pools": {}, "blend_in": {}}},
                                           "action_switches.touch_tap"),
    "behavior-switches.json": ({"stay_in_place": False, "sit_window_top": True, "hold_window_edge": True, "fly": True},
                               "fly"),
    "components-install-request.json": ({"id": "engine.gsv", "version": 1}, "version"),
    "components-remove-request.json": ({"id": 7}, "id"),
    "live-key-request.json": ({"clear_key": False}, "clear_key"),
    "live-start-request.json": ({"scope": "window", "fps": 24, "video": False}, "fps"),
    "live-input-request.json": ({"session_id": "s", "mode": "chat", "phase": "text"}, "mode"),
    "live-invalidate-request.json": ({"session_id": "s", "capture_id": "c", "seq": 1, "moving": False}, "moving"),
    "live-frame-request.json": ({"gap": True}, "$"),
    "mocap-settings-request.json": ({"engine": "fast"}, "engine"),
    "mocap-capture-request.json": ({"video_path": "/v.mp4", "include_face": "yes"}, "include_face"),
    "motion-settings-request.json": ({"backend": "kimodo"}, "backend"),
    "motion-test-request.json": ({"token": 1}, "token"),
    "motions-generate-request.json": ({"request_id": "mr-0123456789abcdef", "behavior_id": "b", "kind": "fly", "seconds": 3,
                                       "geometry": {}}, "kind"),
    "motions-try-request.json": ({"prompt": "wave", "loop": True}, "loop"),
    "motions-library-item-request.json": ({"kept": "yes"}, "kept"),
    "play-blackjack-act-request.json": ({"action": "fold"}, "action"),
    "play-blackjack-shop-request.json": ({"action": "buy", "slot": "0"}, "slot"),
    "play-blackjack-receipts-request.json": ({"request_id": "r", "seq": 1, "ok": "yes"}, "ok"),
    "plugins-install-request.json": ({"path": 1}, "path"),
    "plugin-put-request.json": ({"on": "no"}, "on"),
    "avatar-looks-receipts-request.json": ({"request_id": "r", "ok": "yes", "appearance": None, "values": {}}, "ok"),
    "character-request.json": ({"id": 7}, "id"),
    "character-switch-request.json": ({}, "$"),
    "empty-request.json": ({"padding": "x"}, "padding"),
    "character-acp-install-request.json": ({"agent_id": "qwen-code", "global": True}, "global"),
    "character-login-start-request.json": ({"method_id": 1}, "method_id"),
    "voice-reference-request.json": ({"path": "/a.wav", "text": "你好", "language": "ja"}, "language"),
    "speech-cancel-request.json": ({"reason": "stop"}, "reason"),
    "speech-playback-request.json": ({"speech_id": "s", "state": "done", "sample": 0, "rate": 1}, "state"),
    "voice-base-import-request.json": ({"folder": None}, "folder"),
    "voice-model-request.json": ({"id": 1}, "id"),
    "voice-models-import-request.json": ({}, "$"),
    "voice-token-request.json": ({"token": "t", "service": "tts"}, "service"),
    "avatar-visibility-request.json": ({"visible": "yes"}, "visible"),
    "character-runtime-request.json": ({"backend": "gemini"}, "backend"),
    "character-binding-request.json": ({"motion": {"driver": "fast"}}, "motion.driver"),
    "character-voice-request.json": ({"tuning": {}}, "tuning"),
    "character-voice-breeze-request.json": ({"tuning": None}, "tuning"),
    "character-state-reset-request.json": ({"character_id": 1}, "character_id"),
    "release-mail-sync-request.json": ({"force": 1}, "force"),
    "release-mail-read-request.json": ({"ids": []}, "ids"),
}
# GET routes whose bodies test_c6_schemas_ip1e and test_c6_schemas_ip1d check on servers seeded for them.
SEEDED_ELSEWHERE = {"/components", "/live/key", "/motion/settings", "/motions/library", "/mocap/settings", "/mocap/health",
                    "/character/models", "/voice/base", "/voice/models", CHARACTER_BINDING_PATH, CHARACTER_VOICE_PATH,
                    CHARACTER_VOICE_BREEZE_PATH, CHARACTER_VOICE_REFERENCES_PATH, CHARACTER_MOTION_GROUPS_PATH}

SEEDS = range(4)  # random fitting bodies per route, besides its schema's examples
STRINGS = ("", " ", "a", "周报", "回答先给结论", "hello world", "x" * 300, "🙂", "line\nbreak")
# Keys the web fills from a file picker or an address field: a path in an empty folder the user picked, a closed local
# port.
PATH_KEYS = frozenset(("path", "folder", "cwd", "video_path", "output_root", "roots", "files"))
URL_KEYS = frozenset(("url", "base_url"))


def fitting(schema, rng, root, key=None):
    """A random value for the keywords request schemas use; it may break a combination of them, so the caller checks it."""
    if "anyOf" in schema:
        branch, rest = rng.choice(schema["anyOf"]), {k: v for k, v in schema.items() if k != "anyOf"}
        return fitting({**rest, **branch, "properties": {**rest.get("properties", {}), **branch.get("properties", {})},
                        "required": [*rest.get("required", ()), *branch.get("required", ())]}, rng, root, key)
    if "const" in schema:
        return schema["const"]
    if "enum" in schema:
        return rng.choice(schema["enum"])
    kind = schema.get("type") or ("object" if "properties" in schema else "array" if "items" in schema
                                  else ["null", "boolean", "integer", "string"])
    kind = rng.choice(kind) if isinstance(kind, list) else kind
    if kind in ("integer", "number"):
        low, high = schema.get("minimum", -1), schema.get("maximum", 10 ** 6)
        value = min(max(rng.choice((low, low + 1, 0, 1, 60, 1000, rng.randint(int(low), int(high)))), low), high)
        return value + 0.5 if kind == "number" and value + 0.5 <= high and rng.random() < 0.3 else value
    if kind == "string":
        text = str(root / rng.choice(("", "missing", "missing/a.txt"))) if key in PATH_KEYS \
            else "http://127.0.0.1:9" if key in URL_KEYS else rng.choice(STRINGS)
        return text[:schema.get("maxLength")]
    if kind == "array":
        low = schema.get("minItems", 0)
        return [fitting(schema.get("items", {}), rng, root, key)
                for _ in range(rng.randint(low, min(schema.get("maxItems", low + 3), low + 3)))]
    if kind == "object":
        properties, extra = schema.get("properties", {}), schema.get("additionalProperties")
        keys = [*schema.get("required", ()), *(k for k in properties if k not in schema.get("required", ())
                                                if rng.random() < 0.5)]
        value = {k: fitting(properties.get(k, extra if isinstance(extra, dict) else {}), rng, root, k) for k in keys}
        if isinstance(extra, dict) and extra and rng.random() < 0.5:  # a map such as per-language instructions
            value[f"k{rng.randrange(10)}"] = fitting(extra, rng, root)
        return value
    return {"null": None, "boolean": rng.random() < 0.5}[kind]


def fitting_body(schema, rng, root):
    for _ in range(50):
        body = fitting(schema, rng, root)
        if not any(problems(schema, body)):
            return body
    raise AssertionError(f"no body fits {schema}")


class Sandbox:
    """While a folder is set, a request reaches no program, network, native library or file outside that folder: each
    such call fails as it does on a machine without the program, offline, or with a read-only disk."""
    folders = ()
    pairing = threading.local()  # set while socket.socketpair connects its two ends (Windows has no native one)
    PROCESSES = frozenset(("subprocess.Popen", "os.system", "os.posix_spawn", "os.exec", "os.spawn", "os.fork",
                           "os.startfile", "webbrowser.open"))
    PATHS = frozenset(("os.mkdir", "os.remove", "os.rmdir", "os.rename", "shutil.rmtree", "shutil.copyfile"))
    WRITES = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_TRUNC

    @classmethod
    def outside(cls, path):
        if not isinstance(path, (str, bytes, os.PathLike)):
            return False
        text = os.fsdecode(path)
        # A relative path is one under a directory descriptor; bytecode caches are the interpreter's.
        if not os.path.isabs(text) or "__pycache__" in text or text == os.devnull:
            return False
        real = os.path.realpath(text)
        return not any(real == folder or real.startswith(folder + os.sep) for folder in cls.folders)

    @classmethod
    def hook(cls, event, args):
        if not cls.folders:
            return
        if event in cls.PROCESSES:
            raise FileNotFoundError(f"sandbox: {event}")
        if event == "ctypes.dlopen":
            raise OSError(f"sandbox: {event}")
        if event == "socket.getaddrinfo":
            raise socket.gaierror(f"sandbox: {event}")
        if event == "socket.connect" and not getattr(cls.pairing, "on", False):
            raise ConnectionRefusedError(f"sandbox: {event}")
        writes = event == "open" and (args[1] is not None and any(c in args[1] for c in "wax+")
                                      or args[1] is None and args[2] & cls.WRITES)
        if (writes or event == "sqlite3.connect") and cls.outside(args[0]) \
                or event in cls.PATHS and any(cls.outside(a) for a in args[:2]):
            raise PermissionError(f"sandbox: {event} {args[0]}")

    @classmethod
    def socketpair(cls, *args, real=socket.socketpair):
        cls.pairing.on = True
        try:
            return real(*args)
        finally:
            cls.pairing.on = False


sys.addaudithook(Sandbox.hook)


class C6SchemaTest(unittest.TestCase):
    # Lists explicitly populated by setUp's shared seed. Other responses may legitimately be empty.
    seeded_arrays = {
        "agent-goals.json": ("goals",),
        "agent-interactions.json": ("requests",),
        "agent-jobs.json": ("jobs",),
        "agent-tasks.json": ("tasks",),
        "attention-summary.json": ("items",),
        "commitments.json": ("commitments",),
        "conversations.json": ("conversations",),
        "conversations-turns.json": ("turns",),
        "desktop-presence.json": ("sessions",),
        "episodes.json": ("episodes", "episodes[].threads"),
        "history.json": ("turns",),
        "integration-memory.json": ("facts",),
        "integration-motions.json": ("phrases",),
        "integration-timeline.json": ("segments", "segments[].apps"),
        "memory.json": ("facts",),
        "memory-task.json": ("sessions",),
        "memory-tasks.json": ("tasks",),
        "memory-versions.json": ("versions",),
        "memory-export.json": ("facts",),
        "memory-runs.json": ("runs",),
        "model-settings.json": ("chatgpt.profiles",),
        "observation-briefs.json": ("reports", "attempts"),
        "observation-sources.json": ("items",),
        "observation-state.json": ("tasks", "observed_facts"),
        "plugins-table.json": ("plugins",),
        "schedules.json": ("schedules",),
        "state.json": ("sessions",),
        "task-understanding.json": ("hypotheses",),
        "tasks.json": ("tasks",),
        "timeline-summaries.json": ("summaries",),
        "trace-events.json": ("events",),
        "trace-turns.json": ("turns",),
    }

    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory()
        # A cleanup, so it runs after the cleanups that close the stores seed_reads and seed_diagnostics open in it.
        self.addCleanup(self.tmp.cleanup)
        state = Path(self.tmp.name)
        # One signed-in profile, so the array item is compared too.
        atomic_write_json(state / "chatgpt-auth.json", {"host_id": "urn:uuid:" + PROFILE, "active": PROFILE, "profiles": {
            PROFILE: {"email": "user@example.com", "expires_at": 9999999999,
                      "scopes": ["chatgpt.tokens.use.direct"]}}})
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), HOOK, UI, events_token=EVENTS,
                                       integration_token=INTEGRATION)
        self.server._stopped.set()
        self.server._ticker.join(2)
        self.server.server_port = 48810
        # Lists that read and hide no coding session: without lists to read, every session is hidden.
        self.server.state_dir = state
        deny_blacklist(state / "blacklist.json")
        credentials = MemorySecrets()
        credentials.put("chatgpt-" + PROFILE, b'{"access_token":"fake"}')
        self.server.models = ModelSettings(state, credentials)
        self.server.models.save({"provider": "anthropic"})
        self.seed(state)

    def tearDown(self):
        self.server.server_close()
        self.server.models.auth.cancel()
        self.server.character_agent.store.close()
        self.server.character_agent.workspace.close()
        self.db.close()

    def seed(self, state):
        """One row in each list the snapshot, conversation, agent work, state and presence routes answer, so their
        items are compared too."""
        self.db, lock = open_store(state / "agentd.sqlite"), threading.RLock()
        server = self.server
        server.history = History(self.db, lock=lock, character_id="birch")
        server.tasks = TaskLedger(self.db, lock=lock)
        server.memory = Memory(self.db, lock=lock)
        server.egress = EgressPolicy()
        server.mouth = Mouth(**dev_character())
        server.state = CharacterState(self.db, lambda cid: None)
        server.state.use(server.character)
        server.state.on_event("dispatch_done")
        server.registry.ingest(normalize_claude({"hook_event_name": "UserPromptSubmit", "session_id": "s1",
                                                 "cwd": "/Users/demo/work/orbit"}))
        controller = server.character_agent = CharacterAgentController(server, state)
        server.usage = UsageMeter(self.db, limits=controller.settings.snapshot)
        # A logged-in local Codex row as DiscoveryService._inspect builds it, so selected_runtime and
        # installed_runtimes are filled without probing this Mac.
        controller.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {"runtimes": [
            {"backend": "codex", "runtime_source": "local_cli", "path": "/synthetic/codex", "version": "0.50.0",
             "entry_supported": True, "boundary_verified": None, "reason": None,
             "compatibility": {"strategy": "runtime_capabilities", "version_required": False,
                               "policy_verification": "on_session_start"},
             "authenticated": True, "auth_mode": "existing_login", "auth_method": "chatgpt"}], "scanned_at": 0})
        conversation = server.history.conversations.active
        server.history.record(turn_id="tr1", source="text", character_id=server.character, persona_revision="1",
                              user_text="你好", reply="在呢", state="completed", started_at=time.time())
        jobs = controller.jobs.store
        goal = jobs.create_goal("周报", "每周五整理提交")
        # The payload keys CharacterAgentController.submit_job stores.
        jobs.submit("整理本周提交", {"user_request": "整理本周提交", "instruction": "整理本周提交", "scope_id": None,
                                 "config": None, "character_id": server.character, "consent_epoch": None,
                                 "source_run_id": None, "expected_outputs": None},
                    goal["goal_id"], conversation_id=conversation)
        server.tasks.create("a" * 32, "character", self.tmp.name, "整理周报", "workspace_write")
        for task_state in ("approved", "running", "returned", "verifying", "needs_review"):
            server.tasks.transition("a" * 32, task_state)
        server.commitments = Commitments(self.db, lock=lock)
        server.commitments.add("提醒喝水", time.time() + 3600)
        server.schedules_store().add('日报', '总结仓库变化',
            {'kind': 'daily', 'at': '18:30', 'weekdays': [1, 2, 3, 4, 5]}, enabled=True)
        runs = controller.store
        runs.begin("run-1", conversation, server.character, 1, delivery_eligible=True)
        runs.finish("run-1", "completed", task_id="a" * 32, result={"artifacts": [
            {"artifact_id": "art-1", "path": "周报.md", "absolute_path": "/tmp/周报.md", "version": 1,
             "self_checked": True, "sha256": "0" * 64}]})
        with self.assertRaisesRegex(ValueError, "interaction_pending"):
            controller.interactions.ask("run-1", [{"id": "scope", "question": "包含外部会话吗？",
                                                   "options": [{"label": "包含"}]}],
                                        valid=lambda: True, character_id=server.character)
        self.assertIsNotNone(controller.deliveries.produce("run-1"))
        server.broker.open("claude", "session", tool_name="Read", tool_summary="file")
        self.params = {"conversation_id": conversation}
        seed_worklog(server, self.db)
        self.params["task_id"] = "task-hostlink"
        self.seed_day(state, lock)
        self.seed_observation()
        package(state / "plugins" / PLUGIN_EXAMPLE["id"])
        (state / "plugins" / "bob.broken").mkdir()
        server.user_plugins = UserPlugins(state / "plugins", lambda: {"ready": True, "error": None})
        server.user_plugins.scan()
        server.trace = TraceStore(self.db, producer_epoch=server.registry.epoch)
        server.trace.emit("input.received", "5b0f3c1e-8a2d-4f6b-9c7e-1d2a3b4c5d6e", turn_id="tr1", turn_generation=1, attrs={"source": "text"}, texts={"text": "你好"})
        episode = next(e["id"] for e in server.episodes.day(datetime.date.today()) if e["run_id"] == "native-extract")
        self.params.update(session_id=next(iter(server.sessions.sessions)), trace_id="5b0f3c1e-8a2d-4f6b-9c7e-1d2a3b4c5d6e",
                           episode_id=str(episode), run_id="run-1", job_id=jobs.list()[0]["job_id"])
        # /agent/tasks/:task_id names a canonical task, not the work log card /memory/tasks/:task_id names.
        canonical = {"task_id": "task:" + "a" * 32}
        self.route_params = {"/agent/tasks/:task_id": canonical, "/agent/tasks/:task_id/files": canonical,
                             "/agent/runs/:run_id/items": {"run_id": "run-1"},
                             "/characters/:character_id/mod-settings": {"character_id": server.character},
                             "/characters/:character_id/profile": {"character_id": server.character}}

    def seed_day(self, state, lock):
        """Today's rows for the memory, episode, day and summary run routes, which read today without a date."""
        server = self.server
        nine = datetime.datetime.combine(datetime.date.today(), datetime.time(9)).timestamp()
        server.share_page_text = True
        self.params["fact_id"] = server.memory.add("回答先给结论", "asserted_by_user")
        server.memory.record_uses([(self.params["fact_id"], 1)], "line-1", "injected")
        server.memory.add("周报按项目分组", "inferred_hypothesis", state="candidate")
        server.episodes = Episodes(self.db, lock=lock)
        add_episode(server.episodes, nine, nine + 600, "写周报", "你在「周报」里发了消息。",
                    [{"subject": "周报", "goal": "核对分组", "outcome": "待确认分组", "evidence": ["source-one"]}],
                    requires=["page_text"], apps=["Code"], hosts=["github.com"], titles=["周报.md"],
                    run_id="native-extract")
        turn = server.character_agent.memory_journal.turn("native-extract", "", "codex", "native", server.character,
                                                          {}, purpose="memory_extract")
        turn.open(lambda: True)
        turn.finish("committed", "")
        folder = state / "ledger" / "-Users-demo-work-orbit" / datetime.date.today().isoformat()
        folder.mkdir(parents=True)
        (folder / "s1.jsonl").write_text(json.dumps({
            "timestamp": datetime.datetime.fromtimestamp(nine).astimezone().isoformat(), "event_name": "gate.result",
            "severity_text": "INFO", "attributes": {"session.id": "s1", "outcome": "pass"}}) + "\n", encoding="utf-8")
        server.ledger_root = state / "ledger"
        server.sessions = SessionManager(server.broker, lambda *a, **k: None, state, "http://127.0.0.1:48810",
                                         HOOK, 60)
        own = OwnSession("codex", "/Users/demo/work/orbit", "整理周报")
        own.state, own.last_line, own.origin = "awaiting_input", "待确认分组", "a" * 32
        server.sessions.sessions[own.session_id] = own

    def seed_observation(self):
        """An analysed page with one task rejected, a newer unanalysed page, and yesterday's brief, so the observation
        routes' lists, queue counts and corrections are filled; their model calls go to a fake session."""
        server, now = self.server, time.time()
        controller, observations = server.character_agent, server.character_agent.observations
        page = {"type": "page", "ts": now, "url_host": "github.com", "title": "CI 运行", "tab_id": 3}
        first = observations.ingest("browser", "构建失败：render_test 超时", metadata=page, at=now - 60,
                                    source_key="browser:s:3:page")

        def script(session, prompt, options):
            evidence = json.loads(prompt)["evidence"]
            if "observations" in evidence:
                quote = [{"observation_id": first, "quote": "render_test"}]
                task = {"title": "修复渲染测试", "objective": "让 CI 通过", "current_step": "查看失败日志",
                        "state": "investigating", "unresolved": ["超时原因"], "next_steps": ["本地重跑"],
                        "confidence": 0.6, "evidence": quote}
                value = {"observed_facts": [{"text": "CI 构建失败", "evidence": quote}],
                         "work_events": [{"title": "CI 失败", "summary": "render_test 超时", "task_key": "fix-render-test",
                                          "state": "investigating", "evidence": quote}],
                         "task_updates": [{**task, "task_key": "fix-render-test"}, {**task, "task_key": "other-task"}],
                         "uncertainties": ["未看到本地日志"]}
            else:
                refs = [{"source_id": source["source_id"], "quote": "预算报告"} for source in evidence["sources"]]
                value = {"observed_details": [{"detail": "在改预算报告", "evidence": refs[:1]}],
                         "recurring_problems": [{"problem": "预算报告反复返工", "optimization": "先定模板", "evidence": refs}],
                         "next_steps": [{"action": "核对来源", "reason": "数据待核验", "evidence": refs[:1]}],
                         "unknowns": ["覆盖不全"]}
            yield {"type": "result", "success": True, "final_text": json.dumps(value, ensure_ascii=False), "model": "fixture"}
        controller.session_factory_override = lambda definitions: FakeSession(script)
        self.assertEqual(observations.run_once()["state"], "completed")
        rejected = next(t for t in observations.context()["tasks"] if t["task_key"] == "other-task")
        observations.correct_task(rejected["id"], 1, action="reject")
        self.assertTrue(observations.ingest("browser", "本地重跑通过", metadata=page, source_key="browser:s:3:page"))
        zone = "America/New_York"  # observation_briefs DEFAULTS
        yesterday = (datetime.datetime.now(ZoneInfo(zone)).date() - datetime.timedelta(days=1)).isoformat()
        start = window("daily", yesterday, zone)[1] + 3600
        # Two episodes two hours apart, so the brief may call one problem recurring.
        for n, doc in enumerate(("预算报告.md", "预算报告-v2.md")):
            run = f"c6-brief-episode-run-{n}"
            server.memory.db.execute(
                "INSERT INTO memory_agent_runs(run_id,backend,model,character_id,started_at,state,prompt_version,input_sha256)"
                " VALUES(?,?,?,?,?,'completed','fixture','fixture')",
                (run, "codex", "fixture", server.character, start + n * 7200))
            server.memory.db.commit()
            add_episode(server.episodes, start + n * 7200, start + n * 7200 + 120, doc, f"{doc} 检查", run_id=run)
        self.assertEqual(controller.observation_briefs.run_once("daily", yesterday)["state"], "completed")
        controller.session_factory_override = None

    def assert_schema(self, name, real, *, nonempty=None):
        found = [f"{path or '$'}: {what}" for path, what in problems(schema(name), real)]
        for path in self.seeded_arrays.get(name, ()) if nonempty is None else nonempty:
            found += [f"{path}: expected a nonempty array" for value in at(real, path)
                      if not (isinstance(value, list) and value)]
        self.assertEqual(found, [])

    def test_schema_examples_fit_their_schemas(self):
        for path in sorted(SCHEMAS.glob("*.json")):
            with self.subTest(schema=path.name):
                examples = schema(path.name)["examples"]
                self.assertTrue(examples)
                for example in examples:
                    self.assertEqual(list(problems(schema(path.name), example)), [])

    def test_the_request_schema_decides_400_and_a_fitting_body_gets_a_reply_that_fits(self):
        """A body that breaks a route's request schema is answered 400 with its first path. Each route that is not a GET
        (test_get_bodies_match_schemas reads those), sent its schema's examples and len(SEEDS) random bodies that fit
        it, answers no 500, and a 2xx JSON reply fits its response schema."""
        declared = [r for r in REGISTRY if r.request is not None]
        self.assertEqual(sorted({r.request for r in declared}), sorted(BAD_BODIES))
        for route in declared:
            body, path = BAD_BODIES[route.request]
            with self.subTest(route=f"{route.method} {route.templates or route.path}"):
                self.assertEqual(list(problems(schema(route.request), body))[0][0] or "$", path)
                self.assertEqual(self.send(route.method, concretise((route.templates or (route.path,))[0]),
                                           TOKENS[route.tokens[0]], body),
                                 (400, {"error": "invalid_payload", "path": path}))
        self.wire_main_components()
        root = Path(self.tmp.name)
        picked = root / "picked"
        picked.mkdir()
        self.addCleanup(setattr, Sandbox, "folders", ())  # after tearDown, which stops what the requests started
        homes = dict.fromkeys(("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"), str(root))
        for change in (patch.dict(os.environ, homes), patch.object(socket, "socketpair", Sandbox.socketpair)):
            change.start()
            self.addCleanup(change.stop)
        Sandbox.folders = tuple({os.path.realpath(root), os.path.realpath(tempfile.gettempdir())})
        before, found = set(threading.enumerate()), []
        # POST /reset empties the seed the other routes read.
        for route in sorted((r for r in REGISTRY if r.method != "GET"), key=lambda r: r.path == "/reset"):
            for template in route.templates or (route.path,):
                key = f"{route.method} {template}"
                values = {**SAMPLES, **self.params, **self.route_params.get(template, {}),
                          "plugin_id": PLUGIN_EXAMPLE["id"]}
                path = re.sub(r":(\w+)", lambda m: values[m[1]], template)
                if route.request is None:
                    cases = [("-", None if template in route.no_body or route.method == "DELETE" else {})]
                else:
                    cases = [("example", body) for body in schema(route.request)["examples"]] + [
                        (seed, fitting_body(REQUEST_SCHEMAS[route.request], random.Random(f"{key}#{seed}"), picked))
                        for seed in SEEDS]
                sent = set()
                for seed, body in cases:
                    if json.dumps(body, sort_keys=True) in sent:  # a schema of a few constants draws the same body again
                        continue
                    sent.add(json.dumps(body, sort_keys=True))
                    status, reply = self.answer(route.method, path, TOKENS[route.tokens[0]] if route.tokens else None, body)
                    where = f"{key} seed={seed} body={json.dumps(body, ensure_ascii=False)[:300]}: {status}"
                    if status == 500:
                        found.append(f"{where} {str(self.errors[-1] if self.errors else reply)[:300]}")
                    elif 200 <= status < 300 and route.response:
                        if reply is None:
                            found.append(f"{where} $: expected a JSON reply")
                        else:
                            found += [f"{where} {p or '$'}: {what}" for p, what in problems(schema(route.response), reply)]
        # What a request started ends inside Sandbox; the workers that keep running stop in tearDown.
        deadline = time.monotonic() + 1
        for thread in set(threading.enumerate()) - before:
            thread.join(max(0.0, deadline - time.monotonic()))
        self.assertEqual(found, [])

    def wire_main_components(self):
        """The voice, component and credential objects main() always builds, in the test's folder with credentials in
        memory; the requests' calls that would leave it fail in Sandbox. Each 500 the test sees is kept in self.errors."""
        server, state = self.server, Path(self.tmp.name)
        server.tts_credentials = {s: TtsCredential(state / f"{s}-token", MemorySecrets()) for s in SERVICES.values()}
        server.live_key = LiveCredential(state, MemorySecrets())
        server.component_store = ComponentStore(state / "components")
        server.component_index = ComponentIndex("http://127.0.0.1:9/index.json", COMPONENT_PLATFORM)
        server.bindings = Bindings(state, server.characters, lambda: "game")
        server.voice_tuning = VoiceTuning(state)
        server.breeze_models = BreezeModels(state / "support", lambda: None)
        server.gsv_base = gsv_base(SimpleNamespace(state_dir=state, gsv_variant="v5turbo", privacy_config=None))
        self.errors = []
        catch = patch.object(server, "handle_error", lambda *_: self.errors.append(
            " / ".join(traceback.format_exc().strip().splitlines()[-2:])))
        catch.start()
        self.addCleanup(catch.stop)

    def answer(self, method, path, token, body):
        """(status, JSON reply or None) of a request a client sends as the web does."""
        auth = "" if token is None else f"Authorization: Bearer {token}\r\n"
        payload = b"" if body is None else json.dumps(body).encode()
        length = f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n" if payload else ""
        handler = Handler.__new__(Handler)
        handler.server, handler.request, handler.client_address = self.server, None, ("127.0.0.1", 0)
        handler.rfile = io.BytesIO(f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:48810\r\n{auth}{length}\r\n".encode()
                                   + payload)
        handler.wfile = io.BytesIO()
        handler.handle_one_request()
        headers, reply = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        json_reply = b"Content-Type: application/json" in headers and reply
        return int(headers.split()[1]), json.loads(reply) if json_reply else None

    def test_seeded_memory_validates_later_rows_and_requires_facts(self):
        status, real = self.get("/memory", UI)
        self.assertEqual(status, 200)
        first, second = real["facts"]
        self.assert_schema("memory.json", {**real, "facts": [first, {**second, "last_used_at": None}]})
        for changed_row in ({**second, "state": 0}, {k: v for k, v in second.items() if k != "state"}):
            with self.subTest(second_state=changed_row.get("state")):
                with self.assertRaisesRegex(AssertionError, r"facts\[1\].*state"):
                    self.assert_schema("memory.json", {**real, "facts": [first, changed_row]})
        with self.assertRaisesRegex(AssertionError, r"facts:.*empty"):
            self.assert_schema("memory.json", {**real, "facts": []})

    def test_healthy_response_allows_empty_degraded_list(self):
        status, real = self.get("/health", None)
        self.assertEqual(status, 200)
        self.assertEqual(real["degraded"], [])
        self.assert_schema("health.json", real)

    def test_interaction_rows_allow_question_and_approval_shapes_in_any_order(self):
        fixture = schema("agent-interactions.json")["examples"][0]
        question, approval, dangerous = fixture["requests"]
        self.assert_schema("agent-interactions.json", {"requests": [approval, question, dangerous]})
        changed_approval = {**dangerous, "data": {**dangerous["data"], "dangerous": "true"}}
        with self.assertRaisesRegex(AssertionError, r"requests\[2\].*dangerous"):
            self.assert_schema("agent-interactions.json", {"requests": [question, approval, changed_approval]})

    def test_observation_state_unauthorized_matches_fixture(self):
        self.server.share_page_text = False
        status, real = self.get("/observation/state", UI)
        self.assertEqual(status, 200)
        fixture = FIXTURES / "observation-state-unauthorized.json"
        self.assertEqual(real, json.loads(fixture.read_text(encoding="utf-8")))

    def test_task_understanding_with_observation_frames_matches_schema(self):
        status, real = self.get("/task-understanding", UI)
        self.assertEqual(status, 200)
        self.assert_schema("task-understanding.json", real)

    def test_state_and_presence_idle_and_running_match_schemas(self):
        controller = self.server.character_agent
        # Retire the seeded question before testing an active tool run and then idle.
        controller.interactions.invalidate(run_ids=["run-1"])
        controller.store.begin("wire-run", self.params["conversation_id"], self.server.character, 1)
        controller.store.event("wire-run", "running", {"backend": "codex"})
        controller.store.event("wire-run", "tool_started", {"tool": "knowledge_search", "tool_call_id": "tool-1"})
        for idle in (False, True):
            with self.subTest(idle=idle):
                if idle:
                    controller.store.finish("wire-run", "cancelled")
                    self.server.registry.sessions.clear()
                controller.refresh_presentation()
                for path, stem, key in (("/state", "state", "focus"), ("/desktop/presence", "desktop-presence", "role")):
                    status, real = self.get(path, UI)
                    self.assertEqual(status, 200)
                    self.assertEqual(real[key]["state"], "idle" if idle else "running_tool")
                    self.assert_schema(stem + ("-idle" if idle else "") + ".json", {key: real[key]} if idle else real)

    def test_episode_threads_match_schema(self):
        fixture = schema("episodes.json")["examples"][0]["episodes"][0]
        start = datetime.datetime.combine(datetime.date.today(), datetime.time(10)).timestamp()
        project = {k: v for k, v in fixture["threads"][0].items()
                   if k in ("subject", "goal", "constraints", "decisions", "outcome", "unresolved", "next_steps")}
        ident = add_episode(self.server.episodes, start, start + 60, "周报", "核对分组",
                            [{**project, "evidence": ["source-one"]}], requires=["page_text"])
        status, real = self.get("/episodes", UI)
        self.assertEqual(status, 200)
        [episode] = [episode for episode in real["episodes"] if episode["id"] == ident]
        self.assertEqual(episode["version"], 3)
        self.assert_schema("episodes.json", {**real, "episodes": [episode]})

    def test_day_segments_compares_own_session_rows(self):
        with patch.object(self.server, "share_agent_sessions", True):
            status, real = self.get("/day/segments", UI)
        self.assertEqual(status, 200)
        self.assertTrue(any(project["own"] for project in real["projects"]))
        self.assert_schema("day-segments.json", real)

    def get(self, path, token):
        return self.send("GET", path, token)

    def send(self, method, path, token, body=None):
        auth = "" if token is None else f"Authorization: Bearer {token}\r\n"
        payload = b"" if body is None else json.dumps(body).encode()
        length = f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n" if payload else ""
        raw = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:48810\r\n{auth}{length}\r\n".encode() + payload
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)

    def seed_diagnostics(self):
        """Fill optional blocks and list items without replacing the diagnostic serializers."""
        server, now = self.server, time.time()
        state = Path(self.tmp.name)
        blacklist = Blacklist(deny_blacklist(state / "blacklist.json"))
        attention = server.attention = AttentionStore(state / "attention.sqlite", blacklist)
        self.addCleanup(attention.close)
        front = {"window_id": 101, "app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "diagnostics.ts"}
        beat = {"ts": now, "front": front, "mouse": None, "idle_s": 0.0, "locked": False,
                "asleep": False, "focus_role": None, "secure_input": False}
        for offset in range(-240, 1, 5):
            attention.ingest({**beat, "ts": now + offset})
        for kind in ("heartbeat", "page", "selection"):
            attention.ingest_browser({"type": kind, "ts": now, "url_host": "github.com", "title": "CI results",
                                      "text": "render_test passed"})
        server._browser_at = now
        server.proactive = Proactive(attention, server.gate, server.feed.publish, lambda: False,
                                     claim=lambda *a, **k: True, activity=lambda: None, sessions=NO_SESSIONS,
                                     log=NO_LOG, judge=object())
        server._last_judge = {"backend": "rules", "answers": [{"id": "want_comment", "value": False, "prob": 1.0}],
                              "at": datetime.datetime.fromtimestamp(now).astimezone().isoformat()}
        capture = server.capture = CaptureManager(server.feed, blacklist, lambda: front, None, share_text=True,
                                                  budget_db=self.db)
        request_id = capture._request(101, "text", "look")
        capture._settle(request_id, "failed", "timeout")
        capture._request(101, "text", "focus")
        server._assembled = (now, [{"type": "window_text", "observation_id": None,
                                    "at": datetime.datetime.fromtimestamp(now).astimezone().isoformat()}])
        server._turn_trace = {"turn_id": "tr1", "trace_id": "trace-1", "source": "text", "generation": 1,
                              "marks": [("input.received", 1.0), ("model.started", 1.1)], "done": True}
        server._speech_failed = {"speech_id": "speech-1", "reason": "connection_lost",
                                 "at": datetime.datetime.fromtimestamp(now).astimezone().isoformat()}
        server.speech = SpeechRelay("http://127.0.0.1:1", epoch=1, character=server.character, language="zh")
        server.gate.commit()
        server.registry.activity, server.registry.mood = "relax", "neutral"
        server.hook_files = {"claude": state / "claude-hooks.json"}
        server.hook_seen = {"claude": now}
        server.usage.record("fixture", "mouth", SimpleNamespace(input_tokens=100, cache_creation_input_tokens=0,
                            cache_read_input_tokens=20, output_tokens=10), provider="anthropic")
        server.rituals = Rituals(self.db, memory=Memory(self.db), character=lambda: server.character,
                                 on_change=lambda: None, greeted=lambda day: False)
        server.rituals.begin("morning", "line-morning")
        server.rituals.settled("line-morning", "completed")
        server.stage_times.event("model.finished", "ok", "tr1", 3120, {})
        spatial = server.spatial
        spatial.set_capabilities(server.character, {"climb_window_top": "motion_missing", "sit": None})
        spec = {"type": "sit", "target": None, "trigger": {"source": "tick", "event": None},
                "display_session": None, "turn_id": None, "priority": 1, "channels": ["full_body"],
                "exit": ["user_drag"], "intensity": 0.5, "lifetime": 120}
        spatial._send(spec, server.spatial_situation(), now)
        behavior_id = next(iter(spatial.active))
        spatial.receipt({"behavior_id": behavior_id, "turn_generation": server.turn_generation, "phase": "running"})
        spatial._unsupported["climb_window_top"] = now + 1800
        server.body_state.update({"rev": 3, "at_ms": 1, "holder": "local", "blocks": ["local_holds"], "places": {
            "floor_seat": True, "window_tops": [], "edges": [],
            "walk": {"left_pt": 0, "right_pt": 100, "free_left": 0, "free_right": 0}}})

    def test_diag_state_matches_schema(self):
        """diag-state.json's example was captured from this seed through Handler._diag_state with socket transport stubbed."""
        for populated in (False, True):
            with self.subTest(populated=populated):
                if populated:
                    self.seed_diagnostics()
                status, real = self.get("/diag/state", UI)
                self.assertEqual(status, 200)
                self.assertIsInstance(real["gate"].get("companion_mode"), bool)
                self.assertIn("held", real["proactive"])
                nonempty = ("observation.pending", "observation.recent", "context.items", "behavior.running",
                            "rituals.today") if populated else ()
                self.assert_schema("diag-state.json", real, nonempty=nonempty)

    def seed_reads(self):
        """Attention, a capture request, a timeline summary, a gesture table and a reminder proposal for the GET routes
        that read them; paths: the path each such template is read at."""
        server, now = self.server, time.time()
        self.params.update(run_id="native-extract", brief_id=server.character_agent.observation_briefs.list()[0]["id"])
        self.dir = Path(self.tmp.name)
        blacklist = Blacklist(deny_blacklist(self.dir / "blacklist.json"))
        attention = server.attention = AttentionStore(self.dir / "attention.sqlite", blacklist)
        self.addCleanup(attention.close)
        front = {"window_id": 101, "app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "diagnostics.ts"}
        for offset in range(-240, 1, 5):
            attention.ingest({"ts": now + offset, "front": front, "mouse": None, "idle_s": 0.0, "locked": False,
                              "asleep": False, "focus_role": None, "secure_input": False})
        attention.ingest_browser({"type": "heartbeat", "ts": now, "url_host": "github.com", "title": "CI results"})
        # Without window text: sharing it would start a new consent epoch, which retires the seeded observation tasks.
        server.capture = CaptureManager(server.feed, blacklist, lambda: front, None, share_text=False, budget_db=self.db)
        request_id = server.capture._request(101, "text", "look")
        test_integration_routes.IntegrationRoutesTest.performer(self)
        timeline = server.timeline = Timeline(self.dir / "timeline.sqlite", blacklist)
        self.addCleanup(timeline.close)
        record = {"ts": now - 300, "kind": "window", "pid": 42, "window_id": 101, "app": "Code",
                  "bundle_id": "com.microsoft.VSCode", "window_title": "diagnostics.ts", "keys": None, "text": None,
                  "url_host": None, "target": None, "tree": None}
        self.assertEqual(timeline.ingest([record]), 1)
        self.assertTrue(timeline.add_summary(int(record["ts"] // 600) * 600, "在 Code 里改 diagnostics.ts",
                                             timeline.revision))
        status, proposal = self.send("POST", "/integration/reminders", INTEGRATION, {"text": "交周报", "due_at": now + 3600})
        self.assertEqual(status, 202)
        self.paths = {"/diag/observations/:request_id": f"/diag/observations/{request_id}",
                      "/integration/reminders/:request_id": f"/integration/reminders/{proposal['request_id']}",
                      "/integration/memory": "/integration/memory?q=" + quote("回答先给结论")}

    def test_user_coarse_fixtures(self):
        policy = Path(self.tmp.name) / "privacy.json"
        policy.write_text('{"sense_input_counts": true}', encoding="utf-8")
        self.server.privacy_config = policy
        beat = json.loads((FIXTURES / "user-coarse-minimal.json").read_text(encoding="utf-8"))
        self.server.clock = lambda: beat["ts"]
        self.server.user_now = UserNow(clock=self.server.clock)  # the fixture's absence id comes from this start
        full = json.loads((FIXTURES / "user-coarse-reply.json").read_text(encoding="utf-8"))
        minimal = {"presence": "present", "stage": "normal", "doing": "idle", "absence": None, "revision": 1, "typing": False,
                   "paused": False}
        for name, expected in (("minimal", (200, minimal)), ("full", (200, full)),
                               ("invalid", (400, {"error": "invalid_payload", "path": "front"}))):
            with self.subTest(name=name):
                beat = json.loads((FIXTURES / f"user-coarse-{name}.json").read_text(encoding="utf-8"))
                self.assertEqual(request(self.server, "POST", "/user/coarse", beat), expected)
        unread = {**json.loads((FIXTURES / "user-coarse-minimal.json").read_text(encoding="utf-8")), "idle_s": None}
        self.assertEqual(request(self.server, "POST", "/user/coarse", unread)[0], 200)  # the helper read no input time

    def test_get_bodies_match_schemas(self):
        backed = [r for r in REGISTRY if r.method == "GET" and r.response is not None and r.path not in SEEDED_ELSEWHERE]
        self.assertTrue(backed)
        self.seed_reads()
        for route in backed:
            template = (route.templates or (route.path,))[0]
            values = {**self.params, **self.route_params.get(template, {})}
            path = self.paths.get(template) or re.sub(r":(\w+)", lambda m: values[m[1]], template)
            name = route.response
            with self.subTest(method=route.method, path=path):
                self.assertEqual(route.method, "GET")
                status, real = self.get(path, TOKENS[route.tokens[0]] if route.tokens else None)
                self.assertEqual(status, 200)
                self.assert_schema(name, real)


if __name__ == "__main__":
    unittest.main()
