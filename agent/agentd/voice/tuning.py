"""Per-character TTS voice tuning (model profile, postprocess, reference clip, inference parameters), Breeze's own
per-character parameters, and the TTS reads the character page's voice tab lists them from."""
import base64
from copy import deepcopy
import http.client
import io
import json
import logging
import math
import os
from pathlib import Path
import re
import threading
from urllib.parse import urlencode
import wave

from fsutil import atomic_write_json
from voice.reasons_generated import TIMEOUT, UNREACHABLE
from voice.speech import auth_headers, connect, read_capped

LOG = logging.getLogger(__name__)

PROFILE = re.compile(r"^[a-z0-9_-]{1,32}$")
INFERENCE = {"temperature": (False, 0.1, 2.0), "top_k": (True, 1, 100), "sample_steps": (True, 1, 64),
             "cfg_rate": (False, 0, 3)}  # name: (integer only, lowest, highest)
LOUDNESS_DB = 12  # 响度补偿 reaches this many dB either way, in 0.5 dB steps
EMPTY = {"profile": None, "postprocess": None, "reference_id": None, **dict.fromkeys(INFERENCE), "loudness_db": None}
BREEZE_INFERENCE = {"emotion_strength": (False, 1, 3), "temperature": (False, 0.1, 2), "top_k": (True, 1, 100),
                    "seed": (True, 0, 2**31 - 1)}  # name: (integer only, lowest, highest); a null seed is random per line
EMPTY_BREEZE = {"reference_id": None, **dict.fromkeys(BREEZE_INFERENCE), "instructions": None}
BREEZE_LANGUAGES = ("zh", "en")  # the languages of the emotion instruction tables
MAX_INSTRUCTION = 200  # characters in one emotion's instruction
EMOTION_STRENGTH = 1.5  # the emotion strength of a character with none set
BREEZE_EXPRESSIVE_CUES = ("[笑]", "[叹气]", "[咳嗽]", "[清嗓子]", "(laugh)", "(sigh)", "(cough)", "(clears throat)",
                          "[laugh]", "[sigh]")
_BREEZE_EXPRESSIVE_RE = re.compile("|".join(map(re.escape, BREEZE_EXPRESSIVE_CUES)), re.IGNORECASE)
_CLAUSE_PUNCT_RE = re.compile(r"[\s，。！？、；：,.!?;:~～…—\-]+")
BREEZE_SHORT_EXPRESSIVE_CHARS = 12  # non-cue spoken characters at or below which high cfg swallows laughter/sighs
BREEZE_EXPRESSIVE_CFG = 1.0
# Each language's instruction per emotion; calm has none, as a calm line is cloned without one.
BREEZE_INSTRUCTIONS = json.loads(Path(__file__).with_name("breeze_instructions.json").read_text(encoding="utf-8"))
READ_S = 10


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
    if tuning["profile"] is not None and not (isinstance(tuning["profile"], str) and PROFILE.fullmatch(tuning["profile"])):
        return False
    if tuning["postprocess"] not in (None, "fix", "none") \
            or not (tuning["reference_id"] is None or isinstance(tuning["reference_id"], str)):
        return False
    if not _in_ranges(tuning, INFERENCE):
        return False
    loudness = tuning["loudness_db"]
    if loudness is not None and (isinstance(loudness, bool) or not isinstance(loudness, (int, float))
                                 or not -LOUDNESS_DB <= loudness <= LOUDNESS_DB or loudness * 2 != round(loudness * 2)):
        return False
    return True


def valid_breeze(tuning):
    """True for a Breeze tuning object: every key, no other, each value null or of its type and range, emotion_strength
    in 0.1 steps; instructions holds only the entries the user changed, by language and an emotion that takes one."""
    if not isinstance(tuning, dict) or set(tuning) != set(EMPTY_BREEZE):
        return False
    if not (tuning["reference_id"] is None or isinstance(tuning["reference_id"], str)):
        return False
    if not _in_ranges(tuning, BREEZE_INFERENCE):
        return False
    strength = tuning["emotion_strength"]
    if strength is not None and not math.isclose(strength * 10, round(strength * 10)):
        return False
    instructions = tuning["instructions"]
    return instructions is None or isinstance(instructions, dict) and set(instructions) <= set(BREEZE_LANGUAGES) \
        and all(isinstance(table, dict) and set(table) <= set(BREEZE_INSTRUCTIONS[language])
                and all(isinstance(text, str) and len(text) <= MAX_INSTRUCTION for text in table.values())
                for language, table in instructions.items())


def speech_gain(volume, loudness_db):
    """speech.begin's gain: volume times loudness_db (None is 0) as an amplitude factor, within 0 to 4."""
    return min(4.0, max(0.0, volume * 10 ** ((loudness_db or 0) / 20)))


def is_short_expressive_clause(text):
    """True when text carries an inline expressive sound cue and at most BREEZE_SHORT_EXPRESSIVE_CHARS other words."""
    if not _BREEZE_EXPRESSIVE_RE.search(text):
        return False
    remainder = _CLAUSE_PUNCT_RE.sub("", _BREEZE_EXPRESSIVE_RE.sub("", text))
    return len(remainder) <= BREEZE_SHORT_EXPRESSIVE_CHARS


def breeze_clause_cfg(tuning, text, emotion):
    """Effective Breeze cfg_scale for one clause: 1 without emotion or calm, else the character's emotion_strength
    (or EMOTION_STRENGTH), capped at BREEZE_EXPRESSIVE_CFG on short expressive clauses so high cfg does not swallow
    laughter or sighs."""
    if emotion in (None, "calm"):
        return 1
    cfg = EMOTION_STRENGTH if tuning["emotion_strength"] is None else tuning["emotion_strength"]
    if cfg > BREEZE_EXPRESSIVE_CFG and is_short_expressive_clause(text):
        return BREEZE_EXPRESSIVE_CFG
    return cfg


def request_fields(tuning):
    """The speech_stream body fields of tuning's set values."""
    fields = {}
    if tuning["profile"] is not None:
        fields["model_profile"] = tuning["profile"]
    for name in ("postprocess", "reference_id"):
        if tuning[name] is not None:
            fields[name] = tuning[name]
    overrides = {name: tuning[name] for name in INFERENCE if tuning[name] is not None}
    if overrides:
        fields["inference_overrides"] = overrides
    return fields


class VoiceTuning:
    def __init__(self, state_dir):
        self.path = Path(state_dir) / "voice-tuning.json"
        self._lock = threading.Lock()
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            saved = {"characters": {}}
        except (OSError, ValueError):
            saved = None
        if not isinstance(saved, dict) or not isinstance(saved.get("characters"), dict):
            aside = self.path.with_name(self.path.name + ".unreadable")
            try:
                os.replace(self.path, aside)
                LOG.warning("voice-tuning.json unreadable; moved to %s, starting without tuning", aside.name)
            except OSError as error:
                LOG.warning("voice-tuning.json unreadable and not moved aside (%s); starting without tuning", error)
            saved = {"characters": {}}
        # a value that does not hold reads as unset
        self._characters = {cid: {key: tuning.get(key) if valid({**EMPTY, key: tuning.get(key)}) else None
                                  for key in EMPTY}
                            for cid, tuning in saved["characters"].items() if isinstance(tuning, dict)}
        breeze = saved.get("breeze")
        self._breeze = {cid: {key: tuning.get(key) if valid_breeze({**EMPTY_BREEZE, key: tuning.get(key)}) else None
                              for key in EMPTY_BREEZE}
                        for cid, tuning in breeze.items() if isinstance(tuning, dict)} if isinstance(breeze, dict) else {}

    def get(self, cid):
        return dict(self._characters.get(cid, EMPTY))

    def put(self, cid, tuning):
        with self._lock:
            characters = {**self._characters, cid: dict(tuning)}
            atomic_write_json(self.path, {"characters": characters, "breeze": self._breeze})
            self._characters = characters

    def breeze(self, cid):
        return deepcopy(self._breeze.get(cid, EMPTY_BREEZE))

    def put_breeze(self, cid, tuning):
        with self._lock:
            breeze = {**self._breeze, cid: deepcopy(tuning)}
            atomic_write_json(self.path, {"characters": self._characters, "breeze": breeze})
            self._breeze = breeze


def _get(conn, base, token, path, query=None, capped=True):
    """GET <base><path>?query on conn: (status, body bytes); the body is read for a 200 only, capped as read_capped
    reads it unless capped is False."""
    conn.request("GET", f"{base}{path}" + (f"?{urlencode(query)}" if query else ""), headers=auth_headers(token))
    response = conn.getresponse()
    if response.status != 200:
        return response.status, None
    return response.status, read_capped(response) if capped else response.read()


def profiles(relay, character, language):
    """(profiles, reason) of the TTS registry entries of character:language, each with its reference clips; reason
    None when listed, else unreachable | timeout | http_<n> | bad_response with no profiles."""
    conn = connect(relay.scheme, relay.host, relay.port, READ_S)
    try:
        status, raw = _get(conn, relay.base, relay.token, "/health")
        if status != 200:
            return [], f"http_{status}"
        registry = json.loads(raw)["registry"]
        key = f"{character}:{language}"
        found = []
        for name in sorted(k for k in registry if k == key or k.startswith(key + "@")):
            entry, profile = registry[name], name[len(key) + 1:]
            parameters = entry.get("inference_parameters") or {}
            query = {"character": character, "language": language, **({"model_profile": profile} if profile else {})}
            status, raw = _get(conn, relay.base, relay.token, "/references", query)
            if status != 200:
                return [], f"http_{status}"
            listed = json.loads(raw)
            found.append({"id": profile, "variant": entry.get("variant") or "v5dev", "postprocess": entry.get("postprocess"),
                          "version": entry.get("version"),
                          "defaults": {field: parameters.get(field) for field in INFERENCE},
                          "default_reference_id": listed["default_reference_id"], "references": listed["references"]})
        return found, None
    except TimeoutError:
        return [], TIMEOUT
    except OSError:
        return [], UNREACHABLE
    except (ValueError, KeyError, TypeError, AttributeError, http.client.HTTPException):
        return [], "bad_response"
    finally:
        conn.close()


def reference_audio(relay, character, language, profile, reference_id):
    """(error, reply): reply {"sample_rate", "pcm_base64"} of one reference clip as s16le mono, else error
    http_<n> | unreachable | bad_audio."""
    conn = connect(relay.scheme, relay.host, relay.port, READ_S)
    query = {"character": character, "language": language, **({"model_profile": profile} if profile else {}),
             "id": reference_id}
    try:
        status, raw = _get(conn, relay.base, relay.token, "/reference_audio", query, capped=False)
    except (OSError, http.client.HTTPException):
        return UNREACHABLE, None
    finally:
        conn.close()
    if status != 200:
        return f"http_{status}", None
    return wav_reply(raw)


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
        # Not at module level: numpy slows agentd's start.
        import numpy as np
        mixed = np.frombuffer(pcm, "<i2").reshape(-1, channels).mean(axis=1)
        pcm = np.round(mixed).astype("<i2").tobytes()
    return None, {"sample_rate": rate, "pcm_base64": base64.b64encode(pcm).decode()}
