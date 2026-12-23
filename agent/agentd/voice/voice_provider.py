"""Where agentd's voice (TTS) comes from: the engine --voice-provider names behind a SpeechRelay, and its state."""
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
from voice.providers.base import ENGINE_INFO
from voice.providers.breeze_cpp import BreezeApiEngine, BreezeCppEngine
from voice.providers.breeze_cpp_proc import BreezeCppProcesses, run_device
from voice.providers.gsv_api import GsvApiEngine
from voice.providers.gsv_cpp import GsvCppEngine
from voice.providers.gsv_cpp_proc import GsvCppProcesses
from voice.providers.local_proc import FAILED, READY, STARTING, STOPPED
from voice.providers.openai_speech import OpenAiSpeechEngine
from voice.reasons_generated import (BREEZE_MODEL_ABSENT, NOT_CONFIGURED, UNSUPPORTED_LANGUAGE_UNSUPPORTED,
                                     UNSUPPORTED_NO_API_VOICE, UNSUPPORTED_NO_MODEL, UNSUPPORTED_NO_OPENAI_VOICE,
                                     UNSUPPORTED_NO_REFERENCE, UNSUPPORTED_NO_VOICE)
from voice.references import References
from voice.speech import SpeechRelay
from infra.service_ensure import ServiceEnsurer

IDLE = 3600.0  # seconds; ws stops the TTS after TTS_IDLE_S, so an older success predicts `cold`
LOCAL_IDLE = 600.0  # seconds without speech before a local engine's processes stop, to release VRAM and RAM
HIDDEN_IDLE = 30.0  # the same while she is hidden: longer than the pause between two clauses of one reply
HANDOFF_GIB = 8.5  # a graphics card of at most this much memory holds Breeze or local motion generation, not both
HANDOFF_WAIT = 5.0  # seconds unload() waits for the clause being synthesized, which a hung stream would not end
BASE_MANIFEST = Path(__file__).with_name("gsv_base_manifest.json")


@dataclass(frozen=True)
class VoiceState:
    provider: str  # "local-gsv" | "local-breeze" | "breeze-api" | "gsv-api" | "openai-speech" | "remote-ws" | "none"
    state: str  # "unknown" | "probing" | "ready" | "cold" | "unreachable" | "off"
    # NoVoice's reason | a speech failure code | "probe:<code>" | "ensure:<first line>" | "base_absent" |
    # "base_downloading" | "base_failed:<BaseModel reason>"
    reason: str | None
    since: float  # monotonic time of the last state change
    last_ok: float | None = None  # monotonic time of the last success
    retry_after: float | None = None  # monotonic end of the ensurer's negative cache
    fraction: float | None = None  # the base model's share on disk while it downloads
    bytes_total: int | None = None  # the absent base model's size: all files of its variant
    sources: tuple[str, ...] | None = None  # the host names the absent base model downloads from, sorted

    def wire(self, now):
        left = None if self.retry_after is None or self.retry_after <= now else round(self.retry_after - now, 1)
        out = {"provider": self.provider, "state": self.state, "reason": self.reason, "retry_after_s": left}
        if self.reason == "base_downloading":
            out["fraction"] = self.fraction
        if self.reason == "base_absent":
            out["bytes_total"], out["sources"] = self.bytes_total, list(self.sources)
        return out


def _to(s, state, now, reason=None, **changes):
    if state == "ready":
        changes["last_ok"] = now
    return replace(s, state=state, since=s.since if state == s.state else now, reason=reason, **changes)


def _shown(s):
    return s.state, s.reason, s.retry_after, s.fraction, s.bytes_total, s.sources


class NoVoice:
    """No TTS: always off and text only, for reason: "not_configured", "not_configured:<provider>",
    "breeze_model_absent", "start_failed", "plugin_off" or an unsupported() one. base: the BaseModel of a gsv_cpp
    without a character, which can already be downloaded."""
    ensurer = on_change = None

    def __init__(self, reason=NOT_CONFIGURED, base=None):
        self.reason, self.base, self.clock = reason, base, time.monotonic
        self._state = VoiceState("none", "off", reason, self.clock())

    def state(self):
        return self._state

    def voiced(self):
        return True

    def _nothing(self, *_):
        """Nothing runs, so nothing is started, stopped or forgotten."""

    relay = on_speech = reset = set_muted = set_hidden = unload = load = warm = wake = close = _nothing


class EngineVoice:
    """A TTS engine behind a SpeechRelay, plus the ServiceEnsurer that starts it on demand when one is given."""
    on_change = None  # callable(VoiceState), called once per change of what wire() shows

    def __init__(self, speech, ensurer=None, clock=time.monotonic, base=None, processes=None, *,
                 muted=False, hidden=False):
        """processes: the Supervisor a local engine runs on; None for a remote one. base: the BaseModel a gsv.cpp engine
        runs from, None for another. Local processes stop on mute, once she is hidden, and after LOCAL_IDLE seconds
        without speech, HIDDEN_IDLE while she is hidden."""
        self.clock = clock
        self._lock = threading.Lock()
        self._state = VoiceState(speech.engine.wire_provider, "unknown", None, clock())
        self.speech, self.ensurer, self.base, self.processes = speech, ensurer, base, processes
        self._warm_lock = threading.Lock()
        self._streams_end = threading.Condition(self._warm_lock)  # notified as the last stream ends and at close()
        self._proc_op_lock = threading.Lock()
        self._closed = False
        self._muted, self._hidden = muted, hidden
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
        if base is not None:
            base.on_change = self._on_base
            self._follow_base()  # a provider this one replaced may have started the download

    def relay(self):
        return self.speech

    def state(self):
        return self._apply(lambda s, now: s)

    def _apply(self, change):
        def observed(s):
            """s after the clock rules: a remote service that had no success for IDLE has stopped; a past retry_after
            clears."""
            if self.processes is None and s.state == "ready" and now - s.last_ok > IDLE:
                s = replace(s, state="cold", since=s.last_ok + IDLE)
            return replace(s, retry_after=None) if s.retry_after is not None and now > s.retry_after else s
        with self._lock:
            now = self.clock()
            before = self._state
            self._state = after = observed(change(observed(before), now))
        if self.on_change is not None and _shown(after) != _shown(before):
            self.on_change(after)
        return after

    def _move(self, state, reason=None, **changes):
        self._apply(lambda s, now: _to(s, state, now, reason, **changes))

    def on_speech(self, kind, attrs):
        """SpeechRelay events as server.on_speech_event receives them."""
        if kind == "speech.failed" or attrs.get("failed"):
            self._move("unreachable", attrs.get("reason"))
        elif kind == "speech.finished":
            self._move("ready")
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
        if self.processes is None or self._closed or self._muted or self._stream_active or self._unloaded:
            return
        # Woken while hidden, she still writes the reply: HIDDEN_IDLE runs from the end of a clause only.
        self._idle_timer = threading.Timer(HIDDEN_IDLE if self._hidden and not self._woken else LOCAL_IDLE,
                                           self._idle_stop)
        self._idle_timer.daemon = True
        self._idle_timer.start()

    def _on_engine_activity(self, active):
        with self._warm_lock:
            self._stream_active = active
            if active:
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
            self._move("cold", f"probe:{why}")

    def set_hidden(self, hidden):
        """Hiding her stops a local engine's processes once no line streams; her first voiced line after starts them,
        showing her does not."""
        with self._warm_lock:
            self._hidden = hidden
            self._woken = False
            if self.processes is None or self._closed:
                return
            if not hidden or self._stream_active:
                self._schedule_idle_locked()  # the idle stop's wait follows her visibility
                return
            self._cancel_idle_locked()
            self._resume = False  # an unloaded engine stays stopped at load()
        threading.Thread(target=self._idle_stop, name="local-engine-hide", daemon=True).start()

    def set_muted(self, muted):
        with self._warm_lock:
            before, self._muted = self._muted, muted
            if self.processes is None or self._closed or not (muted or before):
                return
            self._mute_gen += 1
            gen = self._mute_gen
            if muted:
                self._cancel_idle_locked()
        threading.Thread(target=self._apply_mute, args=(gen, muted), name="gsv-cpp-mute", daemon=True).start()

    def _apply_mute(self, gen, muted):
        with self._proc_op_lock:
            if self._closed or gen != self._mute_gen:
                return
            if not muted:
                return self.warm()
            self.processes.stop()
            if not self._closed and gen == self._mute_gen:
                self._move("cold", "probe:muted")

    def warm(self, hidden_too=False):
        """Starts a local engine's processes ahead of its first line and readies the engine for her voice, unless muted,
        hidden or its base model is missing. While unloaded, load() starts them instead."""
        with self._warm_lock:
            if (self.processes is None or self._closed or self._muted or self._hidden and not hidden_too
                    or self.base is not None and self.base.state().name != "ready"
                    or self.speech.character is None):
                return
            self._woken = self._hidden
            if self._unloaded:
                self._resume = True
                return
            self.processes.start()
            self._schedule_idle_locked()
            threading.Thread(target=self.speech.engine.warm,
                             args=(self.speech.character, self.speech.language, self.speech.package),
                             name="gsv-cpp-warm", daemon=True).start()

    def wake(self):
        """warm() when the local engine's processes are stopped, also while she is hidden: a voiced turn is under way. A
        running engine is left as it is, so a turn speaks no second warm-up line."""
        if self.processes is not None and self.processes.status().state == STOPPED:
            self.warm(hidden_too=True)

    def unload(self):
        """Frees the local engine's model memory until load(), muted too, once the clause being synthesized has ended,
        or after HANDOFF_WAIT; a line meanwhile waits for load(). False, doing nothing, once closed."""
        with self._proc_op_lock:
            with self._warm_lock:
                self._streams_end.wait_for(lambda: self._closed or not self._stream_active, HANDOFF_WAIT)
                if self._closed or self.processes is None:
                    return False
                self._cancel_idle_locked()
                self._unloaded = True
                self._resume = self.processes.status().state in (STARTING, READY)
                # Under the lock, so a clause that begins now finds the server unloaded and waits for load().
                self.processes.unload()
            return True

    def load(self):
        """Ends unload(): the engine runs again when a line waits for it or, unless muted or stopped meanwhile, it ran
        before or a warm-up was asked; nothing once closed."""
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
        if self.base is not None and self.base.on_change == self._on_base:
            self.base.on_change = None
        if self.processes is not None:
            with self._warm_lock:
                self._closed = True
                self._cancel_idle_locked()
                self._streams_end.notify_all()
            self.speech.cancel("voice_closed", immediate=True)
            with self._proc_op_lock:
                self.processes.close()

    def reset(self):
        """Forgets the voice's failures."""
        if self.ensurer is not None:
            self.ensurer.clear_negative()
        self._move("unknown", retry_after=None)
        if self.base is not None:
            self._follow_base()

    def probe(self):
        """Folds the engine's health into the state in a background thread: when not healthy, cold if something can
        start the TTS, unreachable else."""
        self._probed("probing")
        threading.Thread(target=self._probe, daemon=True).start()

    def _probe(self, settling=False):
        ok, why = self.speech.engine.health()
        starting = self.processes is not None and why == f"engine_{STARTING}"
        if ok or starting:
            self._probed("ready" if ok else "probing", settling=settling)
        else:
            # start() restarts neither a failed engine nor a hung one, which runs but does not answer.
            startable = self.ensurer is not None \
                or self.processes is not None and why not in (f"engine_{FAILED}", "engine_unresponsive")
            self._probed("cold" if startable else "unreachable", f"probe:{why}", settling)
        if starting:
            threading.Thread(target=self._settle, name="gsv-cpp-probe-settle", daemon=True).start()

    def _probed(self, state, reason=None, settling=False):
        # The base watcher owns the state while the base downloads or failed; a settling probe yields to whatever moved
        # the state on meanwhile (a line, mute, idle stop, reset).
        self._apply(lambda s, now: s if (s.reason or "").startswith("base_") or settling and s.state != "probing"
                    else _to(s, state, now, reason))

    def _settle(self):
        """Probes again once the starting processes are ready, failed or stopped; nothing after close()."""
        self.processes.wait_for(lambda status: status.state in (READY, FAILED, STOPPED), None)
        if not self._closed:
            self._probe(settling=True)

    def _on_ensure(self, event, why, retry_after):
        state, reason = {"ensure_started": ("probing", None), "ensure_ready": ("ready", None),
                         "ensure_failed": ("unreachable", f"ensure:{why}")}[event]
        self._move(state, reason, retry_after=retry_after)

    def voiced(self):
        """Whether a line may be voiced now: until the base model is ready it is text only."""
        return self.base is None or self._follow_base() == "ready"

    def _follow_base(self):
        """Folds the base model's state into the voice's; its name. It is read under the state's lock, so of changes
        reported from two threads at once the later one lands last."""
        base = None

        def fold(s, now):
            nonlocal base
            base = self.base.state()
            if base.name in ("downloading", "verifying"):
                return _to(s, "cold", now, "base_downloading",
                           fraction=s.fraction if base.fraction is None else round(base.fraction, 2))
            if base.name == "absent":
                files = self.base.manifest.files
                return _to(s, "cold", now, "base_absent", fraction=None, bytes_total=sum(f.bytes for f in files),
                           sources=tuple(sorted({urlsplit(f.url).hostname for f in files})))
            if base.name == "failed":
                return _to(s, "unreachable", now, f"base_failed:{base.reason}", fraction=None)
            return _to(s, "unknown", now, fraction=None) if (s.reason or "").startswith("base_") else s
        self._apply(fold)
        return base.name

    def _on_base(self):
        if self._follow_base() == "ready":
            self.warm()
            self.probe()


def base_wire(base, in_use):
    """GET /voice/base body. in_use: whether the running engine runs from base; old: the versions an earlier manifest
    left beside it."""
    state = base.state()
    total = sum(f.bytes for f in base.manifest.files)
    fraction = 1.0 if state.name == "ready" else state.fraction
    return {"state": state.name, "fraction": fraction, "bytes_done": None if fraction is None else round(fraction * total),
            "bytes_total": total, "reason": state.reason, "version": base.manifest.version,
            "variant": base.manifest.variant, "in_use": in_use, "old": base.old()}


# (root, manifest) -> the one BaseModel there: a provider rebuilt on a character switch sees the running download.
_BASES = {}
# A remote provider -> the service id its agentd arguments (--<service>-url, ...) and its token are named by.
SERVICES = {"gsv_api": "tts_api", "openai_speech": "tts_openai", "breeze_api": "tts_breeze", "gsv_remote": "tts"}


def unsupported(bindings, character):
    """Why the provider cannot speak character, an UNSUPPORTED_* reason; None when it can."""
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
    if info.breeze and not References(bindings.repository, None).has_any(character, bindings.package(character),
                                                                         voice[1]):
        return UNSUPPORTED_NO_REFERENCE
    if provider == "gsv_api" and not gsv_api.usable(bindings.interface(character, "gsv_api")):
        return UNSUPPORTED_NO_API_VOICE
    if provider == "openai_speech" and not openai_speech.usable(bindings.interface(character, "openai_speech")):
        return UNSUPPORTED_NO_OPENAI_VOICE
    return None


def gsv_base(args):
    """The one BaseModel of args' variant under the local support dir; building it reads its marker only."""
    manifest = load_manifest(json.loads(BASE_MANIFEST.read_bytes()), args.gsv_variant)
    root = root_for(paths.local_support_dir(args.state_dir), manifest)
    if (root, manifest) not in _BASES:  # main() builds it before any provider does
        _BASES[root, manifest] = BaseModel(root, manifest,
                                           hf_source=lambda: saved_value(args.privacy_config, "voice_model_source"))
    return _BASES[root, manifest]


def _configured(args, provider):
    """Whether args name the programs or the address provider needs."""
    if provider == "breeze_cpp":
        return args.breeze_server
    if provider == "gsv_cpp":
        return args.gsv_server and args.gsv_sidecar_python and args.gsv_sidecar_script
    return getattr(args, f"{SERVICES[provider]}_url")


def without_character(args):
    """The provider while the library has no character: an engine that is set up has no voice to speak with."""
    if args.voice_provider != "gsv_cpp":
        return NoVoice(UNSUPPORTED_NO_VOICE)
    return NoVoice(base=gsv_base(args)) if _configured(args, "gsv_cpp") else NoVoice(f"{NOT_CONFIGURED}:gsv_cpp")


def make_provider(args, bindings, character, epoch, token, *, models=None, tuning=None, muted=False, hidden=False,
                  handoff=None):
    """The provider that speaks character, a NoVoice when --voice-provider is not set up or cannot speak her. token: the
    remote service's; models: the BreezeModels; tuning: the VoiceTuning."""
    provider = bindings.voice_provider
    if not _configured(args, provider):
        return NoVoice(NOT_CONFIGURED if provider == "gsv_remote" else f"{NOT_CONFIGURED}:{provider}")
    if provider == "breeze_cpp" and (model := models.state()["current"]) is None:
        return NoVoice(BREEZE_MODEL_ABSENT)
    reason = unsupported(bindings, character)
    if reason is not None:
        return NoVoice(reason)
    voice, language = bindings.voice(character)
    repository = bindings.repository
    url = ensurer = base = processes = engine = None  # no engine: SpeechRelay's own, gsv_remote's
    if provider in SERVICES:
        service = SERVICES[provider]
        url, host, script = (getattr(args, f"{service}_{name}") for name in ("url", "ensure_host", "ensure_script"))
        if host and script:
            ensurer = ServiceEnsurer(service, host, script)
    if provider == "breeze_cpp":
        # One server for every character: a switch keeps this provider, and with it the server.
        processes = BreezeCppProcesses(args.breeze_server, models.root / model / MODEL_FILE, args.state_dir)
        engine = lambda relay: BreezeCppEngine(processes, tuning, References(repository, tuning).current)  # noqa: E731
    elif provider == "gsv_cpp":
        base = gsv_base(args)
        frontend = base.root / "frontend"
        # The text sidecar's data, where gsv_base_manifest.json puts it under the base model.
        env = {"GSV_G2PW_MODEL": frontend / "g2pw", "GSV_BERT_DIR": frontend / "bert_tokenizer",
               "NLTK_DATA": base.root / "nltk_data", "GSV_FAST_LANGDETECT": frontend / "fast_langdetect",
               "OPEN_JTALK_DICT_DIR": frontend / "open_jtalk_dic_utf_8-1.11"}
        processes = GsvCppProcesses(args.gsv_server, args.gsv_sidecar_python, args.gsv_sidecar_script,
                                    models_dir=base.root, library_dir=repository.catalog.parent,
                                    state_dir=args.state_dir, env={k: plain_path(v) for k, v in env.items()})
        engine = lambda relay: GsvCppEngine(base, processes, repository, args.gsv_variant)  # noqa: E731
    elif provider == "gsv_api":
        engine = lambda relay: GsvApiEngine(relay, lambda cid: bindings.interface(cid, "gsv_api"))  # noqa: E731
    elif provider == "openai_speech":
        engine = lambda relay: OpenAiSpeechEngine(relay, lambda cid: bindings.interface(cid, "openai_speech"))  # noqa: E731
    elif provider == "breeze_api":
        engine = lambda relay: BreezeApiEngine(relay, tuning, References(repository, tuning).current)  # noqa: E731
    speech = SpeechRelay(url, epoch, character=voice, language=language, token=token, ensurer=ensurer, engine=engine,
                         package=bindings.package(character))
    made = EngineVoice(speech, ensurer, base=base, processes=processes, muted=muted, hidden=hidden)
    if provider == "breeze_cpp" and handoff is not None:
        handoff.adopt(made)
    made.warm()
    return made


class VramHandoff:
    """Local motion generation takes a graphics card of at most HANDOFF_GIB from Breeze: each hold() unloads the model
    of the current provider voice(), and of any built meanwhile, until no hold is left."""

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
