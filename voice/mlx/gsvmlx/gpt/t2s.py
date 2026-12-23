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

    def weights(self, p: dict, i: int):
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

    def _mlp_residual(self, x: mx.array) -> mx.array:
        h = nn.relu(x @ self.linear1_w.T + self.linear1_b)
        return h @ self.linear2_w.T + self.linear2_b + x

    def _attn(self, x: mx.array, mask: mx.array):
        b, t, d = x.shape
        qkv = x @ self.qkv_w.T + self.qkv_b
        q, k, v = qkv[..., :d], qkv[..., d : 2 * d], qkv[..., 2 * d :]

        def split_heads(t4: mx.array) -> mx.array:
            return t4.reshape(b, t4.shape[1], self.num_heads, self.head_dim).transpose(0, 2, 1, 3)

        out = mx.fast.scaled_dot_product_attention(
            split_heads(q), split_heads(k), split_heads(v), scale=1.0 / math.sqrt(self.head_dim), mask=mask)
        out = out.transpose(0, 2, 1, 3).reshape(b, t, d)
        return out @ self.out_w.T + self.out_b, k, v

    def run(self, x: mx.array, mask: mx.array):
        """The prefill pass over the whole prompt: (x, keys, values) of this block."""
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
