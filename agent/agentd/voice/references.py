"""A character's Breeze reference clips: her package's, read only, and the user's, each
<library>/user/<id>/imports/voice-refs/<ref id>/ with audio.wav (24 kHz mono s16le) and ref.json."""
import datetime
import json
import os
import re
import secrets
import shutil
import wave

from character_library import Library, PackageError
from voice.providers.gsv_cpp import reference_id

PROVIDER = "breeze_cpp"
RATE = 24000
SHORTEST_S, LONGEST_S = 2, 30
USER_ID = re.compile(r"user-[0-9a-f]{8}")


class Refused(ValueError):
    """An upload the store does not take; reason is too_short, too_long or no_text."""

    @property
    def reason(self):
        return self.args[0]


class References:
    """The reference clips of the characters of repository's library; tuning holds each one's chosen clip."""

    def __init__(self, repository, tuning):
        self.repository, self.tuning = repository, tuning
        self.library = Library(repository.catalog.parent, catalog_name=repository.catalog.name)

    def _folder(self, cid):
        return self.library.imports_dir(cid) / "voice-refs"

    def _uploads(self, cid):
        """The user's clips of cid in any language, oldest first; a folder without a readable ref.json is left out."""
        found = []
        folder = self._folder(cid)
        for path in folder.iterdir() if folder.is_dir() else ():
            if not USER_ID.fullmatch(path.name):
                continue
            try:
                ref = json.loads((path / "ref.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(ref, dict):
                found.append({"id": path.name, "name": ref.get("name"), "text": ref.get("text"), "source": "user",
                              "language": ref.get("language"), "created_at": ref.get("created_at"),
                              "duration_s": ref.get("duration_s"), "path": path / "audio.wav"})
        return sorted(found, key=lambda entry: (str(entry["created_at"]), entry["id"]))

    def _package_clips(self, package, language):
        """package's clips in language, each with its default_for and its entry; none for package None."""
        if package is None or not self.repository.available(package):
            return []
        found = self.repository.package(package)
        return [{"id": reference_id(reference), "name": reference_id(reference), "text": reference["text"],
                 "source": "package", "default_for": reference.get("default_for", []),
                 "package": found, "reference": reference} for reference in found.voice_references.get(language, ())]

    def _clips(self, cid, package, language):
        """Every clip of cid in language, package's first."""
        return self._package_clips(package, language) + [clip for clip in self._uploads(cid)
                                                         if clip["language"] == language]

    def _current(self, cid, clips):
        """(default, current) of clips: the package clip marked for Breeze, else the first; the chosen one if there."""
        default = next((clip for clip in clips if PROVIDER in clip.get("default_for", ())), clips[0] if clips else None)
        chosen = self.tuning.breeze(cid)["reference_id"]
        return default, next((clip for clip in clips if clip["id"] == chosen), default)

    def list(self, cid, language):
        """cid's clips in language, her package's first, each flagged default and current."""
        package = cid if self.repository.available(cid) else None
        clips = self._clips(cid, package, language)
        default, current = self._current(cid, clips)
        hidden = ("default_for", "package", "reference", "path")
        return [{**{k: v for k, v in clip.items() if k not in hidden}, "default": clip is default,
                 "current": clip is current} for clip in clips]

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
        try:
            return clip["package"].unpacked_path(clip["reference"]), clip["text"]
        except PackageError:  # not_unpacked: a library kept without unpacked entries
            return None

    def current(self, cid, package, language):
        """(wav path, text) of cid's current clip, None without one."""
        _, current = self._current(cid, self._clips(cid, package, language))
        return None if current is None else self._file(current)

    def add(self, cid, pcm, name, text, language):
        """The entry of a new clip of cid named name from pcm (RATE Hz mono s16le), said as text in language."""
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
                   "duration_s": round(seconds, 3)}
            (stage / "ref.json").write_text(json.dumps(ref, ensure_ascii=False), encoding="utf-8")
            os.rename(stage, folder / ref_id)
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise
        return {"id": ref_id, **{k: ref[k] for k in ("name", "text")}, "source": "user", "language": language,
                "created_at": ref["created_at"], "duration_s": ref["duration_s"]}

    def remove(self, cid, ref_id):
        """Deletes cid's clip ref_id and, when it was the chosen one, the choice; KeyError for no such user clip."""
        folder = self._folder(cid) / ref_id
        if not USER_ID.fullmatch(ref_id) or not folder.is_dir():
            raise KeyError(ref_id)
        shutil.rmtree(folder)
        tuning = self.tuning.breeze(cid)
        if tuning["reference_id"] == ref_id:
            self.tuning.put_breeze(cid, {**tuning, "reference_id": None})
