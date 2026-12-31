"""Her recordings in a character package (voice/sounds.json): the short sounds she makes and the lines she answers with at once.
They play through a relay of their own, so they need no voice engine."""
import json
import logging
import random
import secrets
import threading
from types import SimpleNamespace

from voice.providers.base import AudioChunk
from voice.speech import SpeechRelay

LOG = logging.getLogger(__name__)
BLOCK_BYTES = 512
STEPS = (7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190,
         209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499,
         2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350,
         22385, 24623, 27086, 29794, 32767)
WORDS = {"agree", "thank", "praise", "greetingendmin"}  # the kinds of sound that are a word, in Chinese


def decode(data, count):
    """count s16le samples of mono IMA ADPCM blocks: a sample and the step's index, then 4 bits a sample, the low ones first."""
    import numpy as np  # not at module level: it slows agentd's start
    blocks = np.frombuffer(data, np.uint8).reshape(-1, BLOCK_BYTES)
    value, index = blocks[:, :2].copy().view("<i2")[:, 0].astype(np.int32), blocks[:, 2].astype(np.int32)
    codes = np.stack([blocks[:, 4:] & 15, blocks[:, 4:] >> 4], axis=2).reshape(len(blocks), -1).astype(np.int32)
    steps, adjust = np.array(STEPS), np.array([-1, -1, -1, -1, 2, 4, 6, 8])
    out = np.empty((len(blocks), codes.shape[1] + 1), "<i2")
    out[:, 0] = value
    for at in range(codes.shape[1]):
        step, size = steps[index], codes[:, at] & 7
        change = (step >> 3) + (size >> 2) * step + (size >> 1 & 1) * (step >> 1) + (size & 1) * (step >> 2)
        value = np.clip(np.where(codes[:, at] & 8, value - change, value + change), -32768, 32767)
        index = np.clip(index + adjust[size], 0, 88)
        out[:, at + 1] = value
    return out.reshape(-1)[:count].tobytes()


class _Relay(SpeechRelay):
    stops = 0  # how often it was told to be silent, also with nothing to cut yet

    def cancel(self, *args, **kwargs):
        self.stops += 1
        return super().cancel(*args, **kwargs)


class OwnSounds:
    def __init__(self, epoch, package, rng=random):
        """package() -> the character_library.Package whose voice she speaks with, None without one."""
        self.relay = _Relay(None, epoch, engine=lambda _: SimpleNamespace(kind="local", provider="recorded"))
        self.relay.voice = lambda: ("recorded", "zh", None)
        self._package, self._rng = package, rng
        self._read = None, {}  # Package.key and its document
        self._last = None  # the Package.key and the take heard last
        self._line = None  # the line_id of that, None for a mere sound
        self._lock = threading.Lock()

    def _document(self):
        package = self._package()
        ref = package and package.components.get("voice", {}).get("sounds")
        if not ref:
            return package, {}
        key, document = self._read
        if key != package.key:
            try:
                document = json.loads(package.resolve(ref).read_text(encoding="utf-8"))
                if not isinstance(document, dict):
                    raise ValueError("no object")
            except (OSError, ValueError) as error:
                LOG.warning("she has no recordings, their list does not read: %s", error)
                document = {}
            self._read = package.key, document
        return package, document

    def felt(self, emotion):
        """The names of the sounds that carry emotion; the neutral ones for one the game gives no sound."""
        return self._document()[1].get("feelings", {}).get(emotion) or self.kind("neutral")

    def kind(self, kind):
        return [name for name in self._document()[1].get("sounds", ()) if name.rpartition("_")[0] == kind]

    def of_clip(self, clip):
        """The names of the sounds that go with one of her motions as it starts."""
        kind = self._document()[1].get("clips", {}).get(clip)
        return self.kind(kind) if kind else []

    def lines(self, kind):
        """{words: take} of her recorded lines that answer a greeting, a gift, giving one (give) or a rest."""
        return self._lines(self._document()[1], kind)

    @staticmethod
    def _lines(document, kind):
        return {line["text"]: line["take"] for line in document.get("lines", ()) if line["kind"] == kind}

    def fresh(self, kind):
        """The words of those that are not what was heard of her recordings last."""
        package, document = self._document()
        return [text for text, take in self._lines(document, kind).items() if (package.key, take) != self._last]

    def sound(self, names, words=True):
        """Plays one of the sounds names other than the last heard; its name, None without one or while one plays.
        words: those that are a word too."""
        stops = self.relay.stops
        with self._lock:
            package, document = self._document()
            takes = document.get("sounds", {})  # names may be of the voice she had before
            fit = [name for name in names if name in takes and (package.key, takes[name]) != self._last
                   and (words or name.rpartition("_")[0] not in WORDS)]
            if not fit or self.relay.busy():
                return None
            name = self._rng.choice(fit)
            return name if self._play(package, document, name, takes[name], None, stops) else None

    def line(self, kind, text, line_id):
        """Plays the recording of the line text of kind, which the pages know as line_id; its utterance_id, None when it is not heard."""
        stops = self.relay.stops
        with self._lock:
            package, document = self._document()
            if (take := self._lines(document, kind).get(text)) is not None:  # else her voice was changed meanwhile
                return self._play(package, document, text, take, line_id, stops)

    def _play(self, package, document, text, take, line_id, stops):
        """The utterance_id, None when the take does not read or the relay was stopped since it counted stops."""
        first, count = take
        blocks = -(-count // document["block"])
        try:
            data = package.resolve(document["adpcm"]).read_bytes()[first * BLOCK_BYTES:(first + blocks) * BLOCK_BYTES]
            if len(data) != blocks * BLOCK_BYTES:
                raise ValueError("the bank ends before it")
            prepared = self.relay.prepared(text, [AudioChunk(decode(data, count), document["rate"])])
        except (OSError, ValueError) as error:
            LOG.warning("her recording %s does not read: %s", take, error)
            return None
        # A reply of hers waits for the end of the clause that plays, so it never cuts or covers a recording.
        utterance = self.relay.begin_utterance("own-" + secrets.token_hex(6), interrupt_policy="clause_end")
        try:
            # A stop from here on ends the utterance, which then takes no clause.
            if self.relay.stops != stops or self.relay.add_clause(utterance, text, prepared=prepared) is None:
                return None
            self._last, self._line = (package.key, take), line_id
        finally:
            self.relay.end_utterance(utterance)
        return utterance

    def saying(self):
        """The line_id of the line of hers that is heard now; None without one or for a mere sound."""
        return self._line if self.relay.busy() else None
