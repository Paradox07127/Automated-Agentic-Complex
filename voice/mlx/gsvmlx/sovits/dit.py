"""DiT backbone (f5_tts) + CFM / CFMV5 flow matching. Pure MLX."""

from __future__ import annotations

import math

import mlx.core as mx
import mlx.nn as nn


class TimestepEmbedding(nn.Module):
    def __init__(self, dim: int, freq_embed_dim: int = 256):
        super().__init__()
        self.freq_embed_dim = freq_embed_dim
        self.time_mlp_0_w = mx.zeros((dim, freq_embed_dim))
        self.time_mlp_0_b = mx.zeros((dim,))
        self.time_mlp_2_w = mx.zeros((dim, dim))
        self.time_mlp_2_b = mx.zeros((dim,))

    def __call__(self, timestep: mx.array) -> mx.array:
        # CUDA reference: freqs built fp32 (build-time), timestep follows model
        # dtype in v5 (`torch.full(..., dtype=state_dtype)`). Keep the fp32
        # frequency table (identical construction), cast the product to the
        # weight dtype so downstream GEMMs stay fp16.
        half = self.freq_embed_dim // 2
        emb = math.log(10000) / (half - 1)
        emb = mx.exp(mx.arange(half, dtype=mx.float32) * -emb)
        emb = timestep[:, None].astype(self.time_mlp_0_w.dtype) * emb[None, :].astype(self.time_mlp_0_w.dtype) * 1000.0
        emb = mx.concatenate([mx.sin(emb), mx.cos(emb)], axis=-1)
        x = nn.silu(emb @ self.time_mlp_0_w.T + self.time_mlp_0_b)
        return x @ self.time_mlp_2_w.T + self.time_mlp_2_b


def precompute_freqs_cis(dim: int, end: int, theta: float = 10000.0,
                         theta_rescale_factor: float = 1.0) -> mx.array:
    theta *= theta_rescale_factor ** (dim / (dim - 2))
    freqs = 1.0 / (theta ** (mx.arange(0, dim, 2)[: dim // 2].astype(mx.float32) / dim))
    t = mx.arange(end, dtype=mx.float32)
    freqs = t[:, None] * freqs[None, :]
    return mx.concatenate([mx.cos(freqs), mx.sin(freqs)], axis=-1)  # (end, dim)


def get_pos_embed_indices(start: int, length: int, max_pos: int, scale: float = 1.0) -> mx.array:
    pos = (start + mx.arange(length, dtype=mx.float32) * scale).astype(mx.int32)
    return mx.minimum(pos, max_pos - 1)


class ConvNeXtV2Block(nn.Module):
    """f5_tts ConvNeXtV2Block: dwconv -> LN(affine) -> pwconv1 -> GELU -> GRN -> pwconv2 + residual.

    I/O (B, T, C) channels-last. Checkpoint names map:
      dwconv.weight (C,1,k)->dw, norm.{weight,bias}, pwconv1/pwconv2, grn.{gamma,beta}.
    """

    def __init__(self, dim: int, intermediate_dim: int, kernel_size: int = 7):
        super().__init__()
        self.kernel_size = kernel_size
        self.dw = mx.zeros((dim, kernel_size, 1))
        self.dw_b = mx.zeros((dim,))
        self.norm_w = mx.ones((dim,))
        self.norm_b = mx.zeros((dim,))
        self.pwconv1_w = mx.zeros((intermediate_dim, dim))
        self.pwconv1_b = mx.zeros((intermediate_dim,))
        self.pwconv2_w = mx.zeros((dim, intermediate_dim))
        self.pwconv2_b = mx.zeros((dim,))
        self.grn_beta = mx.zeros((intermediate_dim,))
        self.grn_gamma = mx.zeros((intermediate_dim,))

    def __call__(self, x: mx.array) -> mx.array:
        residual = x
        # depthwise conv over time
        pad = self.kernel_size // 2
        xc = mx.pad(x, [(0, 0), (pad, pad), (0, 0)])
        xc = mx.conv1d(xc, self.dw, groups=x.shape[-1]) + self.dw_b[None, None, :]
        x = mx.fast.layer_norm(xc, self.norm_w, self.norm_b, 1e-6)
        x = nn.gelu(x @ self.pwconv1_w.T + self.pwconv1_b)
        # GRN (dim=intermediate): norm across time per channel
        g = mx.sqrt(mx.sum(x**2, axis=1, keepdims=True))
        nx = g / (mx.mean(g, axis=-1, keepdims=True) + 1e-6)
        x = self.grn_gamma[None, None, :] * (x * nx) + self.grn_beta[None, None, :] + x
        x = x @ self.pwconv2_w.T + self.pwconv2_b
        return residual + x


def rope_rotate_half(x: mx.array) -> mx.array:
    """x-transformers rotate_half: freqs are packed as INTERLEAVED pairs
    (stack((f, f), -1).reshape), so 'pairs' are adjacent elements
    (x[2i], x[2i+1]); rotate_half swaps them -> (-x2, x1) interleaved.
    """
    x1, x2 = x[..., ::2], x[..., 1::2]
    rot = mx.concatenate([-x2[..., None], x1[..., None]], axis=-1)
    return mx.reshape(rot, x.shape)


def apply_rope(t: mx.array, freqs: mx.array) -> mx.array:
    """t: (B, H, T, D); freqs: (T, D/2) RAW fp32 angles -> rotated.

    torch packs freqs interleaved ([f0, f0, f1, f1, ...]); we repeat cos/sin
    to the same layout instead of materialising the interleaved angles.
    Angles stay fp32 (fp16 angles at T>~2048 quantize to >0.5 rad and destroy
    cos/sin); cos/sin are cast to t.dtype so the attention graph keeps t's
    precision (fp16 weights -> fp16 GEMMs, fp32 weights -> unchanged).
    """
    cosv = mx.repeat(mx.cos(freqs), 2, axis=-1).astype(t.dtype)
    sinv = mx.repeat(mx.sin(freqs), 2, axis=-1).astype(t.dtype)
    return t * cosv[None, None] + rope_rotate_half(t) * sinv[None, None]


class Attention(nn.Module):
    def __init__(self, dim: int, heads: int = 8, dim_head: int = 64, dropout: float = 0.0):
        super().__init__()
        inner = dim_head * heads
        self.heads = heads
        self.dim_head = dim_head
        self.to_q_w = mx.zeros((inner, dim))
        self.to_q_b = mx.zeros((inner,))
        self.to_k_w = mx.zeros((inner, dim))
        self.to_k_b = mx.zeros((inner,))
        self.to_v_w = mx.zeros((inner, dim))
        self.to_v_b = mx.zeros((inner,))
        self.to_out_0_w = mx.zeros((dim, inner))
        self.to_out_0_b = mx.zeros((dim,))

    def _qkv_w(self):
        # Fused (3*inner, dim) weight + bias, built and EVALUATED once at
        # build time: a lazy concatenate re-materializes the W/b packs in
        # every compiled step (dense probe: 1.03 GiB of W payload copies).
        w = getattr(self, "_qkv_w_cache", None)
        if w is None:
            w = (mx.concatenate([self.to_q_w, self.to_k_w, self.to_v_w], axis=0),
                 mx.concatenate([self.to_q_b, self.to_k_b, self.to_v_b], axis=0))
            mx.eval(w)
            self._qkv_w_cache = w
        return w

    def __call__(self, x: mx.array, rope: mx.array) -> mx.array:
        b, t, _ = x.shape
        qw, qb = self._qkv_w()
        qkv = x @ qw.T + qb
        q, k, v = mx.split(qkv, 3, axis=-1)
        # torch applies apply_rotary_pos_emb BEFORE the head split on the (B, T, inner)
        # tensor; rot_dim = freqs.shape[-1] = dim_head, so only the FIRST dim_head
        # channels (= head 0 after the split) get rotated; heads 1..N-1 are unrotated.
        # Replicate exactly: rotate the head-0 slice only.
        q_h = q.reshape(b, t, self.heads, self.dim_head).transpose(0, 2, 1, 3)
        k_h = k.reshape(b, t, self.heads, self.dim_head).transpose(0, 2, 1, 3)
        v = v.reshape(b, t, self.heads, self.dim_head).transpose(0, 2, 1, 3)
        q_h = mx.concatenate([apply_rope(q_h[:, :1], rope), q_h[:, 1:]], axis=1)
        k_h = mx.concatenate([apply_rope(k_h[:, :1], rope), k_h[:, 1:]], axis=1)

        # SDPA in the stream dtype (CUDA F.scaled_dot_product_attention
        # under is_half=True parity; no-op for fp32 inputs). v5 chunks are
        # full-length rows, so no mask.
        out = mx.fast.scaled_dot_product_attention(
            q_h, k_h, v, scale=1.0 / math.sqrt(self.dim_head)).astype(q_h.dtype)
        out = out.transpose(0, 2, 1, 3).reshape(b, t, self.heads * self.dim_head)
        return out @ self.to_out_0_w.T + self.to_out_0_b


class FeedForward(nn.Module):
    def __init__(self, dim: int, dim_out=None, mult: int = 4, approximate: str = "tanh"):
        super().__init__()
        inner = int(dim * mult)
        dim_out = dim_out or dim
        self.ff_0_0_w = mx.zeros((inner, dim))
        self.ff_0_0_b = mx.zeros((inner,))
        self.ff_2_w = mx.zeros((dim_out, inner))
        self.ff_2_b = mx.zeros((dim_out,))

    def __call__(self, x: mx.array) -> mx.array:
        h = x @ self.ff_0_0_w.T + self.ff_0_0_b
        h = nn.gelu_approx(h)
        return h @ self.ff_2_w.T + self.ff_2_b


class AdaLayerNormZero(nn.Module):
    def __init__(self, dim: int):
        super().__init__()
        self.linear_w = mx.zeros((dim * 6, dim))
        self.linear_b = mx.zeros((dim * 6,))


class AdaLayerNormZero_Final(nn.Module):
    def __init__(self, dim: int):
        super().__init__()
        self.linear_w = mx.zeros((dim * 2, dim))
        self.linear_b = mx.zeros((dim * 2,))

    def __call__(self, x: mx.array, mods: mx.array) -> mx.array:
        scale, shift = mods[:, : x.shape[-1]], mods[:, x.shape[-1]:]
        return _modulated_norm(x, scale, shift)


def _modulated_norm(x, scale, shift, dtype=None):
    """x: the fp32 residual stream."""
    dtype = x.dtype if dtype is None else dtype
    return (mx.fast.layer_norm(x, None, None, 1e-6) * (1 + scale[:, None]) + shift[:, None]).astype(dtype)


class DiTBlock(nn.Module):
    """f5_tts DiTBlock: AdaLayerNormZero pre-norm attention + AdaLayerNorm pre-norm FFN.

    ff_norm here is a plain AdaLayerNorm (scale/shift from t)."""

    def __init__(self, dim: int, heads: int, dim_head: int, ff_mult: int = 4, dropout: float = 0.1):
        super().__init__()
        self.attn_norm = AdaLayerNormZero(dim)
        self.attn = Attention(dim, heads, dim_head, dropout)
        self.ff = FeedForward(dim=dim, mult=ff_mult, approximate="tanh")
        self._cdtype = None  # block compute dtype, resolved from weights on first call

    def __call__(self, x: mx.array, mods: mx.array, rope: mx.array) -> mx.array:
        """mods: this block's (shift, scale, gate, shift, scale, gate) from the timestep cache."""
        if self._cdtype is None:
            self._cdtype = self.attn.to_q_w.dtype
        cd = self._cdtype
        # Mixed precision (fp16 exports): GEMMs/SDPA run in the weight dtype
        # while the residual stream + conditioning stay fp32. Per-block input
        # quantization only — no compounding through the stream/steps. No-op
        # casts when cd is fp32.
        D = x.shape[-1]
        shift_msa, scale_msa, gate_msa, shift_mlp, scale_mlp, gate_mlp = [mods[:, i * D:(i + 1) * D] for i in range(6)]
        norm = _modulated_norm(x, scale_msa, shift_msa, cd)
        attn_output = self.attn(norm.astype(cd), rope)
        x = x + (gate_msa[:, None] * attn_output).astype(x.dtype)
        norm = _modulated_norm(x, scale_mlp, shift_mlp, cd)
        ff_output = self.ff(norm.astype(cd))
        x = x + (gate_mlp[:, None] * ff_output).astype(x.dtype)
        return x


class TextEmbedding(nn.Module):
    """conv_layers=4 ConvNeXt text conditioner (plus rope-free sinus pos add)."""

    def __init__(self, text_dim: int, conv_layers: int = 0, conv_mult: int = 2):
        super().__init__()
        self.conv_layers = conv_layers
        if conv_layers > 0:
            self.precompute_max_pos = 4096
            # torch freqs_cis is a non-persistent buffer: rebuild at init (fp32)
            self._freqs = precompute_freqs_cis(text_dim, self.precompute_max_pos)
            self.text_blocks = [ConvNeXtV2Block(text_dim, text_dim * conv_mult) for _ in range(conv_layers)]

    def __call__(self, text: mx.array, seq_len: int) -> mx.array:
        if self.conv_layers > 0:
            idx = get_pos_embed_indices(0, seq_len, self.precompute_max_pos)
            # _freqs stays fp32 (cos/sin precision); cast the sum back so fp16
            # activations do not get promoted to fp32 by this add.
            text = (text + self._freqs[idx][None]).astype(text.dtype)
            for blk in self.text_blocks:
                text = blk(text)
        return text


class InputEmbedding(nn.Module):
    """proj + grouped-conv (groups=16) positional embedding with Mish."""

    def __init__(self, mel_dim: int, text_dim: int, out_dim: int):
        super().__init__()
        self.proj_w = mx.zeros((out_dim, mel_dim * 2 + text_dim))
        self.proj_b = mx.zeros((out_dim,))
        # torch conv1d weight (1024, 64, 31) groups=16 -> MLX (1024, 31, 64)
        self.conv_pos_0_w = mx.zeros((out_dim, 31, out_dim // 16))
        self.conv_pos_0_b = mx.zeros((out_dim,))
        self.conv_pos_1_w = mx.zeros((out_dim, 31, out_dim // 16))
        self.conv_pos_1_b = mx.zeros((out_dim,))
        self.groups = 16

    def _conv_pos(self, x: mx.array) -> mx.array:
        # x: (B, T, C); MLX conv1d is channels-last: out (B, T', C), bias over C
        xc = mx.pad(x, [(0, 0), (15, 15), (0, 0)])
        y = mx.conv1d(xc, self.conv_pos_0_w, groups=self.groups) + self.conv_pos_0_b[None, None, :]
        y = nn_mish(y)
        yc = mx.pad(y, [(0, 0), (15, 15), (0, 0)])
        y = mx.conv1d(yc, self.conv_pos_1_w, groups=self.groups) + self.conv_pos_1_b[None, None, :]
        return nn_mish(y)


def nn_mish(x):
    return x * mx.tanh(mx.log1p(mx.exp(mx.minimum(x, mx.array(30.0, x.dtype)))))


class DiT(nn.Module):
    def __init__(self, *, dim, depth=8, heads=8, dim_head=64, dropout=0.1, ff_mult=4,
                 mel_dim=100, text_dim=None, conv_layers=0):
        super().__init__()
        self.dim = dim
        self.depth = depth
        text_dim = text_dim if text_dim is not None else mel_dim

        self.time_embed = TimestepEmbedding(dim)
        self.text_embed = TextEmbedding(text_dim, conv_layers=conv_layers)
        self.input_embed = InputEmbedding(mel_dim, text_dim, dim)
        self.heads = heads
        self.dim_head = dim_head

        self.transformer_blocks = [
            DiTBlock(dim, heads, dim_head, ff_mult=ff_mult, dropout=dropout) for _ in range(depth)
        ]

        self.norm_out = AdaLayerNormZero_Final(dim)
        self.proj_out_w = mx.zeros((mel_dim, dim))
        self.proj_out_b = mx.zeros((mel_dim,))
        self._timestep_cache = {}

    def prepare_timestep_cache(self, steps: int, batch: int, state_dtype, stream_dtype):
        """V5 time modulation is independent of the chunk and CFG branch."""
        key = (steps, batch, state_dtype, stream_dtype)
        if key not in self._timestep_cache:
            entries = []
            for index in range(steps):
                time = mx.full((batch,), index * (1.0 / steps), dtype=state_dtype)
                t = self.time_embed(time.astype(mx.float32)).astype(stream_dtype)
                activation = nn.silu(t)
                # Retain the per-step, per-layer GEMV shape and rounding order.
                mods = tuple((activation.astype(b.attn_norm.linear_w.dtype)
                              @ b.attn_norm.linear_w.T + b.attn_norm.linear_b).astype(stream_dtype)
                             for b in self.transformer_blocks)
                final = (activation.astype(self.norm_out.linear_w.dtype)
                         @ self.norm_out.linear_w.T + self.norm_out.linear_b).astype(stream_dtype)
                entries.append({"blocks": mods, "final": final})
            mx.eval(entries)
            self._timestep_cache[key] = entries
        return self._timestep_cache[key]

    def _rope(self, seq_len: int, dtype) -> mx.array:
        # Raw angles (T, dim_head/2) cached per seq_len, fp32 ALWAYS: fp16
        # angles at long T quantize coarsely and corrupt cos/sin. `dtype`
        # is call-site compatibility only; cast happens in apply_rope.
        cache = getattr(self, "_rope_cache", None)
        if cache is None or cache.shape[0] < seq_len:
            half = self.dim_head // 2
            inv_freq = 1.0 / (10000.0 ** (mx.arange(0, half, dtype=mx.float32) / half))
            t = mx.arange(max(seq_len, 4096), dtype=mx.float32)
            cache = t[:, None] * inv_freq[None, :]
            self._rope_cache = cache
        return cache[:seq_len]

    def prepare_static_cache(self, cond0: mx.array, text0: mx.array):
        """Precompute text embedding, static input projection and rope (v5 path).

        Built ONCE per chunk, so the conditioner runs fp32 (upcast inputs):
        fp16 conditioning costs ~2.6e-3 velocity error at step 0 vs ~1e-4 fp32
        (probe: .tmp/task1_dtype_probe2.py), which would eat most of the 2e-2
        parity gate. The 22 transformer blocks still run in the weight dtype
        (fp16) — that's where the GEMM time goes.
        """
        text = mx.transpose(text0, (0, 2, 1)).astype(mx.float32)
        cond = mx.transpose(cond0, (0, 2, 1)).astype(mx.float32)
        seq_len = cond.shape[1]
        text_embed = self.text_embed(text, seq_len)
        mel_dim = cond.shape[-1]
        static = (mx.concatenate([cond, text_embed], axis=-1) @ self.input_embed.proj_w.astype(mx.float32)[:, mel_dim:].T
                  + self.input_embed.proj_b.astype(mx.float32))
        negative_static = (mx.concatenate([mx.zeros_like(cond), text_embed], axis=-1)
                           @ self.input_embed.proj_w.astype(mx.float32)[:, mel_dim:].T + self.input_embed.proj_b.astype(mx.float32))
        return {"condition": static, "negative_condition": negative_static, "rope": self._rope(seq_len, static.dtype)}

    def __call__(self, x0, static_cache, timestep_cache, drop_audio_cond=False):
        """x0: (B, C, T) flow state; static_cache from prepare_static_cache, timestep_cache: this step's entry of
        prepare_timestep_cache. Returns the velocity (B, T, C)."""
        x = mx.transpose(x0, (0, 2, 1))
        static = static_cache["negative_condition"] if drop_audio_cond else static_cache["condition"]
        x = x @ self.input_embed.proj_w[:, : x.shape[-1]].T + static
        x = self.input_embed._conv_pos(x) + x
        rope = static_cache["rope"]
        for block, mods in zip(self.transformer_blocks, timestep_cache["blocks"]):
            x = block(x, mods, rope)
        x = self.norm_out(x, timestep_cache["final"])
        return x @ self.proj_out_w.T + self.proj_out_b


def load_dit_params(dit: DiT, arrays: dict, depth: int, text_blocks: int):
    """Map converted safetensors arrays onto the DiT structures."""
    dit._timestep_cache.clear()
    ge = arrays.get
    dit.time_embed.time_mlp_0_w = ge("dit.time_embed.0.w")
    dit.time_embed.time_mlp_0_b = ge("dit.time_embed.0.b")
    dit.time_embed.time_mlp_2_w = ge("dit.time_embed.2.w")
    dit.time_embed.time_mlp_2_b = ge("dit.time_embed.2.b")
    for i in range(text_blocks):
        blk = dit.text_embed.text_blocks[i]
        blk.dw = ge(f"dit.text.{i}.dw")
        blk.dw_b = ge(f"dit.text.{i}.dw_b")
        blk.norm_w = ge(f"dit.text.{i}.norm_w")
        blk.norm_b = ge(f"dit.text.{i}.norm_b")
        blk.pwconv1_w = ge(f"dit.text.{i}.pw1.w")
        blk.pwconv1_b = ge(f"dit.text.{i}.pw1.b")
        blk.pwconv2_w = ge(f"dit.text.{i}.pw2.w")
        blk.pwconv2_b = ge(f"dit.text.{i}.pw2.b")
        blk.grn_gamma = ge(f"dit.text.{i}.grn.gamma")
        blk.grn_beta = ge(f"dit.text.{i}.grn.beta")
    ie = dit.input_embed
    ie.proj_w = ge("dit.in.proj.w")
    ie.proj_b = ge("dit.in.proj.b")
    ie.conv_pos_0_w = ge("dit.in.conv_pos_0.w")
    ie.conv_pos_0_b = ge("dit.in.conv_pos_0.b")
    ie.conv_pos_1_w = ge("dit.in.conv_pos_1.w")
    ie.conv_pos_1_b = ge("dit.in.conv_pos_1.b")
    for i in range(depth):
        blk = dit.transformer_blocks[i]
        blk.attn_norm.linear_w = ge(f"dit.blocks.{i}.attn_norm.w")
        blk.attn_norm.linear_b = ge(f"dit.blocks.{i}.attn_norm.b")
        blk.attn.to_q_w = ge(f"dit.blocks.{i}.attn.to_q.w")
        blk.attn.to_q_b = ge(f"dit.blocks.{i}.attn.to_q.b")
        blk.attn.to_k_w = ge(f"dit.blocks.{i}.attn.to_k.w")
        blk.attn.to_k_b = ge(f"dit.blocks.{i}.attn.to_k.b")
        blk.attn.to_v_w = ge(f"dit.blocks.{i}.attn.to_v.w")
        blk.attn.to_v_b = ge(f"dit.blocks.{i}.attn.to_v.b")
        blk.attn.to_out_0_w = ge(f"dit.blocks.{i}.attn.to_out.w")
        blk.attn.to_out_0_b = ge(f"dit.blocks.{i}.attn.to_out.b")
        blk.ff.ff_0_0_w = ge(f"dit.blocks.{i}.ff.0.w")
        blk.ff.ff_0_0_b = ge(f"dit.blocks.{i}.ff.0.b")
        blk.ff.ff_2_w = ge(f"dit.blocks.{i}.ff.2.w")
        blk.ff.ff_2_b = ge(f"dit.blocks.{i}.ff.2.b")
        # task-12: stale packs after a weight reload would silently reuse the
        # old Q/K/V parameters; drop them so the next call rebuilds.
        blk.attn._qkv_w_cache = None
    dit.norm_out.linear_w = ge("dit.norm_out.w")
    dit.norm_out.linear_b = ge("dit.norm_out.b")
    dit.proj_out_w = ge("dit.proj_out.w")
    dit.proj_out_b = ge("dit.proj_out.b")
