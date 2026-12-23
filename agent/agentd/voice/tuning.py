"""Per-character TTS voice tuning and Breeze's own per-character parameters."""
import base64
import io
import json
import logging
import math
from pathlib import Path
import re
import threading
import wave

from brain.markers import SOUND
from fsutil import atomic_write_json
from infra.set_aside import load_json

LOG = logging.getLogger(__name__)

INFERENCE = {"temperature": (False, 0.1, 2.0), "top_k": (True, 1, 100), "sample_steps": (True, 1, 64),
             "cfg_rate": (False, 0, 3)}  # name: (integer only, lowest, highest)
LOUDNESS_DB = 12  # 响度补偿 reaches this many dB either way, in 0.5 dB steps
EMPTY = {"reference_id": None, **dict.fromkeys(INFERENCE), "loudness_db": None}
BREEZE_INFERENCE = {"emotion_strength": (False, 1, 3), "temperature": (False, 0.1, 2), "top_k": (True, 1, 100),
                    "seed": (True, 0, 2**31 - 1)}  # name: (integer only, lowest, highest); a null seed is random per line
EMPTY_BREEZE = {"reference_id": None, **dict.fromkeys(BREEZE_INFERENCE)}
BREEZE_LANGUAGES = ("zh", "en")  # the languages Breeze speaks
EMOTION_STRENGTH = 1.5  # the emotion strength of a character with none set
_EXPRESSIVE = re.compile(SOUND.pattern + r"|\[laugh\]|\[sigh\]", re.IGNORECASE)
_UNSPOKEN = re.compile(_EXPRESSIVE.pattern + r"|[\s，。！？、；：,.!?;:~～…—\-]+", re.IGNORECASE)
SHORT_EXPRESSIVE_CHARS = 12  # spoken characters at or below which a cfg over 1 swallows laughter and sighs
# Each language's instruction per emotion; calm has none, as a calm line is cloned without one.
BREEZE_INSTRUCTIONS = json.loads(Path(__file__).with_name("breeze_instructions.json").read_text(encoding="utf-8"))


def _in_ranges(tuning, table):
    """Whether each of tuning's fields in table {name: (integer, low, high)} is null or a number of its type in range."""
    for name, (integer, low, high) in table.items():
        value = tuning[name]
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, int if integer else (int, float)) or not low <= value <= high:
            return False
    return True


def valid(tuning):
    """True for a Tuning object: every key, no other, each value null or of its type and range."""
    if not isinstance(tuning, dict) or set(tuning) != set(EMPTY):
        return False
    return isinstance(tuning["reference_id"], (str, type(None))) \
        and _in_ranges(tuning, {**INFERENCE, "loudness_db": (False, -LOUDNESS_DB, LOUDNESS_DB)}) \
        and (tuning["loudness_db"] is None or tuning["loudness_db"] * 2 == round(tuning["loudness_db"] * 2))


def valid_breeze(tuning):
    """True for a Breeze tuning object: every key, no other, each value null or of its type and range, emotion_strength
    in 0.1 steps."""
    if not isinstance(tuning, dict) or set(tuning) != set(EMPTY_BREEZE) \
            or not isinstance(tuning["reference_id"], (str, type(None))) or not _in_ranges(tuning, BREEZE_INFERENCE):
        return False
    strength = tuning["emotion_strength"]
    return strength is None or math.isclose(strength * 10, round(strength * 10))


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


def _held(saved, empty, valid):
    """Each character's saved tuning; a value that does not hold reads as unset, a field no longer read stays as it is."""
    return {cid: {**tuning, **{key: tuning.get(key) if valid({**empty, key: tuning.get(key)}) else None for key in empty}}
            for cid, tuning in saved.items() if isinstance(tuning, dict)}


class VoiceTuning:
    def __init__(self, state_dir):
        self.path = Path(state_dir) / "voice-tuning.json"
        self._lock = threading.Lock()
        self._load()

    def _load(self):
        saved, self._refused = load_json(
            self.path, LOG, lambda saved: isinstance(saved, dict) and isinstance(saved.get("characters"), dict))
        saved = saved or {"characters": {}}
        breeze = saved.get("breeze")
        self._saved = {"characters": _held(saved["characters"], EMPTY, valid),
                       "breeze": _held(breeze if isinstance(breeze, dict) else {}, EMPTY_BREEZE, valid_breeze)}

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
        return {key: saved[key] for key in empty}

    def _put(self, engine, cid, tuning):
        with self._lock:
            if self._refused:
                self._load()
                if self._refused:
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
    except (wave.Error, EOFError):
        return "bad_audio", None
    if len(pcm) != frames * channels * 2:
        return "bad_audio", None
    if channels > 1:
        import numpy as np  # not at module level: it slows agentd's start
        mixed = np.frombuffer(pcm, "<i2").reshape(-1, channels).mean(axis=1)
        pcm = np.round(mixed).astype("<i2").tobytes()
    return None, {"sample_rate": rate, "pcm_base64": base64.b64encode(pcm).decode()}
