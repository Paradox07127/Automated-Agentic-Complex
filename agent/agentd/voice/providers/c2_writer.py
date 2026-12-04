"""C2 lines for engines that give raw audio and timing marks instead of speaking C2 themselves.

Audio goes out as it comes. The clause's one segment, its cues and complete follow the last chunk, as speech_samples
is known only then; renderers place audio by start_sample alone, so playback need not wait for the segment."""
from array import array
import base64
from functools import cache
import json
from pathlib import Path

from voice.providers.base import C2Line, TimingMark
from voice.speech import C2_CHANNELS, C2_FORMAT, C2_SCHEMAS, SAMPLE_RATE

VOWEL_MAP = Path(__file__).with_name("phone_vowel_map.json")  # a copy of protocol/C2-speech-stream/phone-vowel-map.json; the app ships agent/agentd only
SOURCES = {"char": "char-align", "word": "char-align", "phoneme": "phoneme-align", "viseme": "viseme"}


def c2_items(stream, request, engine):
    """The stream's items as C2Lines: C2Line items as they are, the rest written by a C2Writer for the engine."""
    writer = None
    for item in stream:
        if isinstance(item, C2Line):
            yield item
            continue
        writer = writer or C2Writer(request, engine.kind, engine.provider)
        for line in writer.feed(item):
            yield C2Line(line)
    if writer is not None:
        for line in writer.finish():
            yield C2Line(line)


@cache
def _vowels():
    with open(VOWEL_MAP, encoding="utf-8") as f:
        return json.load(f)["phones"]


class C2Writer:
    def __init__(self, request, kind, provider):
        self.request = request
        self.engine = {"kind": kind, "provider": provider}
        self.seq = 0
        self.rate = None  # of the first chunk
        self.pending = array("h")  # input samples from index `base` on, not yet passed by the output
        self.base = 0
        self.written = 0  # 48 kHz samples sent
        self.marks = []

    def feed(self, item):
        """The lines for one AudioChunk or TimingMark; nothing goes out before the first AudioChunk."""
        if isinstance(item, TimingMark):
            self.marks.append(item)
            return []
        lines = []
        if self.rate is None:
            self.rate = item.sample_rate
            request = self.request
            lines.append(self._line("speech.begin", schema=C2_SCHEMAS[0 if request.v2 is None else 1],
                                    clock={"unit": "sample", "sample_rate": SAMPLE_RATE, "origin": "first_pcm_sample"},
                                    format=C2_FORMAT, channels=C2_CHANNELS,
                                    lang=request.text_language or request.language, engine=self.engine,
                                    expires_at_ms=request.expires_at_ms, **(request.v2 or {})))
        if item.sample_rate != self.rate:
            raise ValueError("sample rate changed within a clause")
        self.pending.frombytes(item.pcm)
        return lines + self._audio(False)

    def finish(self):
        """The rest of the audio, the segment, its cues when a mark maps to a vowel, and complete."""
        if self.rate is None:
            return []
        lines = self._audio(True)
        total = self.written
        lines.append(self._line("segment", segment_index=0, norm_text=self.request.text, phones=[], start_sample=0,
                                speech_samples=total, tail_silence_samples=0))
        items, source = self._cues(total)
        if items:
            lines.append(self._line("cues", segment_index=0, revision=1, source=source, items=items))
        lines.append(self._line("complete", total_samples=total, segments=1, cues_complete=True))
        return lines

    def _line(self, event, **fields):
        line = {"event": event, **self.request.ids, "seq": self.seq, **fields}
        self.seq += 1
        return line

    def _audio(self, last):
        """Linear interpolation: output sample k sits at input position k * rate / 48000. Until the last chunk, a
        sample between the newest input and the next waits; the last chunk's tail holds its final sample."""
        x, rate, end = self.pending, self.rate, self.base + len(self.pending)
        out = array("h")
        k = self.written
        while k * rate < end * SAMPLE_RATE:
            i, frac = divmod(k * rate, SAMPLE_RATE)
            if i + 1 < end:
                a, b = x[i - self.base], x[i + 1 - self.base]
                out.append((a * (SAMPLE_RATE - frac) + b * frac + SAMPLE_RATE // 2) // SAMPLE_RATE)
            elif frac == 0 or last:
                out.append(x[i - self.base])
            else:
                break
            k += 1
        keep = min(k * rate // SAMPLE_RATE, end)  # above 48 kHz the next position can lie past the input
        del x[:keep - self.base]
        self.base = keep
        if not out:
            return []
        start, self.written = self.written, k
        return [self._line("audio", segment_index=0, start_sample=start, samples=len(out),
                           pcm_base64=base64.b64encode(out.tobytes()).decode("ascii"))]

    def _cues(self, total):
        """Cues for the marks whose symbol is in phone-vowel-map.json, clipped to the segment; a mark without an end
        lasts until the next mark. The source follows the first mark that gave a cue."""
        if not self.marks:
            return [], None
        vowels = _vowels()
        marks = sorted(self.marks, key=lambda m: m.start_s)
        items, source = [], None
        for n, mark in enumerate(marks):
            pose = vowels.get(mark.symbol)
            if pose is None:
                continue
            end_s = mark.end_s if mark.end_s is not None else marks[n + 1].start_s if n + 1 < len(marks) else None
            start = max(0, round(mark.start_s * SAMPLE_RATE))
            end = total if end_s is None else min(total, round(end_s * SAMPLE_RATE))
            if start < end:
                items.append({"start": start, "end": end, "vowel": pose["vowel"], "weight": pose["weight"]})
                source = source or SOURCES[mark.unit]
        return items, source
