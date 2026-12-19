"""C2 lines for engines that give raw audio instead of speaking C2 themselves.

Audio goes out as it comes. The clause's one segment and complete follow the last chunk, as speech_samples
is known only then; renderers place audio by start_sample alone, so playback need not wait for the segment."""
from array import array
import base64

from voice.providers.base import C2Line
from voice.speech import C2_CHANNELS, C2_FORMAT, C2_SCHEMAS, SAMPLE_RATE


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


class C2Writer:
    def __init__(self, request, kind, provider):
        self.request = request
        self.engine = {"kind": kind, "provider": provider}
        self.seq = 0
        self.rate = None  # of the first chunk
        self.pending = array("h")  # input samples from index `base` on, not yet passed by the output
        self.base = 0
        self.written = 0  # 48 kHz samples sent

    def feed(self, item):
        """The lines for one AudioChunk."""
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
        # Local PCM already has the playback clock. Forward its exact bytes without interpolating
        # every sample between itself and its neighbour. Other rates keep their fractional tail.
        if self.rate == SAMPLE_RATE:
            if len(item.pcm) % 2:
                raise ValueError("incomplete PCM sample")
            if item.pcm:
                lines.append(self._pcm(item.pcm))
        else:
            self.pending.frombytes(item.pcm)
            lines.extend(self._audio(False))
        return lines

    def finish(self):
        """The rest of the audio, the segment and complete."""
        if self.rate is None:
            return []
        lines = [] if self.rate == SAMPLE_RATE else self._audio(True)
        total = self.written
        lines.append(self._line("segment", segment_index=0, norm_text=self.request.text, phones=[], start_sample=0,
                                speech_samples=total, tail_silence_samples=0))
        lines.append(self._line("complete", total_samples=total, segments=1, cues_complete=True))
        return lines

    def _line(self, event, **fields):
        line = {"event": event, **self.request.ids, "seq": self.seq, **fields}
        self.seq += 1
        return line

    def _audio(self, last):
        """Linear interpolation: output sample k sits at input position k * rate / 48000. Until the last chunk, a
        sample between the newest input and the next waits; the last chunk's tail holds its final sample."""
        x, rate = self.pending, self.rate
        if not x:
            return []
        end = self.base + len(x)
        k0 = self.written
        k_stop = ((end * SAMPLE_RATE - 1) // rate + 1) if last else (((end - 1) * SAMPLE_RATE) // rate + 1)
        if k_stop <= k0:
            keep = min(k0 * rate // SAMPLE_RATE, end)  # above 48 kHz the next position can lie past the input
            del x[:keep - self.base]
            self.base = keep
            return []
        # Not at module level: numpy slows agentd's start; main() imports it ahead once a voice is on.
        import numpy as np
        ks = np.arange(k0, k_stop, dtype=np.int64)
        pos = ks * rate
        idx = pos // SAMPLE_RATE - self.base
        frac = pos % SAMPLE_RATE
        src = np.frombuffer(x, dtype=np.int16).astype(np.int64)
        a = src[idx]
        b = src[np.minimum(idx + 1, len(src) - 1)]
        out = ((a * (SAMPLE_RATE - frac) + b * frac + SAMPLE_RATE // 2) // SAMPLE_RATE).astype("<i2")
        keep = min(k_stop * rate // SAMPLE_RATE, end)
        del x[:keep - self.base]
        self.base = keep
        return [self._pcm(out.tobytes())]

    def _pcm(self, data):
        start, samples = self.written, len(data) // 2
        self.written += samples
        return self._line("audio", segment_index=0, start_sample=start, samples=samples,
                          pcm_base64=base64.b64encode(data).decode("ascii"))
