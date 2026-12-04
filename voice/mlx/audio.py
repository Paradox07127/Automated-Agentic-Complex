"""Reference audio as mono float32 at a target rate: PyAV decode and swr resample, as GPT-SoVITS' runner does.
Adapted from baicai-1145/GPT-SoVITS-mlx gsovits_mlx/cli/e2e.py (MIT, see gsvmlx/LICENSE)."""
import av
import numpy as np


def _decode(path):
    with av.open(path) as container:
        stream = container.streams.audio[0]
        sr = int(stream.codec_context.sample_rate or stream.rate or 16000)
        layout = "mono" if int(stream.codec_context.channels or 1) == 1 else "stereo"
        resampler = av.AudioResampler(format="fltp", layout=layout, rate=sr)
        chunks = [o.to_ndarray() for frame in container.decode(stream) for o in resampler.resample(frame)]
        chunks += [o.to_ndarray() for o in resampler.resample(None)]
    return np.concatenate(chunks, axis=1).astype(np.float32).mean(axis=0), sr


def _resample(audio, sr_in, sr_out):
    frame = av.AudioFrame.from_ndarray(np.ascontiguousarray(audio[None], np.float32), format="fltp", layout="mono")
    frame.sample_rate = sr_in
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=sr_out)
    return np.concatenate([o.to_ndarray() for f in (frame, None) for o in resampler.resample(f)], axis=1)[0]


def load_audio(path, sr):
    audio, sr_in = _decode(path)
    return audio if sr_in == sr else _resample(audio, sr_in, sr)
