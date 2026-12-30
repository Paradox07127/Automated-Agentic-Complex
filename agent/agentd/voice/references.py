"""A character's Breeze reference clips: her package's, read only, and the user's, each
<library>/user/<id>/imports/voice-refs/<ref id>/ with audio.wav (24 kHz mono s16le) and ref.json."""
import datetime
import json
import logging
import os
import re
import secrets
import shutil
import threading
import wave

from character_library import Library
from voice.providers.gsv_cpp import reference_id
from voice.tuning import BREEZE_INSTRUCTIONS

LOG = logging.getLogger(__name__)
PROVIDER = "breeze_cpp"
RATE = 24000
SHORTEST_S, LONGEST_S = 2, 30
USER_ID = re.compile(r"user-[0-9a-f]{8}")
DELETING = re.compile(rf"\.({USER_ID.pattern})\.deleting")


class Refused(ValueError):
    """An upload the store does not take; reason is too_short, too_long or no_text."""

    @property
    def reason(self):
        return self.args[0]


class References:
    """The reference clips of the characters of repository's library; tuning holds which clip each one speaks in."""

    _choosing = threading.Lock()  # one change of the emotions' clips at a time

    def __init__(self, repository, tuning):
        self.repository, self.tuning = repository, tuning
        self.library = Library(repository.catalog.parent, catalog_name=repository.catalog.name)

    def _folder(self, cid):
        return self.library.imports_dir(cid) / "voice-refs"

    def _upload_folders(self, cid):
        folder = self._folder(cid)
        if not folder.is_dir():
            return []
        found = []
        with self._choosing:
            for path in list(folder.iterdir()):
                if USER_ID.fullmatch(path.name):
                    found.append(path)
                elif self.tuning is not None and not self.tuning.refused and (match := DELETING.fullmatch(path.name)):
                    # Deletion only starts unlinking files once the saved choices no longer name the clip.
                    ref_id = match[1]
                    tuning = self.tuning.breeze(cid)
                    try:
                        if ref_id == tuning["reference_id"] or ref_id in (tuning["emotion_references"] or {}).values():
                            found.append(path.rename(folder / ref_id))
                        else:
                            shutil.rmtree(path)
                    except OSError as error:  # another program holds a file of it: the next look tries again
                        LOG.warning("voice clip %s: its unfinished delete goes no further: %s", ref_id, error)
        return found

    def _uploads(self, cid):
        """The user's clips of cid in any language, oldest first; a folder without a readable ref.json is left out."""
        found = []
        for path in self._upload_folders(cid):
            try:
                ref = json.loads((path / "ref.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(ref, dict):
                found.append({"id": path.name, "name": ref.get("name"), "text": ref.get("text"), "source": "user",
                              "language": ref.get("language"), "created_at": ref.get("created_at"),
                              "duration_s": ref.get("duration_s"), "base": ref.get("base", True), "path": path / "audio.wav"})
        return sorted(found, key=lambda entry: (str(entry["created_at"]), entry["id"]))

    def _package_clips(self, package, language):
        """package's clips in language, each with its default_for and its entry; none for package None."""
        if package is None or not self.repository.available(package):
            return []
        found = self.repository.package(package)
        return [{"id": reference_id(reference), "name": reference_id(reference), "text": reference["text"],
                 "source": "package", "default_for": reference.get("default_for", []),
                 "emotions": reference.get("emotions", []),
                 "package": found, "reference": reference} for reference in found.voice_references.get(language, ())]

    def _clips(self, cid, package, language):
        """Every clip of cid in language, package's first."""
        return self._package_clips(package, language) + [clip for clip in self._uploads(cid)
                                                         if clip["language"] == language]

    def _current(self, cid, clips):
        """(default, current) of clips: current is the plain one, for a line without an emotion. Without a choice, use
        the first upload that was not only for emotions before the package default."""
        default = next((clip for clip in clips if PROVIDER in clip.get("default_for", ())), clips[0] if clips else None)
        tuning = self.tuning.breeze(cid)
        chosen, given = tuning["reference_id"], (tuning["emotion_references"] or {}).values()
        if chosen is None:
            return default, next((clip for clip in clips if clip["source"] == "user" and clip["base"] and clip["id"] not in given), default)
        return default, next((clip for clip in clips if clip["id"] == chosen), default)

    def _of_emotions(self, cid, clips, current):
        """{emotion: its clip} of the emotions not spoken in current: the clip the user gave it, else the package's first
        one of it while current is the package's too, as another voice's clips would change who speaks."""
        given = self.tuning.breeze(cid)["emotion_references"] or {}
        by_id = {clip["id"]: clip for clip in clips}
        found = {}
        for emotion in BREEZE_INSTRUCTIONS["zh"]:
            clip = by_id.get(given.get(emotion))
            if clip is None and current["source"] == "package" and (emotion not in given or given[emotion] is not None):
                clip = next((clip for clip in clips if emotion in clip.get("emotions", ())), None)
            if clip is not None:
                found[emotion] = clip
        return found

    def list(self, cid, language):
        """cid's clips in language, her package's first, each flagged default and current, with the emotions it speaks."""
        package = cid if self.repository.available(cid) else None
        clips = self._clips(cid, package, language)
        default, current = self._current(cid, clips)
        of = self._of_emotions(cid, clips, current) if clips else {}
        hidden = ("default_for", "package", "reference", "base", "path")
        return [{**{k: v for k, v in clip.items() if k not in hidden}, "default": clip is default, "current": clip is current,
                 "emotions": [emotion for emotion, spoken in of.items() if spoken is clip]} for clip in clips]

    def has_any(self, cid, package, language):
        return bool(self._clips(cid, package, language))

    def clip(self, cid, package, language, ref_id):
        """(wav path, text) of the clip ref_id: package's in language, or any of the user's; None without it."""
        for clip in self._package_clips(package, language) + self._uploads(cid):
            if clip["id"] == ref_id:
                return self._file(clip)
        return None

    @staticmethod
    def _file(clip):
        if clip["source"] == "user":
            return clip["path"], clip["text"]
        return clip["package"].unpacked_path(clip["reference"]), clip["text"]

    def current(self, cid, package, language, emotion=None):
        """(wav path, text, the wav path of the clip it is to sound as loud as) of the clip a line of cid with emotion is
        spoken in; None without one."""
        clips = self._clips(cid, package, language)
        if not clips:
            return None
        current = self._current(cid, clips)[1]
        spoken = self._of_emotions(cid, clips, current).get(emotion, current)
        return (*self._file(spoken), self._file(current)[0])

    def add(self, cid, pcm, name, text, language, base, emotions):
        """The entry of a new clip of cid named name from pcm (RATE Hz mono s16le), said as text in language. From now on
        she speaks emotions in it and, with base, what has no emotion."""
        text = text.strip()
        if not text:
            raise Refused("no_text")
        seconds = len(pcm) / 2 / RATE
        if seconds < SHORTEST_S:
            raise Refused("too_short")
        if seconds > LONGEST_S:
            raise Refused("too_long")
        ref_id = "user-" + secrets.token_hex(4)
        folder = self._folder(cid)
        folder.mkdir(parents=True, exist_ok=True)
        stage = folder / f".{ref_id}.tmp"
        stage.mkdir()
        try:
            with wave.open(str(stage / "audio.wav"), "wb") as clip:
                clip.setnchannels(1)
                clip.setsampwidth(2)
                clip.setframerate(RATE)
                clip.writeframes(pcm)
            ref = {"text": text, "language": language, "name": name,
                   "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="microseconds"),
                   "duration_s": round(seconds, 3), "base": base}
            (stage / "ref.json").write_text(json.dumps(ref, ensure_ascii=False), encoding="utf-8")
            os.rename(stage, folder / ref_id)
            stage = folder / ref_id
            with self._choosing:
                chosen = {"reference_id": ref_id} if base else {}
                if emotions:
                    given = self.tuning.breeze(cid)["emotion_references"] or {}
                    chosen["emotion_references"] = {**given, **dict.fromkeys(emotions, ref_id)}
                self.tuning.put_breeze(cid, chosen)
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise
        return {"id": ref_id, **{k: ref[k] for k in ("name", "text")}, "source": "user", "language": language,
                "created_at": ref["created_at"], "duration_s": ref["duration_s"]}

    def remove(self, cid, ref_id):
        """Deletes cid's clip ref_id and what was chosen to be spoken in it; KeyError for no such user clip."""
        folder = self._folder(cid) / ref_id
        if not USER_ID.fullmatch(ref_id) or not folder.is_dir():
            raise KeyError(ref_id)
        gone = folder.with_name(f".{ref_id}.deleting")
        with self._choosing:
            tuning = self.tuning.breeze(cid)
            chosen = {"reference_id": None} if tuning["reference_id"] == ref_id else {}
            if tuning["emotion_references"]:
                chosen["emotion_references"] = {e: given for e, given in tuning["emotion_references"].items() if given != ref_id}
            os.rename(folder, gone)  # refused while another program holds a file of it on Windows: nothing has changed then
            try:
                self.tuning.put_breeze(cid, chosen)
            except BaseException:
                os.rename(gone, folder)
                raise
            shutil.rmtree(gone)
