"""chinese-hubert-base over the arrays of gsv.cpp's gsv-hubert-*.gguf."""

import math

import mlx.core as mx
import mlx.nn as nn


def attention(x, w, heads):
    """Self-attention of x (B, T, C) with the q, k and v projections of w, before the output projection."""
    b, t, d = x.shape
    q, k, v = ((x @ w[p + "_w"].T + w[p + "_b"]).reshape(b, t, heads, -1).transpose(0, 2, 1, 3) for p in "qkv")
    out = mx.fast.scaled_dot_product_attention(q, k, v, scale=1.0 / math.sqrt(d // heads))
    return out.transpose(0, 2, 1, 3).reshape(b, t, d)


class HubertModel:
    def __init__(self, arrays, meta):
        self.heads, self.eps, self.strides = meta["hubert.head"], meta["hubert.layer_norm_eps"], meta["hubert.conv_stride"]
        self.w = {k.removeprefix("hubert."): a for k, a in arrays.items()}
        self.layers = [{k.removeprefix(f"layer.{i}."): a for k, a in self.w.items() if k.startswith(f"layer.{i}.")}
                       for i in range(meta["hubert.n_layer"])]

    def _norm(self, x, w, name):
        return mx.fast.layer_norm(x, w[name + "_w"], w[name + "_b"], self.eps)

    def __call__(self, wav):
        """16 kHz wav (B, T) -> last hidden state (B, T / 320, 768)."""
        w, x = self.w, wav[:, :, None]
        for i, stride in enumerate(self.strides):
            x = mx.conv1d(x, w[f"feat_conv.{i}.w"], stride=stride)
            if i == 0:  # group norm, one channel a group
                x = (x - x.mean(axis=1, keepdims=True)) / mx.sqrt(x.var(axis=1, keepdims=True) + 1e-5)
                x = x * w["feat_conv.0.norm_w"] + w["feat_conv.0.norm_b"]
            x = nn.gelu(x)
        x = self._norm(x, w, "feat_proj.norm") @ w["feat_proj.w"].T + w["feat_proj.b"]
        # The even kernel gives one frame too many; the last is dropped, as in torch.
        x = x + nn.gelu(mx.conv1d(x, w["pos_conv.w"], padding=64, groups=16)[:, :x.shape[1]] + w["pos_conv.b"])
        x = self._norm(x, w, "enc_norm")
        for w in self.layers:
            x = self._norm(x + attention(x, w, self.heads) @ w["out_w"].T + w["out_b"], w, "ln1")
            x = self._norm(x + (nn.gelu(x @ w["ffn1_w"].T + w["ffn1_b"]) @ w["ffn2_w"].T + w["ffn2_b"]), w, "ln2")
        return x
