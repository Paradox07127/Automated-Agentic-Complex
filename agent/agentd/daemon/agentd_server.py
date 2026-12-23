"""AgentdServer, the HTTP server that composes the daemon mixins, and StateView."""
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
from sessions.day_summary import DEFAULT_ROOT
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
from infra.localtime import wall
from voice.voice_provider import NoVoice

PROACTIVE_LINES = 64  # proactive lines POST /feedback still knows
DIAG_ITEMS = 512  # /diag/stream items kept for a reconnect


class NoLive:
    """The live sessions while the screen_live plug-in is off, whose code is then not loaded."""
    active = stop = reached = staticmethod(lambda *_, **__: False)
    browser_step = staticmethod(lambda *_, **__: {})


class StateView:
    """Her state as Spatial, Behavior, the Gate and the mouth read it. With affects_behavior off every event
    still reaches server.state, but each weight and factor is 1, she is neither tired nor engaged, and she has no
    labels or summary."""

    def __init__(self, server):
        self.server = server

    def __getattr__(self, name):  # on_event, advance, flush; without server.state (no character) they do nothing
        state = self.server.state
        return (lambda *_, **__: None) if state is None else getattr(state, name)

    @property
    def affects(self):
        """Without server.state (no character) she reads as with affects_behavior off."""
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
_REPORTED_TASKS_CAP = 2048


class _BoundedSet:
    """FIFO-bounded set-like container: evicts the oldest entry past maxsize."""

    def __init__(self, maxsize):
        self._items = OrderedDict()
        self._maxsize = maxsize

    def __contains__(self, item):
        return item in self._items

    def add(self, item):
        self._items[item] = None
        self._items.move_to_end(item)
        while len(self._items) > self._maxsize:
            self._items.popitem(last=False)

    def discard(self, item):
        self._items.pop(item, None)

    def clear(self):
        self._items.clear()


class AgentdServer(AnnounceMixin, TurnsMixin, SpeechControlMixin, ContextMixin, SwitchesMixin, IngestMixin,
                   CharacterSwitchMixin, RitualsGlueMixin, MemorySyncMixin, TracingMixin, DiagnosticsMixin,
                   LifecycleMixin, ThreadingHTTPServer):
    state_dir = None
    daemon_threads = True
    # A page opens several independent reads at once. Buffer that burst until accept() catches up.
    request_queue_size = max(32, ThreadingHTTPServer.request_queue_size)
    max_connections = 32
    request_idle_timeout = 15  # seconds waiting for socket I/O, including a blocked stream write
    no_character = False  # main(): the library has no character; needs_character routes answer 409 no_character

    def process_request(self, request, client_address):
        # Reserve a slot before ThreadingMixIn creates a worker. Close excess sockets without blocking accept().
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
            # main() attaches the trace store once the shared database is open.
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
        """The AttentionStore whose rollup the daily brief reads and her stances and clips go to; None without one."""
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
        """repository: the character library (brain.characters.Repository); None reads the development sources."""
        self.interaction = interaction
        self.startup_stage = "ready"  # main() walks it through its init stages; before "publishing" only /health answers
        self.degraded = []  # names of optional subsystems that failed to start
        self.hook_token = hook_token
        self.ui_token = ui_token
        # Read-only token for the renderer: GET /events and /state, never a decision.
        self.events_token = events_token
        # External agents' MCP server and CLI: the /integration/* routes only, so they propose and never decide.
        self.integration_token = integration_token
        self.integration_proposals = OrderedDict()  # api.integration: reminder request_id -> its outcome so far
        self.registry = Registry()
        self.broker = broker or ApprovalBroker()
        self.feed = Feed()
        self.inbox = Inbox(self.feed.publish)  # main gives it its file and follows the feed's announcements with it
        self.stack_view = StackView(self.feed.publish, ServerSources(self), lambda: stack_notify(self))  # main follows the feed with it
        self.guide = Guide(self.feed.publish)  # main gives it its desktop client
        self.presence_feed = PresenceFeed(self)  # main runs its loop
        self._announce_slots = {}  # slot key -> (slotted at, feed seq, headline, kind, level, held by a dance), oldest first (see announce)
        self._ended = {}  # slot key -> clock time its terminal announcement was slotted or voiced
        self._announce_lock = threading.Lock()
        self._reported_tasks = _BoundedSet(_REPORTED_TASKS_CAP)
        self.gate = gate or Gate(interaction=self.interaction)
        self.gate.enabled = self.gate.enabled and self.interaction.proactive_speech
        self.focus = Focus(clock=lambda: self.clock())  # main() gives it its state-dir file
        self.mouth = mouth
        self.models = None  # app-owned model settings and ChatGPT registrations
        self.live_key = None  # independent credential for explicit desktop collaboration
        self.character_agent = None  # personal services + selectable harness; initialized after existing stores
        self.runtime_notice = None  # RuntimeNotice of character_agent's runtime snapshot, once main() wires it
        self.facing_decisions = None  # quiet role decisions; no fixed focus-time orientation policy
        self.characters = repository or characters.Repository()
        self.character = self.characters.startup() if character is _DEFAULT_CHARACTER else character
        self.no_character = self.character is None
        self.character_voice_enabled = True
        self.character_generation = 0  # +1 per committed switch
        self.switch = None  # the open character switch {switch_id, to, expires_at, card, mouth}, or None
        self._committed = {}  # switch_id -> (clock time of its commit, the commit's 200 body)
        # Control-panel sends validate the active conversation and enter say atomically.
        self._switch_lock = threading.RLock()
        self.mouth_factory = None  # character id -> Mouth; None while the mouth is off
        self.speech = None  # SpeechRelay to the ws TTS; None keeps lines text-only
        self.attention = attention  # AttentionStore; None answers the attention endpoints with 503
        self.her_tally = None  # AttentionStore of the daily brief without screen awareness: only her stances and clips go in
        self.timeline = None  # observation.timeline.Timeline; None answers POST /context/timeline with 503
        self.summarizer = None  # observation.summary.Summarizer, which the tick thread runs; None makes no summaries
        # Text collection and sharing are opt-in; saved revocations take effect without restart.
        self.share_page_text = share_page_text
        self.share_typed_text = False  # share_typed_text: AX field text and hook prompts may be kept
        self.share_agent_sessions = False  # share_agent_sessions: live coding-session content may be kept
        self.share_screenshots = True  # share_screenshots; the vision also serves background screenshots alone
        self.share_background_screenshots = False  # share_background_screenshots: images she was not asked for
        self.privacy_config = None
        self._live_lock = threading.Lock()  # one POST /settings/changed applies at a time
        self.consent = ConsentPolicy(lambda: self.privacy_config, lambda: {
            "window_text": self.capture is not None and self.capture.share_text,
            "page_text": self.share_page_text,
            "screenshots": self.share_screenshots and self.capture is not None and self.capture.vision is not None,
            "background_screenshots": self.share_background_screenshots and self.capture is not None
                                      and self.capture.vision is not None,
            "typed_text": self.share_typed_text,
            "agent_sessions": self.share_agent_sessions})
        self._stored_scope = None  # the (permissions, level) forget_rescoped_observations last compared the store with
        self.computer_control = None
        self.sessions = None  # SessionManager for own sessions; None answers /sessions with 503
        self.capture = None  # CaptureManager; None answers /context/text, /context/image with 503
        self.clock = time.time  # the pause and DELETE /observation cutoffs, the announce slots' TTL
        self.motion_lane = MotionLane(self._trace, cleared=lambda: self.trace.cleared if self.trace is not None else 0)
        # with or without plug-ins; main runs its tick loop
        self.user_now = UserNow(clock=lambda: self.clock(), lane=self.motion_lane)
        self.coarse_logged = None  # (presence, stage, doing) the last /user/coarse log line was for
        self.paused_until = None  # PUT /observation/paused: clock time the pause ends, or None
        self.quiet_until = None  # PUT /observation/quiet: clock time quiet ends, or None
        self._quiet_meeting = False
        self._pauses = []  # [start, end] of each pause in the last RAW_PAST seconds, for events sent after it
        self._meetings = []  # the same for the meeting switch; apart, so resuming a pause does not end a meeting
        self._hides = []  # the same for her hidden spans
        self.correction = None  # PUT /context/activity: {"activity", "until", "focus_id"}, or None
        self.user_state = UserState()
        self._state_lock = threading.Lock()  # activity() read to update vs forget_user_state()
        self.episodes = None  # Episodes; None keeps no episodes
        self.worklog = None  # WorkLog; None keeps no work memory
        self.avatar ={"visible": True, "reason": None, "since": wall(self.clock())}  # PUT /avatar/visibility
        self.avatar_reported = threading.Event()  # the shell's first PUT /avatar/visibility, sent once agentd is ready
        self.dispatcher = Dispatcher(self.broker)
        self._decision_traces = OrderedDict()  # decision key -> {"trace_id", "last", "at"} (see _decision)
        self._decision_lock = threading.Lock()
        self.gate.on_decision = self.broker.on_decision = self._decision
        self.diag = Feed(DIAG_ITEMS)  # /diag/stream items: state, trace, decision
        self._diag_lock = threading.Lock()
        self._diag_seen = {}  # block -> (its data without DIAG_VOLATILE, updated_at)
        self.hook_files = {}  # "claude" -> the hook settings file /diag/state checks; main sets it
        self._hook_installed = {}  # hook file -> ((mtime_ns, size), or None while missing; its installed value)
        self._hook_edit_lock = threading.Lock()
        self.hook_seen = {}  # "claude" -> time.time() of the last hook request
        self._diag_sent = None  # the updated_at values of the last state item
        self._diag_clients = 0
        self.speech_readers = 0  # open GET /speech streams, i.e. renderers
        self._started_at = time.time()
        self._assembled = None  # (time, items) of the latest context.assembled
        self._refused = None  # the latest refused look (see look)
        self._speech_failed = None  # the latest speech_failed: {speech_id, reason, at}
        self._tts_last = None  # how the TTS ended the latest speech: {result, at}
        self._speaking = None  # speech_id spoken last; _audible holds the ones whose audio began
        self._audible = deque(maxlen=SPEECH_TRACES)
        self._browser_at = None  # time of the latest extension message
        self._last_judge = None  # the latest proactive judge.decided: {backend, answers, at}
        self.behavior = None  # Behavior; gets dispatch results for its react
        self.state = None  # CharacterState: her own energy, engagement and mood; None records nothing
        self.state_affects = True  # PUT /character/state/switch; kept in memory only
        self.state_view = StateView(self)
        # +1 per turn: a line, look or speech of an older generation is dropped.
        self.turn_generation = 0
        # spatial behaviors on /events; main() starts its loop
        self.spatial = Spatial(self.spatial_situation, self.registry.publish_event, lambda: self.turn_generation,
                               self.registry.epoch, interaction=self.interaction,
                               trace_epoch=self._trace_epoch, routine=Routine(state=self.state_view),
                               lane=self.motion_lane)
        self.body_state = self.spatial.body_state  # the renderer's latest body_state, which the Director reads
        self.guide.on_change(self.spatial.director.guided)
        self.spatial.director.arrived = self.guide.arrived
        self.guide.attend(lambda: self.spatial.stage() != "offstage")
        self.guide.dress(lambda: chooser.pack.annotate if (chooser := self.spatial.chooser) is not None else None)
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.spatial.use_motion(self.motion_chooser(self.character))
        # the one performance on a user.return; greet_on_resume is the shell's saved setting
        self.returning = Return(self.spatial, lambda: saved_switch(self.privacy_config, "greet_on_resume"),
                                clock=lambda: self.clock())
        self.spatial.consumed.seen = self.returning.ended
        self.proactive = None  # Proactive; sees every stored heartbeat
        self.proactive_log = None
        self.thoughts = None  # Thoughts: session transitions and the spatial poll's scene reach it; None thinks nothing
        self.signals = None  # Signals: session and work signals as thoughts; a return releases the ones it held
        self.user_now.subscribe(self.user_event)
        self._feedback_lock = threading.Lock()
        self._feedback_seen = set()
        self._proactive_lines = deque(maxlen=PROACTIVE_LINES)  # line_ids of the proactive lines started
        self.rituals = None  # Rituals; None answers POST /interaction/tap with {"kind": null}
        self._ritual_kinds = []  # the pending kinds the last /feed pending item named
        self._ritual_since = None  # self.clock() when that item was published
        self._ritual_lock = threading.Lock()
        self._gift_pending = None
        self._last_scripted = {}  # (character, event) -> last authored line started
        self.history = None  # History; None keeps lines off disk and answers /history with 503
        self.tasks = None  # TaskLedger; main shares it with the dispatcher and sessions; None answers /tasks 503
        self.commitments = None  # Commitments; None answers 「提醒我…」 with 503
        self.ledger_root = DEFAULT_ROOT  # the harness event ledger GET /day/segments reads; main sets --ledger-root
        self.memory = None  # Memory; None injects no facts and answers /memory with 503
        # Facts the latest line used: {line_id, cancel, facts: {(fact_id, version)}, texts: {fact_id: text as used},
        # entry: its mouth.history turn}
        self._turn_facts = None
        self._line_entries = OrderedDict()  # line_id -> its mouth.history turn, for lines sent to TTS
        self._heard = OrderedDict()  # line_id -> what was heard of it; a cut can come before its row (see _settle)
        # line_id -> (its user message, the user messages of the window's turns before it, oldest first, (fact_id,
        # version, text as used) of each fact it used) of a line the user cut, cancelled until a receipt says some of
        # it was heard
        self._cut_lines = OrderedDict()
        # line_id -> whether its words went too, of each line a memory change took back; guarded by _write_lock
        self._erased = OrderedDict()
        # ("keep", turn, the user messages of the window's turns before it, oldest first), ("heard", turn, None): its
        # assistant message is now turn[1], and ("drop", turn, None) changes to mouth.history that only a holder of
        # _mouth_lock makes (see _apply_window_ops); guarded by _write_lock
        self._window_ops = []
        self._voiced = None  # (turn_id, utterance_id, interrupt_policy) of the latest line or announcement voiced
        # _begin_utterance's read and write of _voiced; not _turn_lock, which _cut holds while it takes _announce_lock
        self._voiced_lock = threading.Lock()
        self._played_turn = None  # turn_id of the latest speech the renderer reported started
        self.egress = None  # the EgressPolicy every model call shares; its redactions feed the diagnostics
        self.usage = None  # UsageMeter every model call records into; None shows null in /diag/state
        self.breeze_models = None  # BreezeModels, once main() builds it
        self.vram_handoff = None  # main()'s VramHandoff from the voice's Breeze to local motion generation, or None
        self.trace = None  # TraceStore (T1); None emits nothing and answers /trace/* with 503
        self.desk = None  # DeskLog; None records no touches or desk spans and answers /interaction/record with 503
        self.trace_errors = 0  # events the store refused; a line never stops for its trace
        self.errors = ErrorLog(lambda line: None)  # main writes it to <support>/logs/agentd-error.jsonl
        self._speech_failed_turns = deque(maxlen=SPEECH_TRACES)  # turn_ids with a speech_failed record
        self.stage_times = StageTimes()  # the traced spans /diag/state `stages` takes its medians from
        self._turn_trace = None  # the current turn's trace (see _open_trace); a cancel lands in it
        self._speech_traces = OrderedDict()  # speech_id -> the trace of the line it voices
        self._early_speech = OrderedDict()  # speech_id -> relay events that came before speak() returned
        self._speech_trace_lock = threading.Lock()
        self.muted = False
        self.voice_volume = 1.0  # her speech volume, 0 to 1: config.json voice_volume
        self.ui_language = "zh-Hans"  # the app's display language: --ui-language, then POST /settings/changed
        self.voice = NoVoice()  # or an EngineVoice; speech and tts_ensurer are its relay() and ensurer once main() builds it
        self.tts_ensurer = None  # ServiceEnsurer that starts the ws TTS on demand (--tts-ensure-host)
        self.tts_credentials = {}  # service id (voice_provider.SERVICES) -> its TtsCredential; main() builds them
        self.gsv_variant = "v5turbo"  # the built-in engine's base model, agentd's --gsv-variant
        self.tts_urls = {}  # service id -> its --<service>-url, None when not given; empty while the voice plug-in is off
        self.voice_speed = None  # VoiceSpeed for GET /capabilities' voice_slow; main() builds it for the local engine
        self.motion = None  # Performer, once main() builds it; None drops a line's motion markers
        self.mocap = None  # MocapService while the motion capture plug-in is on
        self.card_table = None  # api.play's game of twenty-one, made by the first /play request
        self.live = self._live_sessions() if plugins.on("screen_live") else NoLive()
        self.session_logs = None  # SessionLogs: the coding-session log tailer main() builds
        self.spatial_thread = None  # the thread running spatial's poll, once main() starts it
        self._line_cancel = threading.Event()
        self._live_lines = set()  # cancel events of lines still waiting or streaming
        self._side_lines = set()  # cancel events of side lines (input while the foreground run works), until they end
        self._line_context = {}  # cancel event of the last main line and of each side line -> (line_id, types used)
        self._line_consent = {}  # cancel event -> consent epoch at context assembly
        self._line_material = {}  # cancel event -> start_line's material, until its context is assembled
        self._context_cut = set()  # cancel events of live lines ended by a cleared or corrected context item
        self._user_cut = set()  # cancel events of live lines the user cut: a key, 「停下」, new input or a switch
        self._turn_lock = threading.RLock()
        self._look = None  # request_id of the look the current turn waits for
        self._looks = set()  # request_ids of implicit looks asked for under _turn_lock, which a stop withdraws
        # Guards short mouth.history reads/mutations and character swaps; not held during streaming.
        self._mouth_lock = threading.Lock()
        self._mouth_cv = threading.Condition()
        self._streaming_lines = 0  # 1 while a line delivers (_run_line); the next one waits for 0
        self._slot_lock = threading.Lock()  # claim_line's check and start are one step
        self._receipts = OrderedDict()  # Idempotency-Key -> {"request", "done", "answer"}
        self._receipts_lock = threading.Lock()
        self.receipts_db = None  # the store load_receipts gave; None keeps receipts in memory only
        self._stopped = threading.Event()
        self._sync_privacy_due = True
        self.closing = False  # set by shutdown_cleanly: new tasks and approvals get 503 shutting_down
        self._closing_lock = threading.Lock()
        self._shut = threading.Event()  # set when the first shutdown_cleanly has finished
        self.resetting = False  # set while POST /reset runs: writes get 503 resetting, background writers wait
        self._reset_lock = threading.Lock()
        self.reset_generation = 0  # +1 per POST /reset: a turn's trace and row from before it are not stored after
        self.history_generation = 0  # +1 per chat clear (see clear_history), fencing a turn as reset_generation does
        self.trace_generation = 0  # +1 per DELETE /attention: a trace opened before it stores nothing after it
        self._write_lock = threading.Lock()  # a turn's reset_generation check and its write are one step
        self._connections = threading.BoundedSemaphore(self.max_connections)
        super().__init__(address, Handler)
        # TTL expiry and coalesced tool events must surface without new hook traffic.
        self._ticker = threading.Thread(target=self._tick_loop, args=(tick_interval,), daemon=True)
        self._ticker.start()
