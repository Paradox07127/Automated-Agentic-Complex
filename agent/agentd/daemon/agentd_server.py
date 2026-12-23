from collections import OrderedDict, deque
from http.server import ThreadingHTTPServer
import json
import sys
import threading
import time

from api.handler import Handler
from api.stack import ServerSources, notify as stack_notify
from sessions.approvals import ApprovalBroker
from brain import characters
from character.character_state import INTENSITY, TIRED
from daemon.announce import AnnounceMixin
from daemon.character_switch import CharacterSwitchMixin
from daemon.constants import SPEECH_TRACES
from daemon.context import ContextMixin
from daemon.diagnostics import DiagnosticsMixin
from daemon.error_record import ErrorLog
from daemon.inbox import Inbox
from daemon.ingest import IngestMixin
from daemon.lifecycle import LifecycleMixin
from daemon.memory_sync import MemorySyncMixin
from daemon.rituals_glue import RitualsGlueMixin
from daemon.speech_control import SpeechControlMixin
from daemon.stack_view import StackView
from daemon.switches import SwitchesMixin
from daemon.tracing import TracingMixin
from daemon.turns import TurnsMixin
from character.feed import Feed
from character.focus import Focus
from character.gate import Gate
from character.guide import Guide
from character.interactions import PRESETS
from character.proactive import WANT_COMMENT
from character.returning import Return
from character.routine import Routine
from observation.desktop_presence import PresenceFeed
from observation.privacy import ConsentPolicy, saved_switch, saved_value
from sessions.registry import Registry
from sessions.dispatch import Dispatcher
from observation.spatial import Spatial
from observation.user_now import UserNow
from observation.user_state import UserState
from traces.motion_lane import MotionLane
from traces.stage_times import StageTimes
from infra import plugins
from infra.paths import LEDGER_ROOT
from infra.localtime import wall
from voice.voice_provider import NoVoice

PROACTIVE_LINES = 64
DIAG_ITEMS = 512


class NoLive:
    active = stop = reached = staticmethod(lambda *_, **__: False)
    browser_step = staticmethod(lambda *_, **__: {})


class StateView:
    def __init__(self, server):
        self.server = server

    def __getattr__(self, name):
        state = self.server.state
        return (lambda *_, **__: None) if state is None else getattr(state, name)

    @property
    def affects(self):
        return self.server.state_affects and self.server.state is not None

    def snapshot(self):
        if self.server.state is None:
            return {"character_id": None, "energy": TIRED, "valence": None, "engagement": 0.0, "activity": None,
                    "labels": None, "causes": []}
        snapshot = self.server.state.snapshot()
        if self.server.state_affects:
            return snapshot
        return {**snapshot, "energy": max(snapshot["energy"], TIRED), "engagement": 0.0}

    def labels(self):
        return self.server.state.labels() if self.affects else None

    def summary(self, user):
        return self.server.state.summary(user) if self.affects else ""

    def weights(self, kinds):
        return self.server.state.weights(kinds) if self.affects else [1.0] * len(kinds)

    def intensity_range(self):
        return self.server.state.intensity_range() if self.affects else INTENSITY

    def comment_scale(self):
        return self.server.state.comment_scale() if self.affects else 1.0

    def mood_label(self, default):
        return self.server.state.mood_label(default) if self.affects else default


_DEFAULT_CHARACTER = object()



class AgentdServer(AnnounceMixin, TurnsMixin, SpeechControlMixin, ContextMixin, SwitchesMixin, IngestMixin,
                   CharacterSwitchMixin, RitualsGlueMixin, MemorySyncMixin, TracingMixin, DiagnosticsMixin,
                   LifecycleMixin, ThreadingHTTPServer):
    state_dir = None
    daemon_threads = True
    # A page opens several independent reads at once. Buffer that burst until accept() catches up.
    request_queue_size = max(32, ThreadingHTTPServer.request_queue_size)
    max_connections = 32
    request_idle_timeout = 15  # seconds waiting for socket I/O, including a blocked stream write

    def process_request(self, request, client_address):
        # before ThreadingMixIn creates a worker; closing the excess must not block accept()
        if not self._connections.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            request.settimeout(self.request_idle_timeout)
            super().process_request(request, client_address)
        except BaseException:
            self._connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._connections.release()

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ConnectionResetError, ConnectionAbortedError)):
            return  # the client dropped the connection; Windows clients reset idle kept-alive ones
        super().handle_error(request, client_address)

    def _live_sessions(self):
        from live.router import Router
        from live.session import LiveSessions
        return LiveSessions(self.guide, self.feed.publish, trace=self._trace,
                            paused=self.screen_paused, user_turn=self.user_now.user_turn,
                            secure_input=lambda: (self.attention is not None and self.attention.secure_input())
                            or (self.capture is not None and self.capture.readable(None) == "secure_input"),
                            window_blocked=lambda wid: (self.capture.readable(wid) if self.capture is not None else None)
                            or ("blacklisted" if self.attention is not None and self.attention.window_hidden(wid) else None),
                            allow_text=lambda: saved_value(self.privacy_config, "share_window_text") is True
                            and saved_value(self.privacy_config, "screen_context_level") in ("focused", "window"),
                            allow_browser=lambda: bool(self.attention and self.attention.browser_capture_allowed()),
                            allow_page=self.page_text_allowed,
                            provider=lambda: saved_value(self.privacy_config, "live_provider"),
                            appearance=lambda: saved_value(self.privacy_config, "live_appearance"),
                            controller=lambda: self.character_agent, wake_voice=lambda: self.voice.wake(),
                            api_key=lambda: self.live_key.read() if self.live_key else "",
                            router=lambda key: Router(key) if key else None,
                            character=lambda: self.characters.load_card(self.character).get("name", "") if self.character else "",
                            language=lambda: self.reply_language_code() or "zh-Hans",
                            voice=lambda: self.speech if self.speech is not None and self.voice.voiced()
                            and not self._text_only("text") else None)

    @property
    def trace(self):
        return self._trace_store

    @trace.setter
    def trace(self, store):
        self._trace_store = store
        if store is not None:
            with store.lock:
                row = store.db.execute("SELECT event FROM trace_events WHERE kind='judge.decided' AND EXISTS "
                    "(SELECT 1 FROM json_each(event, '$.attrs.answers') AS answer "
                    "WHERE json_extract(answer.value, '$.id')=?) ORDER BY id DESC LIMIT 1",
                    (WANT_COMMENT["id"],)).fetchone()
            if row is not None:
                event = json.loads(row[0])
                self._last_judge = {"backend": event["attrs"]["backend"], "answers": event["attrs"]["answers"],
                                    "at": event["t_wall"]}

    @property
    def tally(self):
        return self.attention if self.attention is not None else self.her_tally

    @property
    def voice(self):
        return self._voice

    @voice.setter
    def voice(self, provider):
        if hasattr(self, '_voice'):
            self._voice.on_change = None
        self._voice = provider
        provider.on_change = lambda state: self.feed.publish('voice_state', state.wire(provider.clock()))

    def __init__(self, address, hook_token, ui_token, broker=None,
                 tick_interval=0.5, gate=None, mouth=None,
                 events_token=None, attention=None, share_page_text=False,
                 interaction=PRESETS["balanced"], repository=None, integration_token=None, character=_DEFAULT_CHARACTER):
        self.interaction = interaction
        self.startup_stage = "ready"
        self.degraded = []
        self.hook_token = hook_token
        self.ui_token = ui_token
        # Read-only token for the renderer: GET /events and /state, never a decision.
        self.events_token = events_token
        # External agents' MCP server and CLI: the /integration/* routes only, so they propose and never decide.
        self.integration_token = integration_token
        self.integration_proposals = OrderedDict()
        self.registry = Registry()
        self.broker = broker or ApprovalBroker()
        self.feed = Feed()
        self.inbox = Inbox(self.feed.publish)
        self.stack_view = StackView(self.feed.publish, ServerSources(self), lambda: stack_notify(self))
        self.guide = Guide(self.feed.publish)
        self.presence_feed = PresenceFeed(self)
        self._announce_slots = {}
        self._ended = {}  # slot key -> clock time its terminal announcement was slotted or voiced
        self._announce_lock = threading.Lock()
        self._reported_tasks = set()
        self.gate = gate or Gate(interaction=self.interaction)
        self.gate.enabled = self.gate.enabled and self.interaction.proactive_speech
        self.focus = Focus(clock=lambda: self.clock())
        self.mouth = mouth
        self.models = None
        self.live_key = None
        self.character_agent = None
        self.runtime_notice = None
        self.facing_decisions = None
        self.characters = repository or characters.Repository()
        self.character = self.characters.startup() if character is _DEFAULT_CHARACTER else character
        self.no_character = self.character is None
        self.character_voice_enabled = True
        self.character_generation = 0
        self.switch = None  # {switch_id, to, expires_at, mouth}, or None
        self._committed = {}  # switch_id -> (clock time of its commit, the commit's 200 body)
        self._switch_lock = threading.RLock()
        self.mouth_factory = None  # character id -> Mouth; None while the mouth is off
        self.speech = None  # SpeechRelay to the ws TTS; None keeps lines text-only
        self.attention = attention
        self.her_tally = None
        self.timeline = None
        self.summarizer = None
        self.share_page_text = share_page_text
        self.share_typed_text = False
        self.share_agent_sessions = False
        self.share_screenshots = True
        self.share_background_screenshots = False
        self.privacy_config = None
        self._live_lock = threading.Lock()
        self.consent = ConsentPolicy(lambda: self.privacy_config, lambda: {
            "window_text": self.capture is not None and self.capture.share_text,
            "page_text": self.share_page_text,
            "screenshots": self.share_screenshots and self.capture is not None and self.capture.vision is not None,
            "background_screenshots": self.share_background_screenshots and self.capture is not None
                                      and self.capture.vision is not None,
            "typed_text": self.share_typed_text,
            "agent_sessions": self.share_agent_sessions})
        self._stored_scope = None
        self.computer_control = None
        self.sessions = None
        self.capture = None
        self.clock = time.time
        self.motion_lane = MotionLane(self._trace, cleared=lambda: self.trace.cleared if self.trace is not None else 0)
        self.user_now = UserNow(clock=lambda: self.clock(), lane=self.motion_lane)
        self.coarse_logged = None
        self.paused_until = None  # clock time the pause ends, or None
        self.quiet_until = None
        self._quiet_meeting = False
        self._pauses = []  # [start, end] of each in the last RAW_PAST seconds, for events sent after it
        self._meetings = []
        self._hides = []
        self.correction = None  # {"activity", "until", "focus_id"}, or None
        self.user_state = UserState()
        self._state_lock = threading.Lock()
        self.episodes = None
        self.worklog = None
        self.avatar ={"visible": True, "reason": None, "since": wall(self.clock())}
        self.avatar_reported = threading.Event()
        self.dispatcher = Dispatcher(self.broker)
        self._decision_traces = OrderedDict()
        self._decision_lock = threading.Lock()
        self.gate.on_decision, self.broker.on_decision = self._decision, self._broker_decided
        self.diag = Feed(DIAG_ITEMS)
        self._diag_lock = threading.Lock()
        self._diag_seen = {}
        self.hook_files = {}
        self._hook_installed = {}  # hook file -> ((mtime_ns, size), or None while missing; its installed value)
        self._hook_edit_lock = threading.Lock()
        self.hook_seen = {}
        self._diag_sent = {}
        self._diag_clients = 0
        self.speech_readers = 0
        self._started_at = time.time()
        self._assembled = None
        self._refused = None
        self._speech_failed = None
        self._tts_last = None
        self._speaking = None
        self._audible = deque(maxlen=SPEECH_TRACES)
        self._browser_at = None
        self._last_judge = None
        self.behavior = None
        self.state = None
        self.state_affects = True
        self.state_view = StateView(self)
        # +1 per turn: a line, look or speech of an older generation is dropped
        self.turn_generation = 0
        self.spatial = Spatial(self.spatial_situation, self.registry.publish_event, lambda: self.turn_generation,
                               self.registry.epoch, interaction=self.interaction,
                               trace_epoch=self._trace_epoch, routine=Routine(state=self.state_view),
                               lane=self.motion_lane)
        self.body_state = self.spatial.body_state
        self.guide.on_change(self.spatial.director.guided)
        self.spatial.director.arrived = self.guide.arrived
        self.guide.attend(lambda: self.spatial.stage() != "offstage")
        self.guide.dress(lambda: chooser.pack.annotate if (chooser := self.spatial.chooser) is not None else None)
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.spatial.use_motion(self.motion_chooser(self.character))
        self.returning = Return(self.spatial, lambda: saved_switch(self.privacy_config, "greet_on_resume"),
                                clock=lambda: self.clock())
        self.spatial.consumed.seen = self.returning.ended
        self.proactive = None
        self.proactive_log = None
        self.thoughts = None
        self.signals = None
        self.user_now.subscribe(self.user_event)
        self._feedback_lock = threading.Lock()
        self._feedback_seen = set()
        self._proactive_lines = deque(maxlen=PROACTIVE_LINES)
        self.rituals = None
        self._ritual_kinds = []
        self._ritual_since = None
        self._ritual_lock = threading.Lock()
        self._gift_pending = None
        self._last_scripted = {}
        self.history = None
        self.tasks = None
        self.commitments = None
        self.ledger_root = LEDGER_ROOT
        self.memory = None
        self._turn_facts = None
        self._line_entries = OrderedDict()
        self._heard = OrderedDict()
        self._cut_lines = OrderedDict()
        # line_id -> whether its words went too, of each line a memory change took back; under _write_lock
        self._erased = OrderedDict()
        # (op, turn, earlier user messages) a holder of _mouth_lock applies to mouth.history; under _write_lock
        self._window_ops = []
        self._voiced = None
        # _begin_utterance's read and write of _voiced; not _turn_lock, which _cut holds while it takes _announce_lock
        self._voiced_lock = threading.Lock()
        self._played_turn = None
        self.egress = None
        self.usage = None
        self.breeze_models = None
        self.vram_handoff = None
        self.trace = None
        self.desk = None
        self.trace_errors = 0
        self.errors = ErrorLog(lambda line: None)
        self._speech_failed_turns = deque(maxlen=SPEECH_TRACES)
        self.stage_times = StageTimes()
        self._turn_trace = None
        self._speech_traces = OrderedDict()
        self._early_speech = OrderedDict()
        self._speech_trace_lock = threading.Lock()
        self.muted = False
        self.voice_volume = 1.0  # 0 to 1
        self.ui_language = "zh-Hans"
        self.voice = NoVoice()
        self.tts_ensurer = None
        self.tts_credentials = {}
        self.gsv_variant = "v5turbo"
        self.tts_urls = {}
        self.voice_speed = None
        self.motion = None
        self.mocap = None
        self.card_table = None
        self.live = self._live_sessions() if plugins.on("screen_live") else NoLive()
        self.session_logs = None
        self.spatial_thread = None
        self._line_cancel = threading.Event()
        self._live_lines = set()
        self._side_lines = set()
        self._line_context = {}
        self._line_consent = {}
        self._line_material = {}
        self._context_cut = set()
        self._user_cut = set()
        self._turn_lock = threading.RLock()
        self._look = None  # request_id the current turn waits for
        self._looks = set()  # request_ids of implicit looks asked for under _turn_lock, which a stop withdraws
        # Guards short mouth.history reads/mutations and character swaps; not held during streaming.
        self._mouth_lock = threading.Lock()
        self._mouth_cv = threading.Condition()
        self._streaming_lines = 0
        self._slot_lock = threading.Lock()
        self._receipts = OrderedDict()
        self._receipts_lock = threading.Lock()
        self.receipts_db = None
        self._stopped = threading.Event()
        self.closing = False
        self._closing_lock = threading.Lock()
        self._shut = threading.Event()
        self.resetting = False
        self._reset_lock = threading.Lock()
        self.reset_generation = 0  # +1 per POST /reset: an older turn stores nothing
        self.history_generation = 0  # +1 per chat clear: likewise
        self.trace_generation = 0  # +1 per DELETE /attention: an older trace stores nothing
        self._write_lock = threading.Lock()  # a turn's reset_generation check and its write are one step
        self._connections = threading.BoundedSemaphore(self.max_connections)
        super().__init__(address, Handler)
        self._ticker = threading.Thread(target=self._tick_loop, args=(tick_interval,), daemon=True)
        self._ticker.start()
