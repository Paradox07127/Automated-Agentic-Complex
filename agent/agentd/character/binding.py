"""Per-character voice, motion and persona overrides; absent keys use package or global defaults."""
from copy import deepcopy
import json
import logging
from pathlib import Path
import threading

from brain.language import SUPPORTED
from brain.persona import BASE_LANGUAGE, LOCALIZED
from fsutil import atomic_write_json
from infra import plugins

DEFAULT_PROVIDER = "gsv_remote"  # the provider of a voice binding that names none
MODEL_PROVIDER = "gsv_cpp"  # the provider of a package voice whose component carries a model
LOG = logging.getLogger(__name__)


def effective(server, cid=None):
    """cid's effective binding, the current character's by default. Before main() builds server.bindings: no persona
    overrides and the global motion backend (game without server.motion)."""
    cid = server.character if cid is None else cid
    bindings = getattr(server, "bindings", None)
    if bindings is not None:
        return bindings.effective(cid)
    motion = getattr(server, "motion", None)
    return {"motion": {"driver": "game" if motion is None else motion.settings.backend}, "persona": {"overrides": {}}}


def bound(card, binding):
    """(card with binding's persona overrides, render_persona's motion: True for the generated driver while the
    motion_generation plug-in is on, else "game"); binding None: (card, False)."""
    if binding is None:
        return card, False
    overrides = binding["persona"]["overrides"]
    card = {**card, **overrides}
    mine = {key: value for key, value in overrides.items() if key in LOCALIZED}
    if mine:  # localized() would put the package translation, or no examples, over the user's own fields
        card["i18n"] = {code: {**card.get("i18n", {}).get(code, {}), **mine} for code in SUPPORTED if code != BASE_LANGUAGE}
    return card, binding["motion"]["driver"] == "generated" and plugins.on("motion_generation") or "game"


def readable(record):
    """True for a saved character record effective() can read."""
    if not isinstance(record, dict):
        return False
    voice, motion, persona = record.get("voice"), record.get("motion"), record.get("persona")
    return (voice is None or isinstance(voice, dict) and isinstance(voice.get("voice_id"), str)
            and isinstance(voice.get("language"), str) and isinstance(voice.get("provider", ""), str)) \
        and (motion is None or isinstance(motion, dict)) \
        and (persona is None or isinstance(persona, dict) and isinstance(persona.get("overrides"), dict))


class Bindings:
    def __init__(self, state_dir, repository, motion_backend):
        self.path = Path(state_dir) / "character-bindings.json"
        self.repository, self.motion_backend = repository, motion_backend
        self._lock = threading.RLock()
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            saved = {"revision": 0, "characters": {}}
        except (OSError, ValueError):
            saved = None
        if not isinstance(saved, dict) or type(saved.get("revision")) is not int \
                or not isinstance(saved.get("characters"), dict):
            LOG.warning("character-bindings.json unreadable; taken as absent")
            saved = {"revision": 0, "characters": {}}
        self.revision = saved["revision"]
        known = repository.ids()
        self._characters = {cid: record for cid, record in saved["characters"].items()
                            if cid in known and readable(record)}

    def effective(self, cid):
        with self._lock:
            if not self.repository.available(cid):
                raise ValueError("unknown_character")
            record = self._characters.get(cid, {})
            voice = record.get("voice")
            if voice is not None:
                voice = {"provider": DEFAULT_PROVIDER, **voice, "source": "user"}
            else:
                package = self.repository.voice(cid)
                if package is not None:
                    model = "model" in self.repository.package(cid).components["voice"]
                    voice = {"provider": MODEL_PROVIDER if model else DEFAULT_PROVIDER, "voice_id": package[0],
                             "language": package[1], "source": "package"}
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

    def provider(self, cid):
        """The TTS engine provider that speaks cid; the default one for a character without a voice."""
        voice = self.effective(cid)["voice"]
        return DEFAULT_PROVIDER if voice is None else voice["provider"]

    def set_voice(self, cid, voice_id, language):
        """Bind cid to the user's voice voice_id in language and save it as the next revision."""
        with self._lock:
            characters = {**self._characters,
                          cid: {**self._characters.get(cid, {}), "voice": {"voice_id": voice_id, "language": language}}}
            atomic_write_json(self.path, {"revision": self.revision + 1, "characters": characters})
            self.revision += 1
            self._characters = characters
