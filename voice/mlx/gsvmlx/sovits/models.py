"""v5turbo's SynthesizerTrnV3 as inference uses it, and its vocoder. Modules carry the names of gsv.cpp's GGUFs, whose arrays
base_gguf loads into them. One utterance at a time; encoder and conditioning run fp32 over fp16 weights."""

import mlx.core as mx
import mlx.nn as nn

from ..utils.layers import WN, Conv1d, ConvTranspose1d, ResBlock1
from .attentions import Encoder
from .dit import DiT
from .mrte import MRTE, MelStyleEncoder

SSL_DIM = 768
MEL_DIM = 100
FEATURE_DIM = 512


class TextEncoder(nn.Module):
    def __init__(self, hidden, n_symbols=732):
        super().__init__()
        self.ssl_proj = Conv1d(SSL_DIM, hidden, 1)
        self.encoder_ssl = Encoder(hidden, 3)
        self.encoder_text = Encoder(hidden, 6)
        self.text_embedding = nn.Embedding(n_symbols, hidden)
        self.mrte = MRTE(hidden)
        self.encoder2 = Encoder(hidden, 3)

    def __call__(self, y, text, ge, speed):
        y = self.encoder_ssl(self.ssl_proj(y))
        text = self.encoder_text(self.text_embedding(text).transpose(0, 2, 1).astype(mx.float32))
        y = self.encoder2(self.mrte(y, text, ge))
        return y if speed == 1 else _linear_interp(y, int(y.shape[-1] / speed) + 1)


def _linear_interp(x, size):
    t_in = x.shape[-1]
    if t_in == size:
        return x
    pos = mx.arange(size, dtype=mx.float32) * ((t_in - 1) / max(size - 1, 1))
    i0 = mx.floor(pos).astype(mx.int32)
    frac = (pos - i0)[None, None, :]
    return x[:, :, i0] * (1 - frac) + x[:, :, mx.minimum(i0 + 1, t_in - 1)] * frac


class WNEncoder(nn.Module):
    def __init__(self, channels, gin_channels):
        super().__init__()
        self.pre = Conv1d(channels, channels, 1)
        self.enc = WN(channels, 5, 8, gin_channels)
        self.proj = Conv1d(channels, channels, 1)

    def __call__(self, x, length, g):
        mask = (mx.arange(x.shape[2]) < length).astype(mx.float32)[None, None, :]
        return self.proj(self.enc(self.pre(x) * mask, mask, g)) * mask


class Codebook(nn.Module):
    def __init__(self):
        super().__init__()
        self.codebook = mx.zeros((1024, SSL_DIM))

    def encode(self, x):
        """The nearest codes (B, T) of x (B, C, T)."""
        x = x.transpose(0, 2, 1)
        d = mx.sum(x**2, axis=-1, keepdims=True) + mx.sum(self.codebook**2, axis=-1)[None, None, :] - 2.0 * x @ self.codebook.T
        return mx.argmin(d, axis=-1).astype(mx.int32)


class SynthesizerTrnV3(nn.Module):
    def __init__(self, hidden, gin_channels, dit_depth, dit_conv_layers):
        super().__init__()
        self.enc_p = TextEncoder(hidden)
        self.ref_enc = MelStyleEncoder(704, gin_channels)
        self.ssl_proj = Conv1d(SSL_DIM, SSL_DIM, 2, stride=2)
        self.rvq = Codebook()
        self.bridge = Conv1d(hidden, FEATURE_DIM, 1)
        self.wns1 = WNEncoder(FEATURE_DIM, gin_channels)
        self.dit = DiT(1024, dit_depth, 16, MEL_DIM, FEATURE_DIM, dit_conv_layers)

    def decode_encp(self, codes, text, ge, speed=1.0):
        """The DiT's features (1, C, T), 100 a second, for codes (1, T), 25 a second, and phone ids (1, phones)."""
        frames = codes.shape[1] * 4 if speed == 1 else int(codes.shape[1] * 4 / speed) + 1
        quantized = mx.repeat(self.rvq.codebook[codes].transpose(0, 2, 1), 2, axis=-1).astype(mx.float32)
        x = nn.leaky_relu(self.bridge(self.enc_p(quantized, text, ge, speed)), 0.01)
        return self.wns1(mx.repeat(x, 2, axis=-1), frames, ge)

    def extract_latent(self, ssl):
        """The codes (B, T) of HuBERT features (B, C, T)."""
        return self.rvq.encode(self.ssl_proj(ssl))


class Generator(nn.Module):
    """The HiFi-GAN vocoder: log-mel (B, mel, T) to 48 kHz."""

    def __init__(self, mel, channels, rates, kernels, resblock_kernels):
        super().__init__()
        self.conv_pre = Conv1d(mel, channels, 7, padding=3)
        self.ups = [ConvTranspose1d(channels >> i, channels >> i + 1, k, u, padding=(k - u) // 2)
                    for i, (u, k) in enumerate(zip(rates, kernels))]
        self.resblocks = [ResBlock1(channels >> i + 1, k) for i in range(len(rates)) for k in resblock_kernels]
        self.conv_post = Conv1d(channels >> len(rates), 1, 7, padding=3)

    def __call__(self, x):
        x = self.conv_pre(x)
        n = len(self.resblocks) // len(self.ups)
        for i, up in enumerate(self.ups):
            x = up(nn.leaky_relu(x, 0.1))
            x = sum(block(x) for block in self.resblocks[i * n:(i + 1) * n]) / n
        return mx.tanh(self.conv_post(nn.leaky_relu(x)))
