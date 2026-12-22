"""Per-character voice, motion and persona overrides; absent keys use package or global defaults."""
from copy import deepcopy
import json
import logging
import os
from pathlib import Path
import threading

from brain.language import SUPPORTED
from brain.persona import BASE_LANGUAGE, LOCALIZED
from fsutil import atomic_write_json
from infra import plugins

DEFAULT_PROVIDER = "gsv_remote"  # the remote TTS service's provider
LOG = logging.getLogger(__name__)
MAX_FIELD = 1024  # characters in one field of an interface voice
# Each interface voice's fields: str takes any string up to MAX_FIELD, a tuple only its values.
INTERFACE_FIELDS = {"gsv_api": {"gpt_weights": str, "sovits_weights": str, "ref_audio_path": str, "prompt_text": str,
                                "prompt_lang": ("zh", "ja")},
                    "openai_speech": {"model": str, "voice": str}}


def effective(server, cid=None):
    """cid's effective binding, the current character's by default. Before main() builds server.bindings: no persona
    overrides and the global motion backend (game without server.motion)."""
    cid = server.character if cid is None else cid
    bindings = getattr(server, "bindings", None)
    if bindings is not None:
        return bindings.effective(cid)
    motion = getattr(server, "motion", None)
    return {"motion": {"driver": "game" if motion is None else motion.settings.backend}, "persona": {"overrides": {}}}


def motion_service_available(server):
    """True iff motion_generation is enabled and an external motion service URL is configured."""
    motion = getattr(server, "motion", None)
    return plugins.on("motion_generation") and motion is not None and motion.service_url is not None


def bound(card, binding, *, service_available=True):
    """(card with binding's persona overrides, render_persona's motion: True for the generated driver while the
    motion_generation plug-in is on and a service is connected, else "game"); binding None: (card, False)."""
    if binding is None:
        return card, False
    overrides = binding["persona"]["overrides"]
    card = {**card, **overrides}
    mine = {key: value for key, value in overrides.items() if key in LOCALIZED}
    if mine:  # localized() would put the package translation, or no examples, over the user's own fields
        card["i18n"] = {code: {**card.get("i18n", {}).get(code, {}), **mine} for code in SUPPORTED if code != BASE_LANGUAGE}
    return card, binding["motion"]["driver"] == "generated" and plugins.on("motion_generation") and service_available or "game"


def readable(record):
    """True for a saved character record effective() can read."""
    if not isinstance(record, dict):
        return False
    voice, motion, persona = record.get("voice"), record.get("motion"), record.get("persona")
    return (voice is None or isinstance(voice, dict) and isinstance(voice.get("voice_id"), str)
            and isinstance(voice.get("language"), str) and isinstance(voice.get("provider", ""), str)) \
        and (motion is None or isinstance(motion, dict) and isinstance(motion.get("driver"), str)) \
        and (persona is None or isinstance(persona, dict) and isinstance(persona.get("overrides"), dict))


def interface_voice(interface, value):
    """value as a voice record of interface (gsv_api, openai_speech) with only its own fields; None unless each of
    them holds."""
    if not isinstance(value, dict):
        return None
    record = {}
    for name, allowed in INTERFACE_FIELDS[interface].items():
        field = value.get(name)
        if not (field in allowed if isinstance(allowed, tuple) else isinstance(field, str) and len(field) <= MAX_FIELD):
            return None
        record[name] = field
    return record


def _interface_voices_held(record):
    """record without the interface voices that do not hold, and those that do without other fields."""
    held = {key: value for key, value in record.items() if key not in INTERFACE_FIELDS}
    for interface in INTERFACE_FIELDS:
        voice = interface_voice(interface, record.get(interface))
        if voice is not None:
            held[interface] = voice
    return held


class Bindings:
    def __init__(self, state_dir, repository, motion_backend, voice_provider=DEFAULT_PROVIDER):
        """voice_provider: the TTS engine provider every character speaks through, agentd's --voice-provider."""
        self.path = Path(state_dir) / "character-bindings.json"
        self.repository, self.motion_backend, self.voice_provider = repository, motion_backend, voice_provider
        self._lock = threading.RLock()
        self._load()

    def _load(self):
        """Reads the file. Damaged content moves to the first free name of character-bindings.json.unreadable,
        .unreadable.1, .unreadable.2, ... and bindings start empty. A refused read, or a move that fails, leaves the
        file in place with no bindings, and set() reads it again before writing."""
        refused = False
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            saved = {"revision": 0, "characters": {}}
        except OSError:
            saved, refused = None, True
        except ValueError:
            saved = None
        if not refused and (not isinstance(saved, dict) or type(saved.get("revision")) is not int
                            or not isinstance(saved.get("characters"), dict)):
            aside, n = self.path.with_name(self.path.name + ".unreadable"), 0
            while aside.exists():
                n += 1
                aside = self.path.with_name(f"{self.path.name}.unreadable.{n}")
            try:
                os.replace(self.path, aside)
            except OSError:
                refused = True
            else:
                LOG.warning("character-bindings.json unreadable; moved to %s, starting without bindings", aside.name)
                saved = {"revision": 0, "characters": {}}
        self._unreadable = refused
        if refused:
            LOG.warning("character-bindings.json could not be read; left as it is, no bindings until it reads")
            saved = {"revision": 0, "characters": {}}
        self.revision = saved["revision"]
        # set() writes other characters' records back as read: one effective() cannot read, or of a character not
        # installed now, keeps them for a newer build or a reinstall.
        self._saved = saved["characters"]
        self._characters = {cid: _interface_voices_held(record) for cid, record in self._saved.items()
                            if readable(record)}

    def effective(self, cid):
        with self._lock:
            if not self.repository.available(cid):
                raise ValueError("unknown_character")
            record = self._characters.get(cid, {})
            # The user's voice is a voice pack, which only the remote TTS service installs.
            voice = record.get("voice") if self.voice_provider == DEFAULT_PROVIDER else None
            if voice is not None:
                voice = {**voice, "provider": self.voice_provider, "source": "user"}
            else:
                package = self.repository.voice(cid)
                if package is not None:
                    voice = {"provider": self.voice_provider, "voice_id": package[0], "language": package[1],
                             "source": "package", "package": cid}
                elif self.voice_provider in INTERFACE_FIELDS and self.voice_provider in record:
                    # A character without a package voice speaks on the interface voice the user set; its text
                    # language is the reference clip's, or zh where the interface names none.
                    voice = {"provider": self.voice_provider, "voice_id": cid,
                             "language": record[self.voice_provider].get("prompt_lang", "zh"), "source": "user"}
            motion = record.get("motion")
            persona = record.get("persona")
            return {"character_id": cid, "revision": self.revision, "voice": voice,
                    "motion": {"driver": self.motion_backend(), "source": "global"} if motion is None
                              else {**motion, "source": "user"},
                    "persona": {"overrides": {}, "source": "package"} if persona is None
                               else {"overrides": deepcopy(persona["overrides"]), "source": "user"}}

    def voice(self, cid):
        voice = self.effective(cid)["voice"]
        return None if voice is None else (voice["voice_id"], voice["language"])

    def package(self, cid):
        """The id of the package whose voice model speaks cid: her own while she speaks her package's voice, else
        None."""
        voice = self.effective(cid)["voice"]
        return None if voice is None else voice.get("package")

    def interface(self, cid, name):
        """cid's voice on the interface name (gsv_api, openai_speech), None when never set."""
        with self._lock:
            if not self.repository.available(cid):
                raise ValueError("unknown_character")
            voice = self._characters.get(cid, {}).get(name)
            return None if voice is None else dict(voice)

    def set(self, cid, **fields):
        """Sets cid's fields named (voice: {"voice_id", "language"}, motion: {"driver"}, persona: {"overrides"},
        gsv_api and openai_speech: an interface_voice record; None clears one) and saves them as the next revision."""
        with self._lock:
            if self._unreadable:
                self._load()
                if self._unreadable:  # writing would replace every saved choice with this one
                    raise RuntimeError("bindings_unreadable")
            record = {key: value for key, value in {**self._characters.get(cid, {}), **fields}.items()
                      if key not in fields or value is not None}
            # The file keeps the fields of her record effective() cannot read, as they were.
            kept = self._saved.get(cid) if isinstance(self._saved.get(cid), dict) else {}
            saved = {**self._saved, cid: {key: value for key, value in {**kept, **fields}.items()
                                          if key not in fields or value is not None}}
            atomic_write_json(self.path, {"revision": self.revision + 1, "characters": saved})
            self.revision += 1
            self._saved, self._characters = saved, {**self._characters, cid: record}
