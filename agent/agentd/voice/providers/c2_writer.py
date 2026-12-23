"""C2 lines for engines that give raw audio instead of speaking C2 themselves.

The clause's one segment and complete follow the last chunk, as speech_samples is known only then; renderers place audio
by start_sample alone, so playback need not wait for the segment."""
from array import array
import base64
from math import ceil, gcd

from voice.providers.base import AudioChunk, C2Line

C2_SCHEMAS = ("endfield-speech-timeline-v1", "endfield-speech-timeline-v2")  # of a whole line, of a clause
SAMPLE_RATE = 48000  # C2 clock
C2_FORMAT = "pcm_s16le"
C2_CHANNELS = 1
TAPS = 32  # input samples on each side an output sample is made from, when the input rate is SAMPLE_RATE or below
BLOCK = 4800  # resampled output samples computed, and sent as one audio line, at a time: bounds the work arrays
CUTOFF = 0.94  # of the lower Nyquist frequency: the band left to the kernel's roll-off
BETA = 8.6  # Kaiser window shape: about 90 dB of stopband


def c2_items(stream, request, engine):
    """The stream's C2 lines: a C2Line's as it is, the rest written by a C2Writer for the engine."""
    writer = C2Writer(request, engine)
    for item in stream:
        if isinstance(item, C2Line):
            yield item.line
        else:
            yield from writer.feed(item)
    yield from writer.finish()


class C2Writer:
    def __init__(self, request, engine):
        self.request = request
        self.engine = {"kind": engine.kind, "provider": engine.provider}
        self.seq = 0
        self.rate = None  # of the first chunk
        self.pending = array("h")  # input samples from index `base` on still needed by the output
        self.base = 0
        self.kernel = None  # (weights[phase][tap], half) once a chunk not at SAMPLE_RATE came
        self.written = 0  # 48 kHz samples sent
        self.speech_end = None  # 48 kHz sample where silence() began, None without it

    def feed(self, item):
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
        if self.rate == SAMPLE_RATE:
            if len(item.pcm) % 2:
                raise ValueError("incomplete PCM sample")
            if item.pcm:
                lines.append(self._pcm(item.pcm))
        else:
            if self.kernel is None:
                self.kernel = _kernel(self.rate)
                self.base = -self.kernel[1]  # silence before the first sample
                self.pending = array("h", bytes(2 * self.kernel[1]))
            self.pending.frombytes(item.pcm)
            lines.extend(self._audio(False))
        return lines

    def silence(self, samples):
        """The lines for samples of silence at the first chunk's rate that end the clause: its tail, not speech."""
        fed = self.written if self.rate == SAMPLE_RATE else self.base + len(self.pending)
        self.speech_end = -(-fed * SAMPLE_RATE // self.rate)
        return self.feed(AudioChunk(bytes(2 * samples), self.rate))

    def finish(self):
        """The rest of the audio, the segment and complete; [] when no audio came."""
        if self.rate is None:
            return []
        lines = [] if self.rate == SAMPLE_RATE else self._audio(True)
        total = self.written
        speech = total if self.speech_end is None else self.speech_end
        lines.append(self._line("segment", segment_index=0, norm_text=self.request.text, phones=[], start_sample=0,
                                speech_samples=speech, tail_silence_samples=total - speech))
        lines.append(self._line("complete", total_samples=total, segments=1, cues_complete=True))
        return lines

    def _line(self, event, **fields):
        line = {"event": event, **self.request.ids, "seq": self.seq, **fields}
        self.seq += 1
        return line

    def _audio(self, last):
        """Band-limited resampling: output sample k is the kernel's weighted sum of the `half` input samples on each
        side of input position k * rate / SAMPLE_RATE."""
        import numpy as np  # not at module level: it slows agentd's start
        weights, half = self.kernel
        rate, end = self.rate, self.base + len(self.pending)
        if last:
            k_stop = (end * SAMPLE_RATE - 1) // rate + 1 if end > 0 else 0
            self.pending.frombytes(bytes(2 * half))  # silence after the last sample
        else:
            k_stop = ((end - half) * SAMPLE_RATE - 1) // rate + 1 if end > half else 0
        if k_stop <= self.written:
            return []
        src = np.frombuffer(self.pending, dtype=np.int16).astype(np.float64)
        lines = []
        for start in range(self.written, k_stop, BLOCK):
            pos = np.arange(start, min(start + BLOCK, k_stop), dtype=np.int64) * rate
            at = pos // SAMPLE_RATE - self.base
            taps = src[at[:, None] + np.arange(-half + 1, half + 1)]
            out = (taps * weights[(pos % SAMPLE_RATE) // gcd(rate, SAMPLE_RATE)]).sum(1)
            lines.append(self._pcm(np.clip(np.rint(out), -32768, 32767).astype("<i2").tobytes()))
        keep = (k_stop * rate) // SAMPLE_RATE - half + 1  # the first input sample the next output needs
        del self.pending[:max(0, keep - self.base)]
        self.base = max(self.base, keep)
        return lines

    def _pcm(self, data):
        start, samples = self.written, len(data) // 2
        self.written += samples
        return self._line("audio", segment_index=0, start_sample=start, samples=samples,
                          pcm_base64=base64.b64encode(data).decode("ascii"))


def _kernel(rate):
    """(weights, half) for resampling rate to SAMPLE_RATE: a Kaiser-windowed sinc; weights[p] are those of the input
    samples at offsets -half+1 .. half from an output at fraction p / phases past an input sample."""
    import numpy as np
    phases, down = SAMPLE_RATE // gcd(rate, SAMPLE_RATE), min(1.0, SAMPLE_RATE / rate)
    half = ceil(TAPS / down)
    u = np.arange(phases)[:, None] / phases - np.arange(-half + 1, half + 1)[None, :]
    weights = np.sinc(CUTOFF * down * u) * np.i0(BETA * np.sqrt(np.clip(1 - (u / half) ** 2, 0, None))) / np.i0(BETA)
    return weights / weights.sum(1, keepdims=True), half
