"""GPT-SoVITS's spectrograms (module/mel_processing.py), of audio (B, T)."""

import mlx.core as mx
import numpy as np


def _librosa_mel(sr, n_fft, n_mels):
    """librosa.filters.mel up to sr / 2 (slaney scale and norm)."""
    f_sp, min_log_hz, logstep = 200.0 / 3, 1000.0, np.log(6.4) / 27.0
    min_log_mel = min_log_hz / f_sp

    def _hz_to_mel(f):
        return f / f_sp if f < min_log_hz else min_log_mel + np.log(f / min_log_hz) / logstep

    def _mel_to_hz(m):
        return np.where(m >= min_log_mel, min_log_hz * np.exp(logstep * (m - min_log_mel)), f_sp * m)

    freqs = _mel_to_hz(np.linspace(0.0, _hz_to_mel(sr / 2), n_mels + 2))
    fft_freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    fb = np.zeros((n_mels, len(fft_freqs)), dtype=np.float32)
    for i in range(n_mels):
        left, center, right = freqs[i], freqs[i + 1], freqs[i + 2]
        up = (fft_freqs - left) / max(center - left, 1e-10)
        down = (right - fft_freqs) / max(right - center, 1e-10)
        fb[i] = np.maximum(0, np.minimum(up, down))
    fb *= (2.0 / (freqs[2:] - freqs[:-2]))[:, None]
    return fb


def spectrogram(y, n_fft, hop_size):
    """Magnitudes (B, n_fft // 2 + 1, frames), with a periodic Hann window."""
    pad = (n_fft - hop_size) // 2
    x = np.pad(np.array(y, np.float32), ((0, 0), (pad, pad)), mode="reflect")
    n_frames = 1 + (x.shape[1] - n_fft) // hop_size
    idx = np.arange(n_fft)[None, :] + hop_size * np.arange(n_frames)[:, None]
    spec = np.fft.rfft(x[:, idx] * np.hanning(n_fft + 1).astype(np.float32)[:n_fft], axis=-1)
    return mx.array(np.sqrt(spec.real**2 + spec.imag**2 + 1e-8).transpose(0, 2, 1))


def mel_spectrogram(y, n_fft, num_mels, sampling_rate, hop_size):
    """Log-mels (B, num_mels, frames)."""
    return mx.log(mx.maximum(mx.array(_librosa_mel(sampling_rate, n_fft, num_mels)) @ spectrogram(y, n_fft, hop_size), 1e-5))
