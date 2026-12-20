"""A character's Breeze reference clips: her package's clips in a language, read only, and the clips the user uploaded,
each <library>/user/<id>/imports/voice-refs/<ref id>/ with audio.wav (24 kHz mono s16le), original.<ext> (the file as
given) and ref.json. imports/ outlives a package version, and an exported package leaves it out."""
import datetime
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import struct
import wave

from character_library import Library, PackageError
from voice.providers.gsv_cpp import reference_id

PROVIDER = "breeze_cpp"
RATE = 24000
SHORTEST_S, LONGEST_S = 2, 30
MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_CHUNK_BYTES = 64 * 1024
MAX_SAMPLE_RATE = 384_000
MAX_CHANNELS = 8
USER_ID = re.compile(r"user-[0-9a-f]{8}")
# (format tag, bits per sample) -> the numpy type of a sample; 24-bit PCM is unpacked by hand.
SAMPLES = {(1, 16): "<i2", (1, 24): None, (1, 32): "<i4", (3, 32): "<f4", (3, 64): "<f8"}
EXTENSIBLE = 0xFFFE


class Refused(ValueError):
    """An upload the store does not take; reason is unsupported_format, too_short, too_long or no_text."""

    @property
    def reason(self):
        return self.args[0]


def _read_wav(path):
    """(mono samples in -1..1, rate) of the WAV file at path; Refused unless it is PCM 16/24/32-bit or float of 2-30 s."""
    with open(path, "rb") as stream:
        file_size = os.fstat(stream.fileno()).st_size
        if file_size > MAX_FILE_BYTES:
            raise Refused("too_long")
        head = stream.read(12)
        if len(head) < 12 or head[:4] != b"RIFF" or head[8:] != b"WAVE":
            raise Refused("unsupported_format")
        fmt = None
        while True:
            chunk = stream.read(8)
            if len(chunk) < 8:
                raise Refused("unsupported_format")
            name, size = chunk[:4], struct.unpack("<I", chunk[4:])[0]
            if name == b"data":
                break
            if name == b"fmt ":
                if size > MAX_CHUNK_BYTES or size > file_size - stream.tell():
                    raise Refused("unsupported_format")
                fmt = stream.read(size)
                stream.seek(size % 2, os.SEEK_CUR)
            else:
                skip = size + size % 2
                if skip > file_size - stream.tell():
                    raise Refused("unsupported_format")
                stream.seek(skip, os.SEEK_CUR)
        if fmt is None or len(fmt) < 16:
            raise Refused("unsupported_format")
        tag, channels, rate, _, align, bits = struct.unpack("<HHIIHH", fmt[:16])
        if tag == EXTENSIBLE and len(fmt) >= 26:
            tag = struct.unpack("<H", fmt[24:26])[0]
        if (tag, bits) not in SAMPLES or not 1 <= channels <= MAX_CHANNELS \
                or not 1 <= rate <= MAX_SAMPLE_RATE or align != channels * bits // 8:
            raise Refused("unsupported_format")
        # A streaming writer leaves the data size unset; the file's end bounds it.
        frames = min(size, max(0, file_size - stream.tell())) // align
        if frames < SHORTEST_S * rate:
            raise Refused("too_short")
        if frames > LONGEST_S * rate:
            raise Refused("too_long")
        raw = stream.read(frames * align)
    # Not at module level: numpy slows agentd's start.
    import numpy as np
    kind = SAMPLES[tag, bits]
    if kind is None:
        b = np.frombuffer(raw, np.uint8).reshape(-1, 3).astype(np.int32)
        value = b[:, 0] | b[:, 1] << 8 | b[:, 2] << 16
        x = np.where(value >= 1 << 23, value - (1 << 24), value) / float(1 << 23)
    elif tag == 3:
        x = np.nan_to_num(np.frombuffer(raw, kind).astype(np.float64))
    else:
        x = np.frombuffer(raw, kind) / float(1 << (bits - 1))
    return x.reshape(-1, channels).mean(axis=1), rate


def _resample(x, rate):
    """x at rate as RATE: its spectrum cut at the lower of the two Nyquist frequencies, so nothing above folds back."""
    if rate == RATE:
        return x
    import numpy as np
    length = round(len(x) * RATE / rate)
    spectrum = np.fft.rfft(x)[:length // 2 + 1]
    return np.fft.irfft(spectrum, length) * (length / len(x))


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
        clips = []
        if package is not None and self.repository.available(package):
            found = self.repository.package(package)
            voice = found.components.get("voice") or {}
            entry = voice.get("model", {}).get("languages", {}).get(language)
            for reference in entry["references"] if entry else ():
                clips.append({"id": reference_id(reference), "name": reference_id(reference), "text": reference["text"],
                              "source": "package", "default_for": reference.get("default_for", []),
                              "package": found, "reference": reference})
        return clips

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

    def resolver(self):
        """reference(character, package, language) -> (wav path, text) of her current clip, None without one."""
        def reference(character, package, language):
            _, current = self._current(character, self._clips(character, package, language))
            return None if current is None else self._file(current)
        return reference

    def add(self, cid, path, text, language):
        """The entry of a new clip of cid from the WAV file at path, said as text in language; the file is only read."""
        text = text.strip()
        if not text:
            raise Refused("no_text")
        samples, rate = _read_wav(path)
        import numpy as np
        pcm = np.clip(np.round(_resample(samples, rate) * 32767), -32768, 32767).astype("<i2")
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
                clip.writeframes(pcm.tobytes())
            with open(path, "rb") as src, open(stage / ("original" + (Path(path).suffix.lower() or ".wav")), "wb") as dst:
                copied = 0
                while True:
                    block = src.read(65536)
                    if not block:
                        break
                    copied += len(block)
                    if copied > MAX_FILE_BYTES:
                        raise Refused("too_long")
                    dst.write(block)
            ref = {"text": text, "language": language, "name": Path(path).stem,
                   "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="microseconds"),
                   "duration_s": round(len(pcm) / RATE, 3)}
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
