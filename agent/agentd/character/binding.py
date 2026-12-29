from copy import deepcopy
import logging
from pathlib import Path
import threading

from brain.language import SUPPORTED
from brain.persona import BASE_LANGUAGE, LOCALIZED, named
from character.mood import Temper
from fsutil import atomic_write_json
from infra import plugins
from infra.set_aside import load_json

LOG = logging.getLogger(__name__)
FILE = "character-bindings.json"
MAX_FIELD = 1024  # characters in one field of an interface voice
INTERFACE_FIELDS = {"gsv_api": {"gpt_weights": str, "sovits_weights": str, "ref_audio_path": str, "prompt_text": str,
                                "prompt_lang": ("zh", "ja")},
                    "openai_speech": {"model": str, "voice": str}}


def effective(server, cid=None):
    cid = server.character if cid is None else cid
    bindings = getattr(server, "bindings", None)
    if bindings is not None:
        return bindings.effective(cid)
    motion = getattr(server, "motion", None)
    return {"motion": {"driver": "game" if motion is None else motion.settings.backend}, "persona": {"overrides": {}}}


def given_names(server):
    """{character: the name the user gave her}."""
    bindings = getattr(server, "bindings", None)
    return {} if bindings is None else bindings.names()


def motion_service_available(server):
    motion = getattr(server, "motion", None)
    return plugins.on("motion_generation") and motion is not None and motion.service_url is not None


def bound(card, binding, *, service_available=True):
    if binding is None:
        return card, False
    overrides = binding["persona"]["overrides"]
    if "name" in overrides:
        card = named(card, overrides["name"])
    own, changed = card.get("temper", {}), overrides.get("temper", {})
    card = {**card, **overrides, "temper": {**own, **changed, **{part: {**own.get(part, {}), **changed.get(part, {})}
                                                                 for part in ("reactions", "likes")}}}
    mine = {key: value for key, value in overrides.items() if key in LOCALIZED}
    if mine:  # localized() would put the package translation over the user's own fields
        card["i18n"] = {code: {**card.get("i18n", {}).get(code, {}), **mine} for code in SUPPORTED if code != BASE_LANGUAGE}
    return card, binding["motion"]["driver"] == "generated" and plugins.on("motion_generation") and service_available or "game"


def temper(server, cid):
    """Her package's with the user's changes."""
    return Temper(**bound(server.characters.load_card(cid), effective(server, cid))[0]["temper"])


def readable(record):
    if not isinstance(record, dict):
        return False
    motion, persona = record.get("motion"), record.get("persona")
    return (motion is None or isinstance(motion, dict) and isinstance(motion.get("driver"), str)) \
        and (persona is None or isinstance(persona, dict) and isinstance(persona.get("overrides"), dict))


def _held(record):
    """What effective() reads of a saved record: without interface voices that miss a field, and without the name for the
    user that an older build kept in her persona."""
    held = {key: value for key, value in record.items() if key not in INTERFACE_FIELDS}
    for interface in INTERFACE_FIELDS:
        voice = interface_voice(interface, record.get(interface))
        if voice is not None:
            held[interface] = voice
    return _untitled(held)


def _titled(record):
    return readable(record) and record.get("persona") is not None and "user_title" in record["persona"]["overrides"]


def _untitled(record):
    """record with that name beside the persona, where it is kept and nothing reads it."""
    if not _titled(record):
        return record
    overrides = {key: value for key, value in record["persona"]["overrides"].items() if key != "user_title"}
    rest = {**{key: value for key, value in record.items() if key != "persona"},
            "user_title": record["persona"]["overrides"]["user_title"]}
    return {**rest, "persona": {"overrides": overrides}} if overrides else rest


def interface_voice(interface, value):
    """value as a voice record of interface with only its own fields; None unless each of them holds."""
    if not isinstance(value, dict):
        return None
    record = {}
    for name, allowed in INTERFACE_FIELDS[interface].items():
        field = value.get(name)
        if not (field in allowed if isinstance(allowed, tuple) else isinstance(field, str) and len(field) <= MAX_FIELD):
            return None
        record[name] = field
    return record


def _saved_file(path):
    return load_json(path, LOG, lambda saved: isinstance(saved, dict)
                     and type(saved.get("revision")) is int and isinstance(saved.get("characters"), dict))


def forget_user_titles(state_dir):
    """Deletes the names for the user that drop_user_titles() keeps. False if the file remains unread."""
    path = Path(state_dir) / FILE
    saved, unreadable = _saved_file(path)
    if saved:
        characters = {cid: {key: value for key, value in _untitled(record).items() if key != "user_title"} if isinstance(record, dict) else record
                      for cid, record in saved["characters"].items()}
        atomic_write_json(path, {**saved, "characters": characters})
    return not unreadable


class Bindings:
    def __init__(self, state_dir, repository, motion_backend, voice_provider="breeze_cpp", voice_url=None):
        """voice_url: the address voice_provider speaks through, None without one (daemon/arguments.py)."""
        self.path = Path(state_dir) / FILE
        self.repository, self.motion_backend = repository, motion_backend
        self.voice_provider, self.voice_url = voice_provider, voice_url
        self._lock = threading.RLock()
        self._load()

    def _load(self):
        saved, self._unreadable = _saved_file(self.path)
        saved = saved or {"revision": 0, "characters": {}}
        self.revision = saved["revision"]
        # set() writes back records it cannot read, for a newer build or a reinstall
        self._saved = saved["characters"]
        self._characters = {cid: _held(record) for cid, record in self._saved.items()
                            if readable(record)}

    def user_titles(self):
        """{character: the name for the user} that an older build kept in personas, for memory to take over."""
        with self._lock:
            return {cid: record["persona"]["overrides"]["user_title"] for cid, record in self._saved.items() if _titled(record)}

    def drop_user_titles(self):
        with self._lock:
            self._write({cid: _untitled(record) for cid, record in self._saved.items()})

    def _write(self, saved):
        atomic_write_json(self.path, {"revision": self.revision + 1, "characters": saved})
        self.revision += 1
        self._saved = saved

    def effective(self, cid):
        with self._lock:
            if not self.repository.available(cid):
                raise ValueError("unknown_character")
            record = self._characters.get(cid, {})
            voice, package = None, self.repository.voice(cid)
            if package is not None:
                voice = {"provider": self.voice_provider, "voice_id": package[0], "language": package[1],
                         "source": "package", "package": cid}
            elif self.voice_provider in INTERFACE_FIELDS and self.voice_provider in record:
                voice = {"provider": self.voice_provider, "voice_id": cid,
                         "language": record[self.voice_provider].get("prompt_lang", "zh"), "source": "user"}
            motion = record.get("motion")
            persona = record.get("persona")
            return {"character_id": cid, "revision": self.revision, "voice": voice,
                    "motion": {"driver": self.motion_backend(), "source": "global"} if motion is None
                              else {**motion, "source": "user"},
                    "persona": {"overrides": {}, "source": "package"} if persona is None
                               else {"overrides": deepcopy(persona["overrides"]), "source": "user"}}

    def names(self):
        with self._lock:
            return {cid: name for cid, record in self._characters.items()
                    if (name := (record.get("persona") or {"overrides": {}})["overrides"].get("name"))}

    def voice(self, cid):
        voice = self.effective(cid)["voice"]
        return None if voice is None else (voice["voice_id"], voice["language"])

    def package(self, cid):
        """The id of the package whose voice model speaks cid, or None."""
        voice = self.effective(cid)["voice"]
        return None if voice is None else voice.get("package")

    def interface(self, cid, name):
        """cid's voice on the interface name, None when never set."""
        with self._lock:
            if not self.repository.available(cid):
                raise ValueError("unknown_character")
            voice = self._characters.get(cid, {}).get(name)
            return None if voice is None else dict(voice)

    def set(self, cid, **fields):
        """Sets cid's fields named, None clears one, and saves them as the next revision."""
        with self._lock:
            if self._unreadable:
                self._load()
                if self._unreadable:  # writing would replace every saved choice with this one
                    raise RuntimeError("bindings_unreadable")
            record = {key: value for key, value in {**self._characters.get(cid, {}), **fields}.items()
                      if key not in fields or value is not None}
            # the file keeps the fields of her record effective() cannot read
            kept = self._saved.get(cid) if isinstance(self._saved.get(cid), dict) else {}
            saved = {**self._saved, cid: {key: value for key, value in {**kept, **fields}.items()
                                          if key not in fields or value is not None}}
            self._write(saved)
            self._characters = {**self._characters, cid: record}
