"""The f5_tts DiT of v5turbo's flow matching. Its GEMMs run in the weights' fp16; the residual stream and conditioning stay
fp32, since fp16 conditioning alone would cost ~2.6e-3 of velocity error at the first step."""

import math

import mlx.core as mx
import mlx.nn as nn

from ..utils.layers import Linear, mish


class TimestepEmbedding(nn.Module):
    def __init__(self, dim, freq_embed_dim=256):
        super().__init__()
        self.half = freq_embed_dim // 2
        self.time_mlp = [Linear(freq_embed_dim, dim), nn.Identity(), Linear(dim, dim)]

    def __call__(self, timestep):
        dtype = self.time_mlp[0].weight.dtype
        freqs = mx.exp(mx.arange(self.half, dtype=mx.float32) * -(math.log(10000) / (self.half - 1)))
        emb = timestep[:, None].astype(dtype) * freqs[None, :].astype(dtype) * 1000.0
        return self.time_mlp[2](nn.silu(self.time_mlp[0](mx.concatenate([mx.sin(emb), mx.cos(emb)], axis=-1))))


class GRN(nn.Module):
    """Global response norm across time."""

    def __init__(self, dim):
        super().__init__()
        self.gamma = mx.zeros((dim,))
        self.beta = mx.zeros((dim,))

    def __call__(self, x):
        g = mx.sqrt(mx.sum(x**2, axis=1, keepdims=True))
        nx = g / (mx.mean(g, axis=-1, keepdims=True) + 1e-6)
        return self.gamma[None, None, :] * (x * nx) + self.beta[None, None, :] + x


class ConvNeXtV2Block(nn.Module):
    """(B, T, C)"""

    def __init__(self, dim):
        super().__init__()
        self.dwconv = nn.Conv1d(dim, dim, 7, padding=3, groups=dim)
        self.norm = nn.LayerNorm(dim, eps=1e-6)
        self.pwconv1 = Linear(dim, dim * 2)
        self.grn = GRN(dim * 2)
        self.pwconv2 = Linear(dim * 2, dim)

    def __call__(self, x):
        return x + self.pwconv2(self.grn(nn.gelu(self.pwconv1(self.norm(self.dwconv(x))))))


def apply_rope(t, freqs):
    """t: (B, H, T, D); freqs: (T, D/2) angles, fp32, as fp16 ones would be off by over 0.5 rad at long T. Channels 2i and 2i+1
    are a pair."""
    cos = mx.repeat(mx.cos(freqs), 2, axis=-1).astype(t.dtype)
    sin = mx.repeat(mx.sin(freqs), 2, axis=-1).astype(t.dtype)
    half_turned = mx.concatenate([-t[..., 1::2, None], t[..., ::2, None]], axis=-1).reshape(t.shape)
    return t * cos[None, None] + half_turned * sin[None, None]


class Attention(nn.Module):
    def __init__(self, dim, heads):
        super().__init__()
        self.heads = heads
        self.to_q, self.to_k, self.to_v = (Linear(dim, dim) for _ in range(3))
        self.to_out = [Linear(dim, dim)]
        self._qkv = None

    def __call__(self, x, rope):
        if self._qkv is None:  # joined once: a lazy join would be copied again in every step
            to = self.to_q, self.to_k, self.to_v
            self._qkv = mx.concatenate([m.weight for m in to]), mx.concatenate([m.bias for m in to])
            mx.eval(self._qkv)
        b, t, d = x.shape
        q, k, v = (a.reshape(b, t, self.heads, -1).transpose(0, 2, 1, 3)
                   for a in mx.split(x @ self._qkv[0].T + self._qkv[1], 3, axis=-1))
        # Upstream turns the channels before it splits the heads, so only head 0 is turned.
        q, k = (mx.concatenate([apply_rope(a[:, :1], rope), a[:, 1:]], axis=1) for a in (q, k))
        out = mx.fast.scaled_dot_product_attention(q, k, v, scale=1.0 / math.sqrt(d // self.heads))
        return self.to_out[0](out.transpose(0, 2, 1, 3).reshape(b, t, d))


class FeedForward(nn.Module):
    def __init__(self, dim, inner):
        super().__init__()
        self.ff = [[Linear(dim, inner)], nn.Identity(), Linear(inner, dim)]

    def __call__(self, x):
        return self.ff[2](nn.gelu_approx(self.ff[0][0](x)))


class AdaLayerNorm(nn.Module):
    """The linear layer that makes n modulations of a norm from the timestep."""

    def __init__(self, dim, n):
        super().__init__()
        self.linear = Linear(dim, dim * n)


def _modulated_norm(x, scale, shift):
    return mx.fast.layer_norm(x, None, None, 1e-6) * (1 + scale[:, None]) + shift[:, None]


class DiTBlock(nn.Module):
    def __init__(self, dim, heads):
        super().__init__()
        self.attn_norm = AdaLayerNorm(dim, 6)
        self.attn = Attention(dim, heads)
        self.ff = FeedForward(dim, dim * 2)

    def __call__(self, x, mods, rope):
        dtype = self.attn.to_q.weight.dtype
        shift_msa, scale_msa, gate_msa, shift_mlp, scale_mlp, gate_mlp = mx.split(mods, 6, axis=1)
        x = x + gate_msa[:, None] * self.attn(_modulated_norm(x, scale_msa, shift_msa).astype(dtype), rope)
        return x + gate_mlp[:, None] * self.ff(_modulated_norm(x, scale_mlp, shift_mlp).astype(dtype))


class TextEmbedding(nn.Module):
    """ConvNeXt conditioner over (B, T, C) with sinusoidal positions."""

    def __init__(self, dim, conv_layers):
        super().__init__()
        self.text_blocks = [ConvNeXtV2Block(dim) for _ in range(conv_layers)]

    def __call__(self, text):
        _, t, dim = text.shape
        freqs = 1.0 / (10000.0 ** (mx.arange(0, dim, 2).astype(mx.float32) / dim))
        angles = mx.arange(t, dtype=mx.float32)[:, None] * freqs[None, :]
        text = text + mx.concatenate([mx.cos(angles), mx.sin(angles)], axis=-1)[None]
        for block in self.text_blocks:
            text = block(text)
        return text


class InputProjection(nn.Module):
    """One linear layer over the flow state and the conditioning, split so that the conditioning is projected only once."""

    def __init__(self, mel_dim, ctx_dim, dim):
        super().__init__()
        self.weight_mel = mx.zeros((dim, mel_dim))
        self.weight_ctx = mx.zeros((dim, ctx_dim))
        self.bias = mx.zeros((dim,))


class ConvPosition(nn.Module):
    def __init__(self, dim):
        super().__init__()
        self.conv1d = [nn.Conv1d(dim, dim, 31, padding=15, groups=16), nn.Identity(),
                       nn.Conv1d(dim, dim, 31, padding=15, groups=16)]

    def __call__(self, x):
        return mish(self.conv1d[2](mish(self.conv1d[0](x))))


class InputEmbedding(nn.Module):
    def __init__(self, mel_dim, text_dim, dim):
        super().__init__()
        self.proj = InputProjection(mel_dim, mel_dim + text_dim, dim)
        self.conv_pos_embed = ConvPosition(dim)


class DiT(nn.Module):
    def __init__(self, dim, depth, heads, mel_dim, text_dim, conv_layers):
        super().__init__()
        self.rope_dim = dim // heads // 2
        self.time_embed = TimestepEmbedding(dim)
        self.text_embed = TextEmbedding(text_dim, conv_layers)
        self.input_embed = InputEmbedding(mel_dim, text_dim, dim)
        self.transformer_blocks = [DiTBlock(dim, heads) for _ in range(depth)]
        self.norm_out = AdaLayerNorm(dim, 2)
        self.proj_out = Linear(dim, mel_dim)
        self._timesteps = {}

    def timesteps(self, steps):
        """Per step, each block's modulations and the last norm's; they depend on neither the chunk nor the CFG branch."""
        if steps not in self._timesteps:
            norms = [block.attn_norm for block in self.transformer_blocks] + [self.norm_out]
            entries = []
            for index in range(steps):
                activation = nn.silu(self.time_embed(mx.array([index * (1.0 / steps)])).astype(mx.float32))
                # In fp16, one step and layer at a time, which fixes the rounding.
                entries.append([norm.linear(activation.astype(norm.linear.weight.dtype)).astype(mx.float32) for norm in norms])
            mx.eval(entries)
            self._timesteps[steps] = entries
        return self._timesteps[steps]

    def conditions(self, prompt, features):
        """(projected conditioning, the same without the prompt's audio, RoPE angles) of a chunk, all fp32; both arguments are
        (B, C, T)."""
        text, cond = features.transpose(0, 2, 1), prompt.transpose(0, 2, 1)
        text, proj = self.text_embed(text), self.input_embed.proj
        with_audio, without = (mx.concatenate([c, text], axis=-1) @ proj.weight_ctx.astype(mx.float32).T + proj.bias.astype(mx.float32)
                               for c in (cond, mx.zeros_like(cond)))
        inv_freq = 1.0 / (10000.0 ** (mx.arange(0, self.rope_dim, dtype=mx.float32) / self.rope_dim))
        return with_audio, without, mx.arange(cond.shape[1], dtype=mx.float32)[:, None] * inv_freq[None, :]

    def __call__(self, x, condition, rope, mods):
        """The velocity (B, C, T) at flow state x (B, C, T); mods: this step's entry of timesteps()."""
        x = x.transpose(0, 2, 1) @ self.input_embed.proj.weight_mel.T + condition
        x = self.input_embed.conv_pos_embed(x) + x
        for block, mod in zip(self.transformer_blocks, mods):
            x = block(x, mod, rope)
        scale, shift = mx.split(mods[-1], 2, axis=1)
        return self.proj_out(_modulated_norm(x, scale, shift)).transpose(0, 2, 1)
