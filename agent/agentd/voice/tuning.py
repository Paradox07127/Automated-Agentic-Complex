"""Per-character TTS voice tuning and Breeze's own per-character parameters."""
import base64
import io
import json
import logging
from pathlib import Path
import re
import threading
import wave

from brain.markers import SOUND
from fsutil import atomic_write_json
from infra.request_schemas_generated import REQUEST_SCHEMAS
from infra.schema import first_problem
from infra.set_aside import load_json

LOG = logging.getLogger(__name__)

# Each field's schema, by the request that sets it.
TUNING, BREEZE_TUNING = (REQUEST_SCHEMAS[f"character-voice{engine}-request.json"]["properties"]["tuning"]["properties"]
                         for engine in ("", "-breeze"))
EMPTY, EMPTY_BREEZE = dict.fromkeys(TUNING), dict.fromkeys(BREEZE_TUNING)
INFERENCE = ("temperature", "top_k", "sample_steps", "cfg_rate")
EMOTION_STRENGTH = 1.5  # the emotion strength of a character with none set
_EXPRESSIVE = re.compile(SOUND.pattern + r"|\[laugh\]|\[sigh\]", re.IGNORECASE)
_UNSPOKEN = re.compile(_EXPRESSIVE.pattern + r"|[\s，。！？、；：,.!?;:~～…—\-]+", re.IGNORECASE)
SHORT_EXPRESSIVE_CHARS = 12  # spoken characters at or below which a cfg over 1 swallows laughter and sighs
# Each language's instruction per emotion; calm has none, as a calm line is cloned without one.
BREEZE_INSTRUCTIONS = json.loads(Path(__file__).with_name("breeze_instructions.json").read_text(encoding="utf-8"))


def speech_gain(volume, loudness_db):
    """speech.begin's gain: volume times loudness_db (None is 0) as an amplitude factor, within 0 to 4."""
    return min(4.0, max(0.0, volume * 10 ** ((loudness_db or 0) / 20)))


def breeze_clause_cfg(tuning, text, emotion):
    """Breeze's cfg_scale for one clause: 1 without emotion or calm, else the character's emotion_strength, at most 1 on
    a short clause with an inline sound."""
    if emotion in (None, "calm"):
        return 1
    cfg = EMOTION_STRENGTH if tuning["emotion_strength"] is None else tuning["emotion_strength"]
    short = _EXPRESSIVE.search(text) and len(_UNSPOKEN.sub("", text)) <= SHORT_EXPRESSIVE_CHARS
    return 1.0 if cfg > 1 and short else cfg


def request_fields(tuning):
    """What of tuning's set values a clause carries to its engine."""
    fields = {} if tuning["reference_id"] is None else {"reference_id": tuning["reference_id"]}
    overrides = {name: tuning[name] for name in INFERENCE if tuning[name] is not None}
    if overrides:
        fields["inference_overrides"] = overrides
    return fields


def _held(saved, fields):
    """Each character's saved tuning; a value that does not hold reads as unset, a field no longer read stays as it is."""
    return {cid: {**tuning, **{key: tuning.get(key) if first_problem(schema, tuning.get(key)) is None else None
                               for key, schema in fields.items()}}
            for cid, tuning in saved.items() if isinstance(tuning, dict)}


class VoiceTuning:
    def __init__(self, state_dir):
        self.path = Path(state_dir) / "voice-tuning.json"
        self._lock = threading.Lock()
        self.refused = False  # the file is there and cannot be read: what is chosen is not known
        self._load()

    def _load(self):
        saved, self.refused = load_json(
            self.path, LOG, lambda saved: isinstance(saved, dict) and isinstance(saved.get("characters"), dict))
        saved = saved or {"characters": {}}
        breeze = saved.get("breeze")
        self._saved = {"characters": _held(saved["characters"], TUNING),
                       "breeze": _held(breeze if isinstance(breeze, dict) else {}, BREEZE_TUNING)}

    def get(self, cid):
        return self._get("characters", cid, EMPTY)

    def put(self, cid, tuning):
        self._put("characters", cid, tuning)

    def breeze(self, cid):
        return self._get("breeze", cid, EMPTY_BREEZE)

    def put_breeze(self, cid, tuning):
        self._put("breeze", cid, tuning)

    def _get(self, engine, cid, empty):
        saved = self._saved[engine].get(cid, empty)
        return {key: saved.get(key) for key in empty}

    def _put(self, engine, cid, tuning):
        with self._lock:
            if self.refused:
                self._load()
                if self.refused:
                    raise PermissionError("voice_tuning_unreadable")
            of_engine = self._saved[engine]
            saved = {**self._saved, engine: {**of_engine, cid: {**of_engine.get(cid, {}), **tuning}}}
            atomic_write_json(self.path, saved)
            self._saved = saved


def wav_reply(raw):
    """(error, reply): reply {"sample_rate", "pcm_base64"} of the 16-bit WAV clip raw mixed to s16le mono, else error
    bad_audio."""
    try:
        with wave.open(io.BytesIO(raw)) as clip:
            if clip.getsampwidth() != 2:
                return "bad_audio", None
            rate, channels, frames = clip.getframerate(), clip.getnchannels(), clip.getnframes()
            pcm = clip.readframes(frames)
    except (wave.Error, EOFError, RuntimeError):  # RuntimeError: a chunk longer than the file
        return "bad_audio", None
    if len(pcm) != frames * channels * 2:
        return "bad_audio", None
    if channels > 1:
        import numpy as np  # not at module level: it slows agentd's start
        mixed = np.frombuffer(pcm, "<i2").reshape(-1, channels).mean(axis=1)
        pcm = np.round(mixed).astype("<i2").tobytes()
    return None, {"sample_rate": rate, "pcm_base64": base64.b64encode(pcm).decode()}
