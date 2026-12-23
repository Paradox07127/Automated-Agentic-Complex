"""Attention blocks of the SoVITS text encoder."""

import math

import mlx.core as mx
import mlx.nn as nn

from ..utils.layers import Conv1d, LayerNormChannels


class MultiHeadAttention(nn.Module):
    """1x1-conv projections; with window_size, self-attention with relative position embeddings."""

    def __init__(self, channels, n_heads, window_size=None):
        super().__init__()
        self.n_heads = n_heads
        self.k_channels = channels // n_heads
        self.window_size = window_size
        self.conv_q, self.conv_k, self.conv_v, self.conv_o = (Conv1d(channels, channels, 1) for _ in range(4))
        if window_size is not None:
            self.emb_rel_k = mx.zeros((1, window_size * 2 + 1, self.k_channels))
            self.emb_rel_v = mx.zeros((1, window_size * 2 + 1, self.k_channels))

    def __call__(self, x, c):
        b, d, t = x.shape
        q, k, v = (a.reshape(b, self.n_heads, self.k_channels, -1).transpose(0, 1, 3, 2)
                   for a in (self.conv_q(x), self.conv_k(c), self.conv_v(c)))
        q = q * (1.0 / math.sqrt(self.k_channels))
        scores = q @ mx.swapaxes(k, -1, -2)
        if self.window_size is not None:
            scores = scores + self._relative_to_absolute(q @ mx.swapaxes(self._relative(self.emb_rel_k, t), -1, -2))
        p_attn = mx.softmax(scores.astype(mx.float32), axis=-1).astype(scores.dtype)
        out = p_attn @ v
        if self.window_size is not None:
            out = out + self._absolute_to_relative(p_attn) @ self._relative(self.emb_rel_v, t)
        return self.conv_o(out.transpose(0, 1, 3, 2).reshape(b, d, t))

    def _relative(self, embeddings, length):
        """(2 * length - 1, k_channels)"""
        pad = max(length - (self.window_size + 1), 0)
        start = max((self.window_size + 1) - length, 0)
        return mx.pad(embeddings, [(0, 0), (pad, pad), (0, 0)])[0, start:start + 2 * length - 1]

    @staticmethod
    def _relative_to_absolute(x):
        b, h, t, _ = x.shape
        x = mx.pad(x, [(0, 0), (0, 0), (0, 0), (0, 1)]).reshape(b, h, t * 2 * t)
        return mx.pad(x, [(0, 0), (0, 0), (0, t - 1)]).reshape(b, h, t + 1, 2 * t - 1)[:, :, :t, t - 1:]

    @staticmethod
    def _absolute_to_relative(x):
        b, h, t, _ = x.shape
        x = mx.pad(x, [(0, 0), (0, 0), (0, 0), (0, t - 1)]).reshape(b, h, t**2 + t * (t - 1))
        return mx.pad(x, [(0, 0), (0, 0), (t, 0)]).reshape(b, h, t, 2 * t)[:, :, :, 1:]


class FFN(nn.Module):
    def __init__(self, channels, filter_channels):
        super().__init__()
        self.conv_1 = Conv1d(channels, filter_channels, 3, padding=1)
        self.conv_2 = Conv1d(filter_channels, channels, 3, padding=1)

    def __call__(self, x):
        return self.conv_2(mx.maximum(self.conv_1(x), 0))


class Encoder(nn.Module):
    def __init__(self, channels, n_layers):
        super().__init__()
        self.attn_layers = [MultiHeadAttention(channels, 2, window_size=4) for _ in range(n_layers)]
        self.norm_layers_1 = [LayerNormChannels(channels) for _ in range(n_layers)]
        self.ffn_layers = [FFN(channels, 768) for _ in range(n_layers)]
        self.norm_layers_2 = [LayerNormChannels(channels) for _ in range(n_layers)]

    def __call__(self, x):
        for attn, norm_1, ffn, norm_2 in zip(self.attn_layers, self.norm_layers_1, self.ffn_layers, self.norm_layers_2):
            x = norm_1(x + attn(x, x))
            x = norm_2(x + ffn(x))
        return x
