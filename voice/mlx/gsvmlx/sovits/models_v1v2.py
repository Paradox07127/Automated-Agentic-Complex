"""SoVITS TextEncoder and HiFi-GAN Generator (inference-only), used by SynthesizerTrnV3 and the v4/v5 vocoder. Pure MLX."""

from __future__ import annotations

import os

import mlx.core as mx
import mlx.nn as nn

from ..utils.layers import (
    Conv1d,
    ConvTranspose1d,
    ResBlock1,
    ResBlock2,
    sequence_mask,
)
from .attentions import Encoder
from .mrte import MRTE


class TextEncoder(nn.Module):
    def __init__(self, out_channels, hidden_channels, filter_channels, n_heads, n_layers,
                 kernel_size, p_dropout, latent_channels=192, version="v2", n_symbols=732):
        super().__init__()
        self.out_channels = out_channels
        self.hidden_channels = hidden_channels
        self.version = version

        self.ssl_proj = Conv1d(768, hidden_channels, 1)
        self.encoder_ssl = Encoder(hidden_channels, filter_channels, n_heads, n_layers // 2,
                                   kernel_size, p_dropout)
        self.encoder_text = Encoder(hidden_channels, filter_channels, n_heads, n_layers,
                                    kernel_size, p_dropout)
        self.text_embedding = mx.zeros((n_symbols, hidden_channels))
        self.mrte = MRTE()
        self.encoder2 = Encoder(hidden_channels, filter_channels, n_heads, n_layers // 2,
                                kernel_size, p_dropout)
        self.proj = Conv1d(hidden_channels, out_channels * 2, 1)

    def __call__(self, y, y_lengths, text, text_lengths, ge, speed=1.0):
        y_mask = sequence_mask(y_lengths, int(y.shape[2]))
        y = self.ssl_proj(y * y_mask) * y_mask
        y = self.encoder_ssl(y * y_mask, y_mask)

        text_mask = sequence_mask(text_lengths, int(text.shape[1]))
        text = mx.transpose(self.text_embedding[text], (0, 2, 1))
        text = self.encoder_text(text * text_mask, text_mask)
        y = self.mrte(y, y_mask, text, text_mask, ge)

        y = self.encoder2(y * y_mask, y_mask)

        if speed != 1:
            new_len = int(y.shape[-1] / speed) + 1
            y = _linear_interp(y, new_len)
            y_mask = _nearest_interp(y_mask, new_len)
        stats = self.proj(y) * y_mask
        m, logs = stats[:, : self.out_channels], stats[:, self.out_channels :]
        return y, m, logs, y_mask


def _linear_interp(x: mx.array, size: int) -> mx.array:
    """F.interpolate(mode='linear') along last axis."""
    t_in = x.shape[-1]
    if t_in == size:
        return x
    pos = mx.arange(size, dtype=mx.float32) * ((t_in - 1) / max(size - 1, 1))
    i0 = mx.floor(pos).astype(mx.int32)
    i1 = mx.minimum(i0 + 1, t_in - 1)
    frac = (pos - i0)[None, None, :]
    a = x[:, :, i0]
    b = x[:, :, i1]
    return a * (1 - frac) + b * frac


def _nearest_interp(x: mx.array, size: int, scale_factor: float | None = None) -> mx.array:
    """torch F.interpolate(mode='nearest') exact semantics.

    With scale_factor, torch indexes src = floor(dst / scale_factor) (fp32 division);
    with size, src = floor(dst * t_in / size). These differ for non-integer scales (v3 1.875).
    """
    t_in = x.shape[-1]
    if t_in == size:
        return x
    if scale_factor is not None:
        idx = (mx.arange(size, dtype=mx.float32) / scale_factor).astype(mx.int32)
    else:
        idx = (mx.arange(size, dtype=mx.float32) * (t_in / size)).astype(mx.int32)
    idx = mx.clip(idx, 0, t_in - 1)
    return x[:, :, idx]


class Generator(nn.Module):
    """HiFi-GAN generator (SoVITS decoder), gin conditioning optional."""

    LRELU_SLOPE = 0.1

    def __init__(self, initial_channel, resblock, resblock_kernel_sizes, resblock_dilation_sizes,
                 upsample_rates, upsample_initial_channel, upsample_kernel_sizes, gin_channels=0):
        super().__init__()
        self.num_kernels = len(resblock_kernel_sizes)
        self.num_upsamples = len(upsample_rates)
        self.conv_pre = Conv1d(initial_channel, upsample_initial_channel, 7, 1, padding=3)
        block_cls = ResBlock1 if resblock == "1" else ResBlock2
        self.ups = [
            ConvTranspose1d(upsample_initial_channel // (2**i),
                            upsample_initial_channel // (2 ** (i + 1)),
                            k, u, padding=(k - u) // 2)
            for i, (u, k) in enumerate(zip(upsample_rates, upsample_kernel_sizes))
        ]
        self.resblocks = []
        for i in range(len(self.ups)):
            ch = upsample_initial_channel // (2 ** (i + 1))
            for k, d in zip(resblock_kernel_sizes, resblock_dilation_sizes):
                self.resblocks.append(block_cls(ch, k, d))
        self.conv_post = Conv1d(ch, 1, 7, 1, padding=3)
        if gin_channels != 0:
            self.cond = Conv1d(gin_channels, upsample_initial_channel, 1)

    def __call__(self, x: mx.array, g: mx.array | None = None) -> mx.array:
        x = self.conv_pre(x)
        if g is not None:
            x = x + self.cond(g)
        # GSOVITS_HIFIGAN_STAGE_TRIM=1: eval + clear_cache per upsample stage.
        # Same disease/cure as the BigVGAN fix (6124273): freed transients
        # otherwise pile into MLX's buffer cache (measured ~5 GB on the
        # v2ProPlus 8.8 s stream). Placement-only; off by default pending
        # conv-fp16's task-8 A/B (timing + parity).
        trim = os.environ.get("GSOVITS_HIFIGAN_STAGE_TRIM") == "1"
        for i in range(self.num_upsamples):
            x = nn.leaky_relu(x, self.LRELU_SLOPE)
            x = self.ups[i](x)
            xs = 0
            for j in range(self.num_kernels):
                xs = xs + self.resblocks[i * self.num_kernels + j](x)
            x = xs / self.num_kernels
            if trim:
                mx.eval(x)
                try:
                    mx.clear_cache()
                except AttributeError:
                    mx.metal.clear_cache()
        x = nn.leaky_relu(x)
        x = self.conv_post(x)
        return mx.tanh(x)

    def infer(self, x: mx.array, g: mx.array | None = None) -> mx.array:
        """Decode in the parameter dtype, optionally compiling immutable weights.

        Reload a model after weight changes; do not mutate after the first trace.
        Stage trimming uses eager execution so its eval/clear barriers run.
        """
        dtype = self.conv_pre.weight.dtype
        x = x.astype(dtype)
        g = g.astype(dtype) if g is not None else None
        if (os.environ.get("GSOVITS_VOCODER_FAST", "1") == "0"
                or os.environ.get("GSOVITS_HIFIGAN_STAGE_TRIM") == "1"):
            return self(x, g).astype(mx.float32)
        if getattr(self, "_inference_fn", None) is None:
            self._inference_fn = mx.compile(self)
        return self._inference_fn(x, g).astype(mx.float32)
