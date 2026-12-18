"""The `fix` post-processing the TTS service and the MLX server run, for the local gsv.cpp engine's PCM: 5-12 kHz
tonal-line suppression on every text segment and a tail trim on the last. A copy of voice/tts-service/postprocess.py
(numpy only); test_voice_postprocess checks it against that file."""
import numpy as np
from numpy.lib.stride_tricks import sliding_window_view as windows

N_FFT = 2048
HOP = 512
WINDOW = .5 - .5 * np.cos(2 * np.pi * np.arange(N_FFT) / N_FFT)


def stft(y):
    frames = windows(np.pad(y, N_FFT // 2), N_FFT)[::HOP]
    return np.fft.rfft(WINDOW * frames.astype("float64"), axis=1).astype("complex64").T


def istft(Z, length):
    frames = WINDOW * np.fft.irfft(Z.T.astype("complex128"), n=N_FFT, axis=1)
    size = N_FFT + HOP * (len(frames) - 1)
    y, norm = np.zeros(size), np.zeros(size)
    for i, frame in enumerate(frames):
        y[i * HOP:i * HOP + N_FFT] += frame
        norm[i * HOP:i * HOP + N_FFT] += WINDOW ** 2
    y, norm = y[N_FFT // 2:N_FFT // 2 + length], norm[N_FFT // 2:N_FFT // 2 + length]
    nonzero = norm > np.finfo("float32").tiny
    y[nonzero] /= norm[nonzero]
    return y.astype("float32")


def trim_tail(y, sr):
    """Cuts 150 ms after the last 10 ms frame above -35 dB re the 95th-percentile frame, with a 40 ms fade-out."""
    hop = int(sr * .01)
    rms = np.sqrt(np.mean(np.square(windows(np.pad(y, hop), 2 * hop)[::hop], dtype="float32"), axis=1))
    db = 20 * np.log10(np.maximum(rms, 1e-7))
    db -= np.percentile(db, 95)
    end = min(len(y), (int(np.flatnonzero(db > -35)[-1]) + 15) * hop)
    y = y[:end].copy()
    fo = min(int(sr * .04), len(y))  # the service's copy fails on a segment shorter than the fade
    y[-fo:] *= np.linspace(1, 0, fo)
    return y


def suppress_lines(y, sr):
    """A 5-12 kHz bin more than 3 dB above the median over +-300 Hz for >= 6 consecutive frames is lowered to that
    median + 3 dB."""
    Z = stft(y)
    if Z.shape[1] < 6:  # too short for a line; the service's copy fails here
        return y
    f = np.fft.rfftfreq(N_FFT, 1 / sr)
    band = (f >= 5000) & (f < 12000)
    M = np.abs(Z[band])
    k = int(300 / (f[1] - f[0]))
    cap = np.median(windows(np.pad(M, ((k, k), (0, 0)), mode="symmetric"), 2 * k + 1, axis=0), axis=2) * 10 ** (3 / 20)
    over = M > cap
    full = windows(over, 6, axis=1).all(2)
    line = windows(np.pad(full, ((0, 0), (5, 5))), 6, axis=1).any(2)
    Z[band] *= np.where(line, cap / np.maximum(M, 1e-12), 1.)
    return istft(Z, len(y))


def fix(y, sr):
    return suppress_lines(trim_tail(y, sr), sr)


def segment(pcm, sr, last):
    """pcm: one int16 text segment, whole. Lines are suppressed in every segment; only the clause's last segment loses
    its tail."""
    y = pcm.astype("float32") / 32768
    y = fix(y, sr) if last else suppress_lines(y, sr)
    return np.clip(np.round(y * 32768), -32768, 32767).astype(np.int16)
