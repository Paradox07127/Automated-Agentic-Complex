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
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            saved = {"revision": 0, "characters": {}}
        except (OSError, ValueError):
            saved = None
        if not isinstance(saved, dict) or type(saved.get("revision")) is not int \
                or not isinstance(saved.get("characters"), dict):
            aside = self.path.with_name(self.path.name + ".unreadable")
            os.replace(self.path, aside)
            LOG.warning("character-bindings.json unreadable; moved to %s, starting without bindings", aside.name)
            saved = {"revision": 0, "characters": {}}
        self.revision = saved["revision"]
        # A character not installed now keeps her record for a reinstall; effective() serves installed ones only.
        self._characters = {cid: _interface_voices_held(record) for cid, record in saved["characters"].items()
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

    def provider(self, cid):
        """The TTS engine provider that speaks cid, the same for every character."""
        return self.voice_provider

    def set_voice(self, cid, voice_id, language):
        """Bind cid to the user's voice voice_id in language and save it as the next revision."""
        with self._lock:
            characters = {**self._characters,
                          cid: {**self._characters.get(cid, {}), "voice": {"voice_id": voice_id, "language": language}}}
            atomic_write_json(self.path, {"revision": self.revision + 1, "characters": characters})
            self.revision += 1
            self._characters = characters

    def api_voice(self, cid):
        """cid's voice on the GPT-SoVITS interface, None when never set."""
        return self._interface_voice(cid, "gsv_api")

    def openai_voice(self, cid):
        """cid's voice on the OpenAI-compatible interface, None when never set."""
        return self._interface_voice(cid, "openai_speech")

    def _interface_voice(self, cid, interface):
        with self._lock:
            if not self.repository.available(cid):
                raise ValueError("unknown_character")
            voice = self._characters.get(cid, {}).get(interface)
            return None if voice is None else dict(voice)

    def set_overrides(self, cid, **records):
        """Sets cid's overrides named (motion: {"driver"}, persona: {"overrides"}; None clears one) and saves them as
        the next revision."""
        with self._lock:
            record = {key: value for key, value in {**self._characters.get(cid, {}), **records}.items()
                      if key not in records or value is not None}
            characters = {**self._characters, cid: record}
            atomic_write_json(self.path, {"revision": self.revision + 1, "characters": characters})
            self.revision += 1
            self._characters = characters

    def set_interface_voice(self, cid, **voices):
        """Sets cid's voice on each interface named (gsv_api, openai_speech: an interface_voice record, None clears it)
        and saves it as the next revision."""
        with self._lock:
            record = {key: value for key, value in {**self._characters.get(cid, {}), **voices}.items()
                      if key not in voices or value is not None}
            characters = {**self._characters, cid: record}
            atomic_write_json(self.path, {"revision": self.revision + 1, "characters": characters})
            self.revision += 1
            self._characters = characters
