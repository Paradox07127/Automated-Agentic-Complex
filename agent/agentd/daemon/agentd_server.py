from collections import OrderedDict, deque
import sys
import threading
import time

from api.handler import Handler
from api.stack import ServerSources, notify as stack_notify
from sessions.approvals import ApprovalBroker
from brain import characters
from brain.persona import called, localized, render_brief_persona
from daemon.announce import AnnounceMixin
from daemon.character_switch import CharacterSwitchMixin
from character.binding import bound, effective
from daemon.constants import SPEECH_TRACES
from daemon.context import ContextMixin
from daemon.diagnostics import DiagnosticsMixin
from daemon.error_record import ErrorLog
from daemon.inbox import Inbox
from daemon.ingest import IngestMixin
from daemon.lifecycle import LifecycleMixin
from daemon.line import Line
from daemon.memory_sync import MemorySyncMixin
from daemon.piloting import PilotingMixin
from daemon.rituals_glue import RitualsGlueMixin
from daemon.speech_control import SpeechControlMixin
from daemon.stack_view import StackView
from daemon.switches import SwitchesMixin
from daemon.timed_work import TimedMixin
from daemon.tracing import TracingMixin
from daemon.turns import TurnsMixin
from daemon import watching
from infra import plugins
from infra.local_server import LocalServer
from character.feed import Feed
from character.focus import Focus
from character.gate import Gate
from character.guide import Guide
from character.interactions import PRESETS
from character.mood import Mood
from character.mood_bubble import MoodBubble
from character.outfit import Outfit
from character.visitor import Visitor
from character.outside import Outside
from character.together import Together
from character.returning import Return
from character.routine import Routine
from character.stickers import Stickers
from observation.desktop_presence import PresenceFeed
from observation.privacy import ConsentPolicy, saved_switch, saved_value
from sessions.registry import Registry
from observation.spatial import Spatial
from observation.user_now import UserNow
from observation.user_state import BeforeAway
from observation.watch import WatchTogether
from traces.motion_lane import MotionLane
from traces.stage_times import StageTimes
from infra.localtime import wall
from infra.shell_requests import ShellRequests
from voice.voice_provider import NoVoice

PROACTIVE_LINES = 64
NUDGED = 20
DIAG_ITEMS = 512


_DEFAULT_CHARACTER = object()



class AgentdServer(AnnounceMixin, TimedMixin, TurnsMixin, SpeechControlMixin, ContextMixin, SwitchesMixin, IngestMixin,
                   CharacterSwitchMixin, PilotingMixin, RitualsGlueMixin, MemorySyncMixin, TracingMixin, DiagnosticsMixin,
                   LifecycleMixin, LocalServer):
    state_dir = None
    # A page opens several independent reads at once. Buffer that burst until accept() catches up.
    request_queue_size = max(32, LocalServer.request_queue_size)
    max_connections = 256  # each approval that waits for the user holds one, beside those of the pages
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

    def live_serving(self, wait=False):
        """What `live.chat.serving` says of the model picked now."""
        from live.chat import serving
        return serving(self.character_agent and self.character_agent.engine, lambda: self.live_key.read() if self.live_key else "",
                       saved_value(self.privacy_config, "live_provider") or "", wait)

    def _live_serves(self):
        """(who serves it, model, OpenAI key, ChatModel) of a collaboration that starts now; the last two are empty where nothing does."""
        from live.chat import ChatModel
        from live.provider import TERRA
        payer, model = self.live_serving(wait=True) or (None, TERRA)
        if payer in (None, "key"):
            return payer, model, self.live_key.read() if payer else "", None
        chat = ChatModel(self.character_agent.engine, None if payer == "chat" else payer, model)
        return payer, chat.name, "", chat

    def _live_persona(self):
        if not self.character:
            return ""
        card, _ = bound(self.characters.load_card(self.character), effective(self))
        return render_brief_persona(called(localized(card, self.reply_language_fixed()), self.memory.title()))

    def _live_sessions(self):
        from live.provider import preferences
        from live.session import LiveSessions
        return LiveSessions(self.guide, self.feed.publish, trace=self._trace, egress=lambda: self.egress,
                            paused=self.hidden, user_turn=self.user_now.user_turn, speech_cancelled=self._speech_cancelled,
                            serves=self._live_serves, feels=self._live_feels,
                            preferences=lambda: preferences(self.privacy_config),
                            appearance=lambda: saved_value(self.privacy_config, "live_appearance"),
                            controller=lambda: self.character_agent, wake_voice=lambda: self.voice.wake(),
                            persona=self._live_persona,
                            language=lambda: self.word_language(), reply_language=lambda: self.reply_language_fixed(),
                            voice=lambda: self.speech if self.speech is not None and self.voice.voiced()
                            and not self._text_only("text") else None)

    def _watch_changed(self):
        # without the window: the feed keeps its events for a replay
        self.feed.publish("watch_state", {})
        self.spatial.wake()

    @property
    def tally(self):
        return self.attention if self.attention is not None else self.her_tally

    @property
    def seen_stores(self):
        """{name: store} of what was seen, typed and worked on, each open whichever features are on: a deletion clears each."""
        stores = {"timeline": self.idle_timeline if self.timeline is None else self.timeline, "frames": self.frames,
                  "coding": self.coding, "summaries": self.summaries, "attention": self.tally}
        return {name: store for name, store in stores.items() if store is not None}

    @property
    def voice(self):
        return self._voice

    @voice.setter
    def voice(self, provider):
        if hasattr(self, '_voice'):
            self._voice.on_change = None
        self._voice = provider
        provider.on_change = self.publish_voice

    def publish_voice(self, state):
        self.feed.publish('voice_state', {**state.wire(), 'muted': self.muted})

    def __init__(self, address, hook_token, ui_token, broker=None,
                 tick_interval=0.5, gate=None, mouth=None,
                 events_token=None, attention=None, share_screen_text=False,
                 interaction=PRESETS["balanced"], repository=None, integration_token=None, character=_DEFAULT_CHARACTER,
                 motion_edits=None, shared_stickers=None):
        self.interaction = interaction
        self.motion_edits = motion_edits  # None: her package's motions as they are
        self.startup_stage = "ready"
        self.degraded = []
        self.hook_token = hook_token
        self.ui_token = ui_token
        self.events_token = events_token
        # External agents' MCP server and CLI: the /integration/* routes only, so they propose and never decide.
        self.integration_token = integration_token
        self.integration_proposals = OrderedDict()
        self.registry = Registry()
        self.broker = broker or ApprovalBroker()
        self.feed = Feed()
        self.shell = ShellRequests(self.feed)
        self.inbox = Inbox(self.feed.publish)
        self.stack_view = StackView(self.feed, ServerSources(self), lambda: stack_notify(self), self.inbox)
        self.guide = Guide(self.feed.publish)
        self.presence_feed = PresenceFeed(self)
        self.mood_bubble = MoodBubble(self.feed.publish, lambda: self.avatar["visible"] and not self.spatial.dancing(),
                                      at_table=lambda: self.spatial.at_table(),
                                      own=lambda: self.characters.package(self.character).bubbles() if self.character else {})
        self._announce_slots = {}
        self._ended = {}  # slot key -> clock time its terminal announcement was slotted or voiced
        self._announce_lock = threading.Lock()
        self._reported_tasks = set()
        self.gate = gate or Gate(interaction=self.interaction)
        self.visitor = Visitor(self.feed.publish, self._visitor_welcome)
        self.focus = Focus(clock=lambda: self.clock())
        self.mouth = mouth
        self.models = None
        self.live_key = None
        self.character_agent = None
        self.runtime_notice = None
        self.characters = repository or characters.Repository()
        self.stickers = Stickers(lambda: self.characters, shared_dir=shared_stickers)
        self.character = self.characters.startup() if character is _DEFAULT_CHARACTER else character
        self.no_character = self.character is None
        self.not_loaded = None  # Repository.refusal of the character to start with
        self.character_voice_enabled = True
        self.character_since = float("-inf")  # clock time of the last switch
        self._switch_lock = threading.RLock()  # a switch, the claim of a line, the pending gift
        self._switched, self._switching = threading.Condition(self._switch_lock), 0  # switches asked for and not over
        self._one_switch = threading.Lock()
        self._stops = 0  # stops by the user, which a message that waits for a switch compares
        self.mouth_factory = None  # character id -> Mouth; None while the mouth is off
        self.speech = None  # SpeechRelay to the ws TTS; None keeps lines text-only
        self.speech_lines = Feed(512)  # C2 lines for /speech, which every relay writes; its seq is their stream_seq
        self.attention = attention
        self.her_tally = None
        self.timeline = None
        self.idle_timeline = None  # the open timeline while Screen Awareness, which writes it, is off
        self.frames = None
        self.coding = None
        self.activity_db = None
        self.runs = None
        self.summaries = None
        self.summarizer = None
        self.share_screen_text = share_screen_text
        self.share_typed_text = False
        self.share_agent_sessions = False
        self.share_screenshots = True
        self.share_background_screenshots = False
        self.privacy_config = None
        self._live_lock = threading.Lock()
        self.consent = ConsentPolicy(lambda: self.privacy_config, lambda: {
            "window_text": self.share_screen_text or self.capture is not None and self.capture.share_text,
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
        self.watch = WatchTogether(lambda: "plugin_off" if not plugins.on("watch_together") else "hidden" if self.hidden()
                                   else "quiet" if self.observation_paused() else None,
                                   self._watch_changed, watching.viewer(self, lambda: self.feed.publish("watch_state", {})))
        self.user_now.film = self.watch.viewer.moving
        self.coarse_logged = None
        self.quiet_until = None  # clock time do not disturb ends, math.inf until it is ended, or None while it is off
        self._quiets = []  # [start, end] of each in the last RAW_PAST seconds, for events sent after it
        self._hides = []
        self.before_away = BeforeAway()
        self._state_lock = threading.Lock()
        self.episodes = None
        self.worklog = None
        self.avatar ={"visible": True, "reason": None, "since": wall(self.clock())}
        self.avatar_reported = threading.Event()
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
        self._unspoken_told = False
        self._tts_last = None
        self._speaking = None
        self._audible = deque(maxlen=SPEECH_TRACES)
        self.mood = Mood(lambda: None if self.hidden() else self.character, self._decision, clock=lambda: self.clock())
        self.together = Together(lambda: None if self.hidden() else self.character, clock=lambda: self.clock())
        self.outfit = Outfit(lambda: None if self.hidden() or not plugins.on("garment_pull") else self.character, clock=lambda: self.clock())
        self.behavior = None
        # +1 per turn: a line, look or speech of an older generation is dropped
        self.turn_generation = 0
        self.spatial = Spatial(self.spatial_situation, self.registry.publish_event, lambda: self.turn_generation,
                               self.registry.epoch, shown=lambda: (self.character, self.registry.current_intent), interaction=self.interaction,
                               trace_epoch=lambda: self.trace_generation, routine=Routine(),
                               lane=self.motion_lane)
        self.body_state = self.spatial.body_state
        self.guide.on_change(self.spatial.director.guided)
        self.spatial.director.arrived = self.guide.arrived
        self.guide.dress(lambda: {"stroke": "cursor"} if saved_value(self.privacy_config, "act_marks") == "cursor"
                         else chooser.pack.annotate if (chooser := self.spatial.chooser) is not None else None)
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.motion = None
        package = self.characters.body(self.character) if self.character is not None else None
        self._use_motion(package and package.key, self.motion_chooser(self.character, package))
        self.returning = Return(self.spatial, lambda: saved_switch(self.privacy_config, "greet_on_resume"),
                                clock=lambda: self.clock())
        self.spatial.consumed.seen = self.returning.ended
        self.proactive_log = None
        self.thoughts = None
        self.signals = None
        self.gate.user = self.user_now.snapshot
        self.gate.film = self.watch.viewer.moving
        self.gate.dancing = lambda: self.spatial.dancing()
        self.gate.at_table = lambda: self.spatial.at_table()
        self.outside = Outside()
        self.outside.changed = self._held_or_not
        self.boarded = None  # the piloting.pilot.Pilot that drives her
        self.boarding = None  # the user's bot that will once it is connected
        self.allowed_pilots = self.bots = None
        self.gate.held = self.spatial.held = self.outside.held
        self.user_now.subscribe(self.user_event)
        self._feedback_lock = threading.Lock()
        self._nudged = deque(maxlen=NUDGED)  # window ids of dialogs told of since the user last spoke
        self._proactive_lines = deque(maxlen=PROACTIVE_LINES)
        self.rituals = None
        self.letters = None
        self._letter_after = 0.0  # time.monotonic() from which a birthday letter may be tried
        self._letter_thread = threading.Thread()  # that of the last try
        self._born = None  # (package key, (month, day) or None) of the character shown last
        self._greeting_owed = False  # the user is here since the last look at her first greeting of the day
        self._greeting_line = None  # line_id of the last one
        self._gift_pending = None
        self._last_scripted = {}
        self.history = None
        self.timed = None
        self.memory = None
        self._voiced_lines = OrderedDict()  # line_id -> each Line that had a voice of late: receipts still tell what was heard
        # line_id -> whether its words went too, of each line a memory change took back; under _write_lock
        self._erased = OrderedDict()
        self._voiced = None
        # _begin_utterance's read and write of _voiced; not _turn_lock, which _cut holds while it takes _announce_lock
        self._voiced_lock = threading.Lock()
        self._played_turn = None
        self.egress = None
        self.usage = None
        self.breeze_models = None
        self.recognizer_model = None
        self.trace = None
        self.desk = None
        self.trace_errors = 0
        self.errors = ErrorLog(lambda line: None)
        self._speech_failed_turns = deque(maxlen=SPEECH_TRACES)
        self.stage_times = StageTimes()
        self._turn_trace = None
        self._speech_traces = OrderedDict()
        self._sprayed = 0  # the seconds of being sprayed last told
        self._water_line = None  # the id of her latest line about being sprayed
        self._outfit_line = None  # and about her clothes
        self._clause_intents = OrderedDict()  # by clause_id: the event told of it
        self._early_speech = OrderedDict()
        self._speech_trace_lock = threading.Lock()
        self.muted = False
        self.voice_volume = 1.0  # 0 to 1
        self.ui_language = "zh-Hans"
        self.voice = NoVoice()
        self.tts_credentials = {}
        self.voice_speed = None
        self.mocap = None
        self.card_table = None
        self.dailies = {}  # game -> its play.dailies.Game
        self.live = self._live_sessions()
        self.on_switch = {"card_game": lambda on: on or self._leave_table("plugin_off"),
                          "game_dailies": lambda on: [game.switch(on) for game in self.dailies.values()],
                          "screen_live": lambda on: on or self.live.stop("plugin_off"),
                          "watch_together": lambda on: on or self.watch.stop("plugin_off")}
        """Plug-in id -> what else its switch does while agentd runs, called with whether it runs now."""
        self.session_logs = None
        self.spatial_thread = None
        self._live_lines = set()
        # the newest line of the main session; the newest one the user's words opened; the last one that delivered
        self._line = self._user_line = self._last_delivered = Line(self)
        self._voice_trials = set()
        self._turn_lock = threading.RLock()
        self._look = None  # request_id the current turn waits for
        self._looks = set()  # request_ids of implicit looks asked for under _turn_lock, which a stop withdraws
        # Guards a turn's read of the window and character swaps; not held during streaming.
        self._mouth_lock = threading.Lock()
        self._mouth_cv = threading.Condition()
        self._streaming_lines = 0
        self._delivering = None  # the line that has the mouth, or had it last
        self._mouth_left = 0  # times a switch stopped waiting for a line, which then no longer counts as streaming
        self._receipts = OrderedDict()
        self._receipts_lock = threading.Lock()
        self.receipts_db = None
        self._stopped = threading.Event()
        self.closing = False
        self._closing_lock = threading.Lock()
        self._shut = threading.Event()
        self.trace_generation = 0  # +1 per DELETE /attention: an older trace stores nothing
        self._write_lock = threading.Lock()  # a turn's check that its topic exists and its write are one step
        self._connections = threading.BoundedSemaphore(self.max_connections)
        self._ticker = None
        self._free_since = None  # time.monotonic() since when nothing keeps a waiting answer; None while something does
        self._served = False
        super().__init__(address, Handler)
        self._ticker = threading.Thread(target=self._tick_loop, args=(tick_interval,), daemon=True)
        self._ticker.start()

    def _beat(self, now, due):
        # Storage opens the saved observations before startup_privacy has applied the user's switches.
        if self.memory is not None and self.startup_stage != "storage":
            super()._beat(now, due)
