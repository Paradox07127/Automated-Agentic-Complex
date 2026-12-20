"""AR GPT t2s transformer (s1v3.ckpt / s1bert25hz ckpts): weights, embeddings and the prefill pass. Pure MLX, batch=1.

Checkpoint architecture (AR/models/t2s_model.py Text2SemanticDecoder, norm_first=False):
- POST-norm transformer: x = norm1(x + attn); x = norm2(x + mlp(relu))
- plain LayerNorm (no adaptive conditioning)
- packed in_proj qkv, learned sine positional embeddings with learned alpha scale
- decoding past the prefill is ar_fast.FastAR.
"""

from __future__ import annotations

import math

import mlx.core as mx
import mlx.nn as nn

from .mixed_gemv import _launch as launch_mixed_gemv, supports as supports_mixed_gemv


class SinePositionalEmbedding:
    """AR/modules/embedding.py SinePositionalEmbedding (scale=False, alpha=True)."""

    def __init__(self, embedding_dim: int):
        self.embedding_dim = embedding_dim
        self.x_scale = 1.0
        self.alpha = mx.ones((1,))
        position = mx.arange(0, 4096, dtype=mx.float32)[:, None]
        div_term = mx.exp(mx.arange(0, embedding_dim, 2, dtype=mx.float32)
                          * -(math.log(10000.0) / embedding_dim))
        pe = mx.zeros((4096, embedding_dim))
        pe[:, 0::2] = mx.sin(position * div_term)
        pe[:, 1::2] = mx.cos(position * div_term)
        self.pe = pe[None]

    def full(self, x: mx.array) -> mx.array:
        return x * self.x_scale + self.alpha * self.pe[:, : x.shape[1]].astype(x.dtype)


class T2SBlock:
    def __init__(self, num_heads: int, hidden_dim: int):
        self.num_heads = num_heads
        self.hidden_dim = hidden_dim
        self.head_dim = hidden_dim // num_heads
        self.norm_eps = 1e-5
        self._projection_cache = {}

    def weights(self, p: dict, i: int):
        self._projection_cache.clear()
        g = p.__getitem__
        pre = f"block.{i}."
        self.qkv_w = g(pre + "qkv_w")
        self.qkv_b = g(pre + "qkv_b")
        self.out_w = g(pre + "out_w")
        self.out_b = g(pre + "out_b")
        self.linear1_w = g(pre + "mlp1.w")
        self.linear1_b = g(pre + "mlp1.b")
        self.linear2_w = g(pre + "mlp2.w")
        self.linear2_b = g(pre + "mlp2.b")
        self.norm1_g = g(pre + "norm1.g")
        self.norm1_b = g(pre + "norm1.b")
        self.norm2_g = g(pre + "norm2.g")
        self.norm2_b = g(pre + "norm2.b")
        return self

    def _linear(self, x: mx.array, weight: str, bias: str, *,
                relu: bool = False, residual=None) -> mx.array:
        w, b = getattr(self, weight), getattr(self, bias)
        if supports_mixed_gemv(x, w, b, residual):
            return launch_mixed_gemv(x, w, b, relu=relu, residual=residual)
        dtype = mx.result_type(x.dtype, w.dtype)
        if w.dtype != dtype:
            key = (weight, dtype)
            if key not in self._projection_cache:
                # Mixed streams otherwise recast the full matrix at every token.
                self._projection_cache[key] = w.astype(dtype)
            w = self._projection_cache[key]
        out = x @ w.T + b
        if residual is not None:
            out = out + residual
        return nn.relu(out) if relu else out

    def _mlp_residual(self, x: mx.array) -> mx.array:
        h = self._linear(x, "linear1_w", "linear1_b", relu=True)
        return self._linear(h, "linear2_w", "linear2_b", residual=x)

    def _attn(self, x: mx.array, mask: mx.array):
        b, t, d = x.shape
        qkv = self._linear(x, "qkv_w", "qkv_b")
        q, k, v = qkv[..., :d], qkv[..., d : 2 * d], qkv[..., 2 * d :]

        def split_heads(t4: mx.array) -> mx.array:
            return t4.reshape(b, t4.shape[1], self.num_heads, self.head_dim).transpose(0, 2, 1, 3)

        out = mx.fast.scaled_dot_product_attention(
            split_heads(q), split_heads(k), split_heads(v), scale=1.0 / math.sqrt(self.head_dim), mask=mask)
        out = out.transpose(0, 2, 1, 3).reshape(b, t, d)
        out = self._linear(out, "out_w", "out_b")
        return out, k, v

    def run(self, x: mx.array, emb_cond, mask: mx.array, k_cache, v_cache, prefill: bool):
        """The prefill pass over the whole prompt: (x, keys, values) of this block. emb_cond, k_cache, v_cache and
        prefill are unused."""
        attn, k, v = self._attn(x, mask)
        # post-norm
        x = mx.fast.layer_norm(x + attn, self.norm1_g, self.norm1_b, self.norm_eps)
        x = mx.fast.layer_norm(self._mlp_residual(x), self.norm2_g, self.norm2_b, self.norm_eps)
        return x, k, v


class Text2SemanticDecoder:
    def __init__(self, config: dict):
        m = config["model"]
        self.model_dim = m["hidden_dim"]
        self.embedding_dim = m["embedding_dim"]
        self.num_head = m["head"]
        self.num_layers = m["n_layer"]
        self.vocab_size = m["vocab_size"]
        self.phoneme_vocab_size = m["phoneme_vocab_size"]
        self.EOS = m["EOS"]
        self.blocks = [T2SBlock(self.num_head, self.model_dim) for _ in range(self.num_layers)]
        self.ar_text_position = SinePositionalEmbedding(self.embedding_dim)
        self.ar_audio_position = SinePositionalEmbedding(self.embedding_dim)

    def load(self, params: dict):
        self.params = params
        for i, block in enumerate(self.blocks):
            block.weights(params, i)
        self.ar_text_embedding = params["ar_text_embedding"]
        self.ar_audio_embedding = params["ar_audio_embedding"]
        self.bert_proj_w = params["bert_proj.weight"]
        self.bert_proj_b = params["bert_proj.bias"]
        self.ar_text_position.alpha = params["ar_text_position.alpha"]
        self.ar_audio_position.alpha = params["ar_audio_position.alpha"]
        self.ar_predict_layer_w = params["ar_predict_layer.weight"]
        return self

    def _text_embed(self, phones: mx.array, bert_feature: mx.array) -> mx.array:
        x = self.ar_text_embedding[phones]
        x = x + (mx.transpose(bert_feature, (0, 2, 1)) @ self.bert_proj_w.T + self.bert_proj_b)
        return self.ar_text_position.full(x)
