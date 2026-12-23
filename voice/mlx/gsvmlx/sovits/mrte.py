"""MRTE (multi-reference timbre encoder) and the reference's style encoder."""

import math

import mlx.core as mx
import mlx.nn as nn

from ..utils.layers import Conv1d, Conv1dGLU, Linear, mish
from .attentions import MultiHeadAttention


class MRTE(nn.Module):
    def __init__(self, channels, hidden=512):
        super().__init__()
        self.cross_attention = MultiHeadAttention(hidden, 4)
        self.c_pre = Conv1d(channels, hidden, 1)
        self.text_pre = Conv1d(channels, hidden, 1)
        self.c_post = Conv1d(hidden, channels, 1)

    def __call__(self, ssl_enc, text, ge):
        ssl_enc = self.c_pre(ssl_enc)
        return self.c_post(self.cross_attention(ssl_enc, self.text_pre(text)) + ssl_enc + ge)


class MelStyleEncoder(nn.Module):
    def __init__(self, n_mel_channels, style_vector_dim, hidden=128):
        super().__init__()
        self.spectral = [Linear(n_mel_channels, hidden), nn.Identity(), nn.Identity(), Linear(hidden, hidden)]
        self.temporal = [Conv1dGLU(hidden, 5) for _ in range(2)]
        self.slf_attn = SelfAttention(2, hidden)
        self.fc = Linear(hidden, style_vector_dim)

    def __call__(self, x):
        """(B, C, T) -> (B, style_vector_dim, 1), the mean over time."""
        x = mish(self.spectral[0](x.transpose(0, 2, 1)))
        x = mish(self.spectral[3](x)).transpose(0, 2, 1)
        for conv in self.temporal:
            x = conv(x)
        x = self.fc(self.slf_attn(x.transpose(0, 2, 1)))
        return (mx.sum(x, axis=1) / x.shape[1])[:, :, None]


class SelfAttention(nn.Module):
    """Scaled by sqrt(d_model), as upstream does, not sqrt(d_k)."""

    def __init__(self, n_head, d_model):
        super().__init__()
        self.n_head = n_head
        self.w_qs, self.w_ks, self.w_vs, self.fc = (Linear(d_model, d_model) for _ in range(4))

    def __call__(self, x):
        b, t, d = x.shape
        q, k, v = (w(x).reshape(b, t, self.n_head, -1).transpose(0, 2, 1, 3) for w in (self.w_qs, self.w_ks, self.w_vs))
        attn = mx.softmax((q * (1.0 / math.sqrt(d))) @ mx.swapaxes(k, -1, -2), axis=-1)
        return x + self.fc((attn @ v).transpose(0, 2, 1, 3).reshape(b, t, d))
