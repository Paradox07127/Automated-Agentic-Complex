"""chinese-roberta-wwm-ext-large up to the layer GPT-SoVITS reads, over the arrays of gsv.cpp's gsv-bert-*.gguf."""

import mlx.core as mx
import mlx.nn as nn
import numpy as np

from .hubert import attention


class BertModel:
    def __init__(self, arrays, meta):
        self.heads, self.eps = meta["bert.head"], meta["bert.ln_eps"]
        self.w = arrays
        self.layers = []
        for i in range(meta["bert.layers_used"]):
            w = {k.removeprefix(f"bert.l{i}."): a for k, a in arrays.items() if k.startswith(f"bert.l{i}.")}
            for kind in "wb":
                w["q_" + kind], w["k_" + kind], w["v_" + kind] = mx.split(w["qkv_" + kind], 3)
            self.layers.append(w)

    def _norm(self, x, w, name):
        return mx.fast.layer_norm(x, w[name + "_w"], w[name + "_b"], self.eps)

    def get_bert_feature(self, input_ids, word2ph):
        """[1024, phones]: the last layer's state of each token of input_ids (1, T) but [CLS] and [SEP], for its word2ph phones."""
        w = self.w
        x = w["bert.word_emb"][input_ids] + w["bert.pos_emb"][:input_ids.shape[1]][None] + w["bert.type_emb"][0]
        x = self._norm(x, w, "bert.emb_ln")
        for w in self.layers:
            x = self._norm(attention(x, w, self.heads) @ w["attn_out_w"].T + w["attn_out_b"] + x, w, "attn_ln")
            h = nn.gelu(x @ w["ff1_w"].T + w["ff1_b"])
            x = self._norm(h @ w["ff2_w"].T + w["ff2_b"] + x, w, "out_ln")
        return x[0][1:-1][mx.array(np.repeat(np.arange(len(word2ph)), word2ph))].T
