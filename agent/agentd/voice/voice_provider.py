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
from voice.providers.local_proc import FAILED
from voice.providers.openai_speech import OpenAiSpeechEngine
from voice.reasons_generated import (BREEZE_MODEL_ABSENT, NOT_CONFIGURED, UNSUPPORTED_LANGUAGE_UNSUPPORTED,
                                     UNSUPPORTED_NO_API_VOICE, UNSUPPORTED_NO_OPENAI_VOICE,
                                     UNSUPPORTED_NO_REFERENCE, UNSUPPORTED_NO_VOICE)
from voice.references import References
from voice.speech import SpeechRelay
from voice.voice_test import hello, synthesized
from infra.service_ensure import ServiceEnsurer

IDLE = 3600.0  # seconds; a service started on demand stops when unused, so an older success predicts `cold`
HANDOFF_GIB = 8.5  # a graphics card of at most this much memory holds Breeze or local motion generation, not both
# Seconds without a line after which a local engine stops, by voice_unload_after in minutes; None: it stays.
IDLE_S = {"1": 60.0, "5": 300.0, "15": 900.0, "60": 3600.0, "never": None}
BASE_MANIFEST = Path(__file__).with_name("gsv_base_manifest.json")


@dataclass(frozen=True)
class VoiceState:
    provider: str  # "local-gsv" | "local-breeze" | "breeze-api" | "gsv-api" | "openai-speech" | "none"
    state: str  # "unknown" | "probing" | "ready" | "cold" | "unreachable" | "off"
    # NoVoice's reason | a speech failure code | "probe:<code>" | "ensure:<first line>" | "base_absent" |
    # "base_downloading" | "base_failed:<BaseModel reason>"
    reason: str | None
    since: float  # monotonic time of the last state change
    last_ok: float | None = None  # monotonic time of the last success
    retry_after: float | None = None  # monotonic end of the ensurer's negative cache
    fraction: float | None = None  # the base model's share on disk while it downloads
    bytes_total: int | None = None  # what the absent base model's download brings
    sources: tuple[str, ...] | None = None  # the host names the absent base model downloads from, sorted
    retired: bool = False  # the absent base model takes the place of one no longer offered

    def wire(self, now):
        left = None if self.retry_after is None or self.retry_after <= now else round(self.retry_after - now, 1)
        out = {"provider": self.provider, "state": self.state, "reason": self.reason, "retry_after_s": left}
        if self.reason == "base_downloading":
            out["fraction"] = self.fraction
        if self.reason == "base_absent":
            out.update(bytes_total=self.bytes_total, sources=list(self.sources), retired=self.retired)
        return out


def _to(s, state, now, reason=None, **changes):
    if state == "ready":
        changes["last_ok"] = now
    return replace(s, state=state, since=s.since if state == s.state else now, reason=reason, **changes)


def _shown(s):
    return s.state, s.reason, s.retry_after, s.fraction, s.bytes_total, s.sources, s.retired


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

    relay = on_speech = reset = wake = close = _nothing


class EngineVoice:
    """A TTS engine behind a SpeechRelay, plus the ServiceEnsurer that starts it on demand when one is given."""
    on_change = None  # callable(VoiceState), called once per change of what wire() shows
    speaks = staticmethod(lambda: True)  # whether she may say a line aloud

    def __init__(self, speech, ensurer=None, clock=time.monotonic, base=None, processes=None):
        """processes: the Supervisor a local engine runs on, from wake() or a line until its idle time; None for a remote
        one. base: the BaseModel a gsv.cpp engine runs from, None for another."""
        self.clock = clock
        self._lock = threading.Lock()
        self._state = VoiceState(speech.engine.wire_provider, "unknown", None, clock())
        self.speech, self.ensurer, self.base, self.processes = speech, ensurer, base, processes
        if processes is not None:
            processes.on_idle = lambda: self._move("cold", "probe:idle")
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

    def wake(self):
        """A line is coming: a local engine starts, unless its base model is missing."""
        if self.processes is not None and self.voiced():
            self.processes.start()

    def close(self):
        """Ends the provider for good: a line its relay speaks or has queued is cut, and its processes never start
        again."""
        if self.base is not None and self.base.on_change == self._on_base:
            self.base.on_change = None
        if self.processes is not None:
            self.speech.cancel("voice_closed", immediate=True)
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
        start the TTS, unreachable else. A new engine file says a line unheard ahead of her first."""
        self._probed("probing")
        threading.Thread(target=self._probe, daemon=True).start()

    def _probe(self):
        ok, why = self.speech.engine.health()
        if ok:
            return self._probed("ready")
        # start() restarts neither a failed engine nor a hung one, which runs but does not answer.
        startable = self.ensurer is not None \
            or self.processes is not None and why not in (f"engine_{FAILED}", "engine_unresponsive")
        self._probed("cold" if startable else "unreachable", f"probe:{why}")
        # The first line of an engine file takes seconds longer: the system builds its GPU programs then.
        if self.processes is not None and self.speaks() and self.voiced() and self.processes.new():
            language = self.speech.language
            if synthesized(self.speech.engine, self.speech.request(hello(language), language))["ok"]:
                self.processes.spoke()

    def _probed(self, state, reason=None):
        # The base watcher owns the state while the base downloads or failed.
        self._apply(lambda s, now: s if (s.reason or "").startswith("base_") else _to(s, state, now, reason))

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
                return _to(s, "cold", now, "base_absent", fraction=None, bytes_total=self.base.missing_bytes(),
                           sources=tuple(sorted({urlsplit(f.url).hostname for f in self.base.manifest.files})),
                           retired=bool(self.base.retired()))
            if base.name == "failed":
                return _to(s, "unreachable", now, f"base_failed:{base.reason}", fraction=None)
            return _to(s, "unknown", now, fraction=None) if (s.reason or "").startswith("base_") else s
        self._apply(fold)
        return base.name

    def _on_base(self):
        if self._follow_base() == "ready":
            self.probe()


def base_wire(base, in_use):
    """GET /voice/base body. in_use: whether the running engine runs from base; old: the versions an earlier manifest
    left beside it. bytes_total: what a download brings while the model is absent, else its size."""
    state = base.state()
    total = base.missing_bytes() if state.name == "absent" else sum(f.bytes for f in base.manifest.files)
    fraction = 1.0 if state.name == "ready" else state.fraction
    return {"state": state.name, "fraction": fraction, "bytes_done": None if fraction is None else round(fraction * total),
            "bytes_total": total, "reason": state.reason, "version": base.manifest.version,
            "in_use": in_use, "old": base.old()}


# (root, manifest) -> the one BaseModel there: a provider rebuilt on a character switch sees the running download.
_BASES = {}
# A remote provider -> the service id its agentd arguments (--<service>-url, ...) and its token are named by.
SERVICES = {"gsv_api": "tts_api", "openai_speech": "tts_openai", "breeze_api": "tts_breeze"}


def unsupported(bindings, character):
    """Why the provider cannot speak character, an UNSUPPORTED_* reason; None when it can."""
    voice = bindings.voice(character)
    if voice is None:
        return UNSUPPORTED_NO_VOICE
    provider = bindings.voice_provider
    info = ENGINE_INFO[provider]
    if info.model == "gsv_base" and not bindings.repository.package(character).voice_references.get(voice[1]):
        return UNSUPPORTED_NO_REFERENCE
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
    """The one BaseModel under the local support dir; building it reads its marker only."""
    manifest = load_manifest(json.loads(BASE_MANIFEST.read_bytes()))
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


def make_provider(args, bindings, character, epoch, token, *, models=None, tuning=None, handoff=None):
    """The provider that speaks character, a NoVoice when --voice-provider is not set up or cannot speak her. token: the
    remote service's; models: the BreezeModels; tuning: the VoiceTuning."""
    provider = bindings.voice_provider
    if not _configured(args, provider):
        return NoVoice(f"{NOT_CONFIGURED}:{provider}")
    if provider == "breeze_cpp" and (model := models.state()["current"]) is None:
        return NoVoice(BREEZE_MODEL_ABSENT)
    reason = unsupported(bindings, character)
    if reason is not None:
        return NoVoice(reason)
    voice, language = bindings.voice(character)
    repository = bindings.repository
    idle_s = lambda: IDLE_S.get(saved_value(args.privacy_config, "voice_unload_after"))  # noqa: E731
    url = ensurer = base = processes = None
    if provider in SERVICES:
        service = SERVICES[provider]
        url, host, script = (getattr(args, f"{service}_{name}") for name in ("url", "ensure_host", "ensure_script"))
        if host and script:
            ensurer = ServiceEnsurer(service, host, script)
    if provider == "breeze_cpp":
        # One server for every character: a switch keeps this provider, and with it the server.
        processes = BreezeCppProcesses(args.breeze_server, models.root / model / MODEL_FILE, args.state_dir, idle_s)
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
                                    state_dir=args.state_dir, env={k: plain_path(v) for k, v in env.items()},
                                    idle_s=idle_s)
        engine = lambda relay: GsvCppEngine(base, processes, repository)  # noqa: E731
    elif provider == "gsv_api":
        engine = lambda relay: GsvApiEngine(relay, lambda cid: bindings.interface(cid, "gsv_api"))  # noqa: E731
    elif provider == "openai_speech":
        engine = lambda relay: OpenAiSpeechEngine(relay, lambda cid: bindings.interface(cid, "openai_speech"))  # noqa: E731
    else:
        engine = lambda relay: BreezeApiEngine(relay, tuning, References(repository, tuning).current)  # noqa: E731
    speech = SpeechRelay(url, epoch, character=voice, language=language, token=token, ensurer=ensurer, engine=engine,
                         package=bindings.package(character))
    made = EngineVoice(speech, ensurer, base=base, processes=processes)
    if provider == "breeze_cpp" and handoff is not None:
        handoff.adopt(processes)
    return made


class VramHandoff:
    """Local motion generation takes a graphics card of at most HANDOFF_GIB from Breeze: each hold() unloads the model
    until no hold is left."""

    def __init__(self, devices):
        self._devices = devices
        self._lock = threading.Lock()
        self._small = None  # whether the card is that small, once read
        self._holds = 0
        self._taken = False  # the model is unloaded
        self._processes = None  # the latest provider's

    def hold(self, limit):
        """Unloads the model unless another hold did; returns the release, which loads it again once no hold is left,
        called by itself after limit seconds at the latest."""
        with self._lock:
            self._holds += 1
            self._take()
        once = threading.Lock()

        def release():
            if not once.acquire(blocking=False):
                return
            timer.cancel()
            with self._lock:
                self._holds -= 1
                if self._holds or not self._taken:
                    return
                self._taken = False
                self._processes.load()
        timer = threading.Timer(limit, release)
        timer.daemon = True
        timer.start()
        return release

    def adopt(self, processes):
        """The processes of a new Breeze provider, unloaded at once while the holds take the card."""
        with self._lock:
            self._processes, self._taken = processes, False
            if self._holds:
                self._take()

    def _take(self):
        """Holding the lock: takes the card unless a hold did."""
        if self._processes is not None and not self._taken and self._card_small():
            self._taken = True
            self._processes.unload()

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
