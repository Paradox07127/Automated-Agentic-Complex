"""Where agentd's voice (TTS) comes from, and the state of that voice as a pure state machine.

`step` and `observe` are pure; a VoiceProvider holds the current VoiceState and applies them."""
from dataclasses import dataclass, replace
import json
from pathlib import Path
import threading
import time
from urllib.parse import urlsplit

from infra import paths
from infra.platform import plain_path
from observation.privacy import saved_value
from voice.base_model import BaseModel, load_manifest, root_for
from voice.breeze_models import MODEL_FILE
from voice.providers import gsv_api, openai_speech
from voice.providers.breeze_cpp import BreezeApiEngine, BreezeCppEngine
from voice.providers.breeze_cpp_proc import BreezeCppProcesses, run_device
from voice.providers.gsv_api import GsvApiEngine
from voice.providers.gsv_cpp import GsvCppEngine
from voice.providers.gsv_cpp_proc import FAILED, READY, STARTING, STOPPED, GsvCppProcesses
from voice.providers.gsv_remote import GsvRemoteEngine
from voice.providers.openai_speech import OpenAiSpeechEngine
from voice.reasons_generated import (BREEZE_MODEL_ABSENT, NOT_CONFIGURED, NOT_CONFIGURED_BREEZE_API,
                                     NOT_CONFIGURED_BREEZE_CPP, NOT_CONFIGURED_GSV_API, NOT_CONFIGURED_GSV_CPP,
                                     NOT_CONFIGURED_OPENAI_SPEECH,
                                     UNSUPPORTED_LANGUAGE_UNSUPPORTED, UNSUPPORTED_NO_API_VOICE, UNSUPPORTED_NO_MODEL,
                                     UNSUPPORTED_NO_OPENAI_VOICE, UNSUPPORTED_NO_REFERENCE, UNSUPPORTED_NO_VOICE)
from voice.references import References
from voice.speech import SpeechRelay
from infra.service_ensure import ServiceEnsurer

STATES = ("unknown", "probing", "ready", "cold", "unreachable", "off")
IDLE = 3600.0  # seconds; ws stops the TTS after TTS_IDLE_S (local tool `tts_ondemand.sh`, not in the public repo), so an older success predicts `cold`
LOCAL_IDLE = 600.0  # seconds without local gsv.cpp speech before stopping its processes to release VRAM and RAM
HIDDEN_IDLE = 30.0  # the same while she is hidden: longer than the pause between two clauses of one reply
HANDOFF_GIB = 8.5  # a graphics card of at most this much memory holds Breeze or local motion generation, not both
# seconds unload() waits for the clause being synthesized before it unloads anyway: long enough for one clause, while a
# stream that hangs (breeze_cpp.STREAM_S) would hold motion generation for minutes
HANDOFF_WAIT = 5.0
_READY = ("ensure_ready", "speech_complete", "speech_cancelled", "probe_ready")
BASE_MANIFEST = Path(__file__).with_name("gsv_base_manifest.json")
BASE_POLL_S = 0.5  # seconds between reads of a running base model download


@dataclass(frozen=True)
class VoiceState:
    provider: str  # "local-gsv" | "local-breeze" | "breeze-api" | "gsv-api" | "openai-speech" | "remote-ws" | "none"
    state: str  # one of STATES
    reason: str | None  # "not_configured" | "not_configured:<provider>" | "breeze_model_absent" | "start_failed" | "unknown_provider:<provider>" | a speech failure code | "ensure:<first line>" | "base_absent" | "base_downloading" | "base_failed:<BaseModel reason>"
    since: float  # monotonic time of the last state change
    last_ok: float | None  # monotonic time of the last success
    retry_after: float | None  # monotonic end of the ensurer's negative cache, as the ensurer reported it
    fraction: float | None = None  # the base model's share on disk while it downloads
    bytes_total: int | None = None  # the absent base model's size: all files of its variant
    sources: tuple[str, ...] | None = None  # the host names the absent base model downloads from, sorted

    def wire(self, now):
        """Carries "fraction" only while the reason is base_downloading, "bytes_total" and "sources" only while it is
        base_absent."""
        left = None if self.retry_after is None or self.retry_after <= now else round(self.retry_after - now, 1)
        out = {"provider": self.provider, "state": self.state, "reason": self.reason, "retry_after_s": left}
        if self.reason == "base_downloading":
            out["fraction"] = self.fraction
        if self.reason == "base_absent":
            out["bytes_total"], out["sources"] = self.bytes_total, list(self.sources)
        return out


def step(s, event, now, reason=None, retry_after=None, fraction=None, bytes_total=None, sources=None):
    """The state after `event` at `now`; `reason` is the failure code or ensure line, `retry_after` the ensurer's,
    `fraction` the base model's share on disk (None keeps the last one), `bytes_total` and `sources` the absent base
    model's size and hosts."""
    if s.state == "off":
        return s
    if event == "ensure_started":
        return _to(s, "probing", now, reason=None, retry_after=None)
    if event in _READY:
        clears = {"retry_after": None} if event == "ensure_ready" else {}
        return _to(s, "ready", now, reason=None, last_ok=now, **clears)
    if event == "ensure_failed":
        return _to(s, "unreachable", now, reason=f"ensure:{reason}", retry_after=retry_after)
    if event == "speech_failed":
        return _to(s, "unreachable", now, reason=reason)
    if event == "reset":
        return _to(s, "unknown", now, reason=None, retry_after=None)
    if event == "probe_started":
        return _to(s, "probing", now, reason=None)
    if event == "probe_cold":
        return _to(s, "cold", now, reason=f"probe:{reason}")
    if event == "probe_unreachable":
        return _to(s, "unreachable", now, reason=f"probe:{reason}")
    if event == "base_absent":
        return _to(s, "cold", now, reason="base_absent", fraction=None, bytes_total=bytes_total, sources=sources)
    if event == "base_downloading":
        return _to(s, "cold", now, reason="base_downloading", fraction=s.fraction if fraction is None else fraction)
    if event == "base_failed":
        return _to(s, "unreachable", now, reason=f"base_failed:{reason}", fraction=None)
    if event == "base_ready":
        return _to(s, "unknown", now, reason=None, fraction=None)
    return s


def observe(s, now, idle=IDLE):
    """The state at `now` after the clock rules: a success older than `idle` (None: never) turns ready into cold;
    a past retry_after clears."""
    if idle is not None and s.state == "ready" and s.last_ok is not None and now - s.last_ok > idle:
        s = replace(s, state="cold", since=s.last_ok + idle)
    if s.retry_after is not None and now > s.retry_after:
        s = replace(s, retry_after=None)
    return s


def _to(s, state, now, **changes):
    return replace(s, state=state, since=s.since if state == s.state else now, **changes)


def _shown(s):
    return s.provider, s.state, s.reason, s.retry_after, s.fraction, s.bytes_total, s.sources


class VoiceProvider:
    """One voice source: its state, its SpeechRelay (None means text only) and its ServiceEnsurer (None when none)."""
    name = ""
    idle = IDLE
    ensurer = None
    base = None  # the BaseModel its engine runs from; None when it needs none
    on_change = None  # callable(VoiceState), called once per change of what wire() shows

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self._lock = threading.Lock()
        self._state = self._initial(clock())

    def _initial(self, now):
        return VoiceState(self.name, "unknown", None, now, None, None)

    def state(self):
        return self._apply(lambda s, now: s)

    def relay(self):
        return None

    def voiced(self):
        """Whether a line may be voiced now."""
        return True

    def on_speech(self, kind, attrs):
        """SpeechRelay events as server.on_speech_event receives them."""
        if kind == "speech.failed":
            self._apply(lambda s, now: step(s, "speech_failed", now, reason=attrs.get("reason")))
        elif kind == "speech.finished":
            event = "speech_cancelled" if attrs.get("cancelled") else "speech_complete"
            self._apply(lambda s, now: step(s, event, now))

    def reset(self, why):
        self._apply(lambda s, now: step(s, "reset", now))

    def set_muted(self, muted):
        """Updates the provider's muted state; remote and no-voice providers keep nothing to stop."""

    def set_hidden(self, hidden):
        """Updates whether she is hidden; remote and no-voice providers keep nothing to stop."""

    def unload(self):
        """Frees the engine's model memory until load(); whether it did: nothing to free by default."""
        return False

    def load(self):
        """Ends unload()."""

    def warm(self):
        """Readies the engine for the bound voice's first line; nothing by default."""

    def wake(self):
        """Readies a stopped engine for a voiced turn whose reply the model is still writing; nothing by default."""

    def close(self):
        """Stops what the provider runs, at agentd's shutdown; nothing by default."""

    def _apply(self, change):
        with self._lock:
            now = self.clock()
            before = self._state
            self._state = after = observe(change(observe(before, now, self.idle), now), now, self.idle)
        if self.on_change is not None and _shown(after) != _shown(before):
            self.on_change(after)
        return after


class NoVoice(VoiceProvider):
    """No TTS: always off and text only; `reason` is "not_configured", "not_configured:<provider>" (gsv_cpp, gsv_api,
    openai_speech, breeze_cpp, breeze_api), "breeze_model_absent", "start_failed", "plugin_off",
    "unknown_provider:<provider>" or an unsupported() reason."""
    name = "none"

    def __init__(self, reason=NOT_CONFIGURED, clock=time.monotonic):
        self.reason = reason
        super().__init__(clock)

    def _initial(self, now):
        return VoiceState(self.name, "off", self.reason, now, None, None)


class BaseOnlyVoice(NoVoice):
    """gsv_cpp without a character: nothing to voice yet, but its base model, the same for every character, can already
    be downloaded or imported; GET /voice/base reads how far it is."""

    def __init__(self, base):
        super().__init__()
        self.base = base

    def retry_base(self):
        self.base.start()

    def import_base(self, folder):
        self.base.start(source=folder)


class EngineVoice(VoiceProvider):
    """A TTS engine behind a SpeechRelay, plus the ServiceEnsurer that starts it on demand when one is given; named
    after its engine's wire_provider."""
    base_poll = BASE_POLL_S

    def __init__(self, speech, ensurer=None, clock=time.monotonic, base=None, processes=None, *,
                 muted=False, hidden=False, local_idle=LOCAL_IDLE):
        """processes: the GsvCppProcesses or BreezeCppProcesses a local engine runs on; None for a remote one. base:
        the BaseModel a gsv.cpp engine runs from, None for another. Only a remote service stops when idle, so a local
        engine's state does not turn cold by wall-clock age alone; local processes stop on mute, once she is hidden,
        and after local_idle seconds without speech, HIDDEN_IDLE while she is hidden."""
        self.name = speech.engine.wire_provider
        if processes is not None:
            self.idle = None
        super().__init__(clock)
        self.speech, self.ensurer, self.base, self.processes = speech, ensurer, base, processes
        self._base_lock = threading.Lock()
        self._base_watch = None
        self._warm_lock = threading.Lock()
        self._streams_end = threading.Condition(self._warm_lock)  # notified as the last stream ends and at close()
        self._proc_op_lock = threading.Lock()
        self._closed = False
        self._muted = bool(muted)
        self._hidden = bool(hidden)
        self._local_idle = local_idle
        self._idle_timer = None
        self._stream_active = False
        self._mute_gen = 0
        self._unloaded = False  # unload() holds the engine off until load()
        self._resume = False  # load() starts the engine: it ran at unload(), or a warm-up was asked meanwhile
        self._woken = False  # wake() started it while she is hidden, and no clause has ended since
        if processes is not None:
            speech.engine.on_activity = self._on_engine_activity
        if ensurer is not None:
            ensurer.on_change = self._on_ensure
        if base is not None and self._base_name() in ("downloading", "verifying"):
            self._follow_base()  # a provider this one replaced started the download

    def relay(self):
        return self.speech

    def on_speech(self, kind, attrs):
        super().on_speech(kind, attrs)
        if self.processes is not None and kind in ("speech.finished", "speech.failed"):
            with self._warm_lock:
                self._woken = False
                self._schedule_idle_locked()

    def _cancel_idle_locked(self):
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None

    def _schedule_idle_locked(self):
        self._cancel_idle_locked()
        if (self.processes is None or self._closed or self._muted or self._stream_active or self._unloaded
                or self._local_idle is None or self._local_idle <= 0):
            return
        # Woken while hidden, she still writes the reply: HIDDEN_IDLE runs from the end of a clause only.
        hidden = self._hidden and not self._woken
        timer = threading.Timer(min(self._local_idle, HIDDEN_IDLE) if hidden else self._local_idle, self._idle_stop)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    def _on_engine_activity(self, active):
        with self._warm_lock:
            self._stream_active = bool(active)
            if self._stream_active:
                self._cancel_idle_locked()
            else:
                self._woken = False
                self._streams_end.notify_all()
                self._schedule_idle_locked()

    def _idle_stop(self):
        with self._proc_op_lock:
            with self._warm_lock:
                if self._closed or self._stream_active or self._muted:
                    return
                self._idle_timer = None
                if self._unloaded:
                    self._resume = False  # load() leaves it stopped, as this stop would have
                    return
            if self.processes.status().state == STOPPED:
                return
            self.processes.stop()
            with self._warm_lock:
                if self._stream_active and not (self._closed or self._muted):
                    self.processes.start()  # a line came during the stop, which ignored the line's own start()
                if self._closed or self._stream_active:
                    return
                why = "hidden" if self._hidden else "idle"
            self._apply(lambda s, now: step(s, "probe_cold", now, reason=why))

    def set_hidden(self, hidden):
        """Hiding her stops a local engine's processes once no line streams; her first voiced line after starts them,
        showing her does not."""
        with self._warm_lock:
            self._hidden = bool(hidden)
            self._woken = False
            if self.processes is None or self._closed:
                return
            if not self._hidden or self._stream_active:
                self._schedule_idle_locked()  # the idle stop's wait follows her visibility
                return
            self._cancel_idle_locked()
            self._resume = False  # an unloaded engine stays stopped at load()
        threading.Thread(target=self._idle_stop, name="local-engine-hide", daemon=True).start()

    def set_muted(self, muted):
        want = bool(muted)
        with self._warm_lock:
            prev = self._muted
            self._muted = want
            if self.processes is None or self._closed or (want == prev and not want):
                return
            self._mute_gen += 1
            gen = self._mute_gen
            if want:
                self._cancel_idle_locked()
        threading.Thread(target=self._apply_mute, args=(gen, prev), name="gsv-cpp-mute", daemon=True).start()

    def _apply_mute(self, gen, was_muted):
        with self._proc_op_lock:
            with self._warm_lock:
                if self._closed or gen != self._mute_gen:
                    return
                want = self._muted
            if want:
                self.processes.stop()
                with self._warm_lock:
                    if self._closed or gen != self._mute_gen:
                        return
                self._apply(lambda s, now: step(s, "probe_cold", now, reason="muted"))
            elif was_muted:
                self.warm()

    def warm(self):
        """Starts a local engine's processes ahead of its first line once its base model, if any, is ready, unmuted,
        shown and a voice is bound, and a thread that readies the engine for her voice once they are ready; never after
        close(), whose processes.close() ends that thread too. While unloaded, load() starts them instead."""
        self._warm(hidden_too=False)

    def _warm(self, hidden_too):
        with self._warm_lock:
            if (self.processes is None or self._closed or self._muted or self._hidden and not hidden_too
                    or self.base is not None and self.base.state().name != "ready"
                    or getattr(self.speech, "character", None) is None):
                return
            self._woken = self._hidden
            if self._unloaded:
                self._resume = True
                return
            self._cancel_idle_locked()
            self.processes.start()
            self._schedule_idle_locked()
            threading.Thread(target=self.speech.engine.warm,
                             args=(self.speech.character, self.speech.language, self.speech.package),
                             name="gsv-cpp-warm", daemon=True).start()

    def wake(self):
        """warm() when the local engine's processes are stopped (never started, or stopped when idle or hidden), also
        while she is hidden: a voiced turn is under way; a running engine is left as it is, so a turn speaks no second
        warm-up line."""
        if self.processes is not None and self.processes.status().state == STOPPED:
            self._warm(hidden_too=True)

    def unload(self):
        """Frees the local engine's model memory until load(), muted too, once the clause being synthesized has ended,
        or after HANDOFF_WAIT; a line meanwhile waits for load(). False, doing nothing, once closed."""
        with self._proc_op_lock:
            with self._warm_lock:
                if self.processes is None or self._closed:
                    return False
                self._streams_end.wait_for(lambda: self._closed or not self._stream_active, HANDOFF_WAIT)
                if self._closed:
                    return False
                self._cancel_idle_locked()
                self._unloaded = True
                self._resume = self.processes.status().state in (STARTING, READY)
                # Under the lock, so a clause that begins now finds the server unloaded and waits for load().
                self.processes.unload()
            return True

    def load(self):
        """Ends unload(): the engine runs again, with its idle stop, when a line waits for it or, unless muted or
        stopped meanwhile, it ran before or a warm-up was asked; nothing once closed."""
        with self._proc_op_lock:
            with self._warm_lock:
                if self._closed:
                    return
                self._unloaded = False
                self.processes.load()
                if not self._muted and (self._stream_active or self._resume):
                    self.processes.start()
                    self._schedule_idle_locked()
                self._resume = False

    def close(self):
        """Ends the provider for good: a line its relay speaks or has queued is cut, and its processes never start
        again."""
        self._base_watch = None  # its watcher ends at its next read
        if self.processes is not None:
            with self._warm_lock:
                self._closed = True
                self._cancel_idle_locked()
                self._streams_end.notify_all()
            self.speech.cancel("voice_closed", immediate=True)
            with self._proc_op_lock:
                self.processes.close()

    def reset(self, why):
        if self.ensurer is not None:
            self.ensurer.clear_negative()
        super().reset(why)
        if self.base is not None:
            self._base_name()

    def probe(self):
        """The engine's health in a background thread, which it returns: ready when healthy, probing while a local
        engine's processes start, settled as they end starting; otherwise cold when the ensurer, or a local engine that has neither failed nor hung, can start the
        TTS, unreachable else. Leaves the ensurer's
        negative cache and a base_* reason alone."""
        self._apply(lambda s, now: _probed(s, "probe_started", now))
        thread = threading.Thread(target=self._probe, daemon=True)
        thread.start()
        return thread

    def _probe(self, settling=False):
        ok, why = self.speech.engine.health()
        # start() restarts neither a failed engine nor a hung one, which runs but does not answer.
        startable = self.ensurer is not None or self.processes is not None and why not in (f"engine_{FAILED}",
                                                                                            "engine_unresponsive")
        starting = self.processes is not None and why == f"engine_{STARTING}"
        event = ("probe_ready" if ok else "probe_started" if starting else "probe_cold" if startable
                 else "probe_unreachable")
        # A settling probe yields to whatever moved the state on meanwhile (a line, mute, idle stop, reset).
        self._apply(lambda s, now: s if settling and s.state != "probing" else _probed(s, event, now, reason=why))
        if starting:
            threading.Thread(target=self._settle, name="gsv-cpp-probe-settle", daemon=True).start()

    def _settle(self):
        """Probes again once the starting processes are ready, failed or stopped; nothing after close()."""
        self.processes.wait_for(lambda status: status.state in (READY, FAILED, STOPPED), None)
        with self._warm_lock:
            if self._closed:
                return
        self._probe(settling=True)

    def _on_ensure(self, event, why, retry_after):
        self._apply(lambda s, now: step(s, event, now, reason=why, retry_after=retry_after))

    def voiced(self):
        """Until the base model is ready a line is text only; only retry_base or import_base starts its download."""
        if self.base is None:
            return True
        return self._base_name() == "ready"

    def retry_base(self):
        """Starts the base model's download, the user's ask, when it is absent or failed."""
        if self.base.state().name in ("absent", "failed"):
            self._fetch_base()

    def import_base(self, folder):
        """Starts copying the base model's files from folder, the user's ask, when it is absent or failed."""
        if self.base.state().name in ("absent", "failed"):
            self._fetch_base(folder)

    def _base_name(self):
        """The base model's state name; while it is absent the voice state asks for its download, once it failed it
        says why."""
        base = self.base.state()
        if base.name == "absent":
            files = self.base.manifest.files
            total, sources = sum(f.bytes for f in files), tuple(sorted({urlsplit(f.url).hostname for f in files}))
            self._apply(lambda s, now: step(s, "base_absent", now, bytes_total=total, sources=sources))
        elif base.name == "failed":
            self._apply(lambda s, now: step(s, "base_failed", now, reason=base.reason))
        return base.name

    def _fetch_base(self, folder=None):
        with self._base_lock:
            running = self.base.state().name in ("downloading", "verifying")
            if running and self._base_watch is not None and self._base_watch.is_alive():
                return
            if folder is None:
                self.base.start()
            else:
                self.base.start(source=folder)
            self._follow_base()

    def _follow_base(self):
        self._base_watch = threading.Thread(target=self._watch_base, name="voice-base-watch", daemon=True)
        self._base_watch.start()

    def _watch_base(self):
        """Folds the running download into the state until it ends, a retry's watcher replaces this one or close()."""
        me = threading.current_thread()
        while self._base_watch is me:
            base = self.base.state()
            if base.name == "downloading":
                fraction = round(base.fraction, 2)
                self._fold(me, "base_downloading", fraction=fraction)
            elif base.name == "verifying":
                self._fold(me, "base_downloading")
            elif base.name == "failed":
                self._fold(me, "base_failed", reason=base.reason)
            elif base.name == "ready":
                self._fold(me, "base_ready")
                self.warm()
            elif base.name == "absent":  # a cancelled download
                self._base_name()
            if base.name not in ("downloading", "verifying"):
                return
            time.sleep(self.base_poll)

    def _fold(self, watch, event, **fields):
        # Checked under the state lock, so a replaced watcher's late failure cannot land after the retry's progress.
        self._apply(lambda s, now: step(s, event, now, **fields) if self._base_watch is watch else s)


def _probed(s, event, now, reason=None):
    """step, except that a base_* reason stays: the base watcher owns the state while it downloads or failed."""
    return s if s.reason is not None and s.reason.startswith("base_") else step(s, event, now, reason=reason)


def base_wire(base, in_use=False):
    """GET /voice/base body: the base model's state, its share and bytes on disk while downloading or once ready, why
    it failed, its manifest's version and variant, whether the running engine runs from it (in_use) and the old
    versions an earlier manifest left beside it."""
    state = base.state()
    total = sum(f.bytes for f in base.manifest.files)
    fraction = 1.0 if state.name == "ready" else state.fraction
    return {"state": state.name, "fraction": fraction, "bytes_done": None if fraction is None else round(fraction * total),
            "bytes_total": total, "reason": state.reason, "version": base.manifest.version,
            "variant": base.manifest.variant, "in_use": in_use, "old": base.old()}


@dataclass(frozen=True)
class EngineInfo:
    """What the code around a provider's engine asks of it."""
    local: bool  # runs as a process on this machine
    model: str | None  # the model store it runs from: "gsv_base", "breeze_models" or None
    references: bool  # the user manages a character's reference clips for it
    languages: tuple[str, ...] | None  # the voice languages it speaks; None: any
    prepare_local: bool  # may synthesize push-to-talk's acknowledgement ahead of the reply
    clauses: str  # where a reply is cut into clauses: a voice.clauses ClauseSplitter policy
    shaper: str  # how a Chinese clause is rewritten for it: a voice.spoken SHAPERS name


# A voice binding's provider -> its Engine; GsvCppEngine runs from the base model, BreezeCppEngine from the current
# Breeze model, BreezeApiEngine on a Breeze server the user runs.
ENGINES = {"gsv_cpp": GsvCppEngine, "breeze_cpp": BreezeCppEngine, "breeze_api": BreezeApiEngine,
           "gsv_api": GsvApiEngine, "openai_speech": OpenAiSpeechEngine, "gsv_remote": GsvRemoteEngine}
# Every provider -> its EngineInfo; one ENGINES lacks has no engine built in yet.
ENGINE_INFO = {
    "gsv_cpp": EngineInfo(local=True, model="gsv_base", references=False, languages=("ja", "zh"), prepare_local=True,
                          clauses="gsv", shaper="spoken_zh"),
    "breeze_cpp": EngineInfo(local=True, model="breeze_models", references=True, languages=("zh", "en"),
                             prepare_local=True, clauses="breeze", shaper="breeze"),
    "breeze_api": EngineInfo(local=False, model=None, references=True, languages=("zh", "en"), prepare_local=False,
                             clauses="breeze", shaper="breeze"),
    "gsv_api": EngineInfo(local=False, model=None, references=False, languages=None, prepare_local=False,
                          clauses="gsv", shaper="spoken_zh"),
    "openai_speech": EngineInfo(local=False, model=None, references=False, languages=None, prepare_local=False,
                                clauses="gsv", shaper="spoken_zh"),
    "gsv_remote": EngineInfo(local=False, model=None, references=False, languages=None, prepare_local=False,
                             clauses="gsv", shaper="spoken_zh"),
}
# (root, manifest) -> the one BaseModel there: a provider rebuilt on a character switch sees the running download.
_BASES = {}
_BASES_LOCK = threading.Lock()
# A remote provider -> the service id its agentd arguments (--<service>-url, ...) and its token are named by.
SERVICES = {"gsv_api": "tts_api", "openai_speech": "tts_openai", "breeze_api": "tts_breeze", "gsv_remote": "tts"}


def unsupported(bindings, character):
    """Why the provider cannot speak character: "unsupported:no_voice" when she has no voice, "unsupported:no_model"
    under gsv_cpp when her package's voice component carries no model of a variant gsv.cpp knows,
    "unsupported:language_unsupported" when the engine does not speak her voice's language,
    "unsupported:no_reference" under breeze_cpp and breeze_api when she has no clip in her voice's language,
    "unsupported:no_api_voice" under gsv_api and "unsupported:no_openai_voice" under openai_speech when her voice on
    that interface is incomplete or unset; None when it can."""
    voice = bindings.voice(character)
    if voice is None:
        return UNSUPPORTED_NO_VOICE
    provider = bindings.voice_provider
    info = ENGINE_INFO[provider]
    if info.model == "gsv_base" and not bindings.repository.package(character).voice_model_usable:
        return UNSUPPORTED_NO_MODEL
    if info.languages is not None and voice[1] not in info.languages:
        return UNSUPPORTED_LANGUAGE_UNSUPPORTED
    # has_any reads no tuning: the clips are there or not, whichever she chose.
    if info.references and not References(bindings.repository, None).has_any(character, bindings.package(character),
                                                                             voice[1]):
        return UNSUPPORTED_NO_REFERENCE
    if provider == "gsv_api" and not gsv_api.usable(bindings.interface(character, "gsv_api")):
        return UNSUPPORTED_NO_API_VOICE
    if provider == "openai_speech" and not openai_speech.usable(bindings.interface(character, "openai_speech")):
        return UNSUPPORTED_NO_OPENAI_VOICE
    return None


def _base(root, manifest, hf_source):
    with _BASES_LOCK:
        if (root, manifest) not in _BASES:
            _BASES[root, manifest] = BaseModel(root, manifest, hf_source=hf_source)
        return _BASES[root, manifest]


def _gsv_configured(args):
    return bool(args.gsv_server and args.gsv_sidecar_python and args.gsv_sidecar_script)


def gsv_base(args):
    """The one BaseModel of args' variant under the local support dir; building it reads its marker only."""
    manifest = load_manifest(json.loads(BASE_MANIFEST.read_bytes()), args.gsv_variant)
    return _base(root_for(paths.local_support_dir(args.state_dir), manifest), manifest,
                 lambda: saved_value(args.privacy_config, "voice_model_source"))


def without_character(args):
    """The provider while the library has no character."""
    if ENGINE_INFO[args.voice_provider].model == "gsv_base" and _gsv_configured(args):
        return BaseOnlyVoice(gsv_base(args))
    if args.voice_provider not in ENGINES:
        return NoVoice(f"not_configured:{args.voice_provider}")
    return NoVoice()


def _breeze_model(models):
    """The file of the current model of models, a BreezeModels; None without one."""
    current = None if models is None else models.state()["current"]
    return None if current is None else models.root / current / MODEL_FILE


def make_provider(args, bindings, character, epoch, token, *, models=None, tuning=None, muted=False, hidden=False,
                  local_idle=LOCAL_IDLE, handoff=None):
    """The provider agentd's arguments and the global --voice-provider ask for: a provider ENGINE_INFO lacks means
    NoVoice("unknown_provider:<provider>"), one ENGINES lacks NoVoice("not_configured:<provider>"); gsv_cpp without
    --gsv-server, --gsv-sidecar-python and --gsv-sidecar-script NoVoice("not_configured:gsv_cpp"), breeze_cpp without
    --breeze-server NoVoice("not_configured:breeze_cpp") and without a current model in models (BreezeModels)
    NoVoice("breeze_model_absent"), gsv_remote without --tts-url NoVoice("not_configured"),
    gsv_api without --tts_api-url, openai_speech without --tts_openai-url and breeze_api without --tts_breeze-url
    NoVoice("not_configured:<provider>"); a character it cannot speak NoVoice(unsupported(...)). token: the remote
    service's; tuning: the VoiceTuning Breeze speaks each character with; handoff: the VramHandoff a Breeze provider is
    adopted by. A local engine's processes
    start here when its base model, if any, is ready, not muted, she is shown and no hold of handoff takes the card,
    else when unmuted, download or hold ends, or with the first voiced line."""
    provider = bindings.voice_provider
    if provider not in ENGINE_INFO:
        return NoVoice(f"unknown_provider:{provider}")
    if provider not in ENGINES:
        return NoVoice(f"not_configured:{provider}")
    local = ENGINE_INFO[provider].local
    service = SERVICES.get(provider)
    breeze = provider == "breeze_cpp"
    if breeze and not args.breeze_server:
        return NoVoice(NOT_CONFIGURED_BREEZE_CPP)
    model = _breeze_model(models) if breeze else None
    if breeze and model is None:
        return NoVoice(BREEZE_MODEL_ABSENT)
    if local and not breeze and not _gsv_configured(args):
        return NoVoice(NOT_CONFIGURED_GSV_CPP)
    if not local and not getattr(args, f"{service}_url"):
        return NoVoice({"gsv_remote": NOT_CONFIGURED, "gsv_api": NOT_CONFIGURED_GSV_API,
                        "openai_speech": NOT_CONFIGURED_OPENAI_SPEECH,
                        "breeze_api": NOT_CONFIGURED_BREEZE_API}[provider])
    reason = unsupported(bindings, character)
    if reason is not None:
        return NoVoice(reason)
    voice, language = bindings.voice(character)
    ensurer = None
    if not local and getattr(args, f"{service}_ensure_host") and getattr(args, f"{service}_ensure_script"):
        ensurer = ServiceEnsurer(service, getattr(args, f"{service}_ensure_host"),
                                 getattr(args, f"{service}_ensure_script"))
    base = gsv_base(args) if local and not breeze else None
    engine, processes = ENGINES[provider], None
    if breeze:
        # One server for every character: a switch keeps this provider, and with it the server.
        processes = BreezeCppProcesses(args.breeze_server, model, args.state_dir)
        reference = References(bindings.repository, tuning).resolver()
        engine = lambda relay: BreezeCppEngine(processes, tuning, reference)  # noqa: E731
    elif local:
        repository = bindings.repository
        frontend = base.root / "frontend"
        # The text sidecar's data, where gsv_base_manifest.json puts it under the base model.
        env = {"GSV_G2PW_MODEL": frontend / "g2pw", "GSV_BERT_DIR": frontend / "bert_tokenizer",
               "NLTK_DATA": base.root / "nltk_data", "GSV_FAST_LANGDETECT": frontend / "fast_langdetect",
               "OPEN_JTALK_DICT_DIR": frontend / "open_jtalk_dic_utf_8-1.11"}
        processes = GsvCppProcesses(args.gsv_server, args.gsv_sidecar_python, args.gsv_sidecar_script,
                                    models_dir=base.root, library_dir=repository.catalog.parent if repository.catalog else base.root,
                                    state_dir=args.state_dir, env={k: plain_path(v) for k, v in env.items()})
        engine = lambda relay: GsvCppEngine(base, processes, repository, args.gsv_variant)  # noqa: E731
    elif provider == "gsv_api":
        engine = lambda relay: GsvApiEngine(relay, lambda cid: bindings.interface(cid, "gsv_api"))  # noqa: E731
    elif provider == "openai_speech":
        engine = lambda relay: OpenAiSpeechEngine(relay, lambda cid: bindings.interface(cid, "openai_speech"))  # noqa: E731
    elif provider == "breeze_api":
        reference = References(bindings.repository, tuning).resolver()
        engine = lambda relay: BreezeApiEngine(relay, tuning, reference)  # noqa: E731
    speech = SpeechRelay(None if local else getattr(args, f"{service}_url"), epoch, character=voice, language=language,
                         token=token, ensurer=ensurer, engine=engine, package=bindings.package(character))
    made = EngineVoice(speech, ensurer, base=base, processes=processes, muted=muted, hidden=hidden,
                       local_idle=local_idle)
    if breeze and handoff is not None:
        handoff.adopt(made)
    if local and not muted:
        made.warm()
    return made


class VramHandoff:
    """Local motion generation takes the graphics card from Breeze when the card breeze-server runs on (its first GPU,
    else its first iGPU) has at most HANDOFF_GIB: each hold() unloads the Breeze model of the current provider, and of
    any built meanwhile, until no hold is left. voice(): the current VoiceProvider; devices(): breeze-server's
    list_devices, read once it listed a device; voice_on(): whether the voice plug-in is on, read at each first hold,
    which while it is off lists and unloads nothing."""

    def __init__(self, voice, devices, voice_on):
        self._voice, self._devices, self._voice_on = voice, devices, voice_on
        self._lock = threading.Lock()
        self._small = None  # whether the card is that small, once read
        self._holds = 0
        self._taken = False  # the holds took the card: a provider built meanwhile is unloaded too
        self._held = []  # the providers whose model is unloaded
        self._latest = None  # the last provider adopt() saw, which may not be voice() yet

    def hold(self, limit):
        """Unloads the model unless another hold did; returns the release, which loads it again once no hold is left,
        called by itself after limit seconds at the latest."""
        with self._lock:
            self._holds += 1
            if self._holds == 1 and self._voice_on() and self._card_small():
                self._taken = True
                voices = [self._voice()]
                if self._latest is not None and self._latest is not voices[0]:
                    voices.append(self._latest)  # built, but not yet made voice()
                self._held = [voice for voice in voices if voice.unload()]
        once = threading.Lock()

        def release():
            if not once.acquire(blocking=False):
                return
            timer.cancel()
            with self._lock:
                self._holds -= 1
                if self._holds:
                    return
                self._taken = False
                held, self._held = self._held, []
            for voice in held:
                voice.load()
        timer = threading.Timer(limit, release)
        timer.daemon = True
        timer.start()
        return release

    def adopt(self, voice):
        """make_provider's new Breeze provider: unloaded at once while the holds take the card, until the last
        release."""
        with self._lock:
            self._latest = voice
            if self._taken and voice.unload():
                self._held.append(voice)

    def unloaded(self):
        with self._lock:
            return bool(self._held)

    def _card_small(self):
        """Whether the card is that small; a listing that failed counts as small, unloading being the safe side, and is
        read again at the next hold."""
        if self._small is None:
            try:
                devices = self._devices()
            except OSError:  # breeze-server cannot be started
                devices = []
            if not devices:
                return True
            card = run_device(devices)
            self._small = card is not None and card.total_gib <= HANDOFF_GIB
        return self._small
