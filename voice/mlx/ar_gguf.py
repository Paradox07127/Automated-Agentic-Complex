"""A character package's AR (gsv.cpp ar.gguf, F32 + Q8_0) as the vendored MLX Text2SemanticDecoder, in memory."""
import gguf
import mlx.core as mx
import numpy as np

from gsvmlx.gpt.t2s import Text2SemanticDecoder

_TOP = {"ar.text_emb": "ar_text_embedding", "ar.audio_emb": "ar_audio_embedding", "ar.bert_proj": "bert_proj.weight",
        "ar.bert_proj_b": "bert_proj.bias", "ar.text_pe_alpha": "ar_text_position.alpha",
        "ar.audio_pe_alpha": "ar_audio_position.alpha", "ar.predict": "ar_predict_layer.weight"}
_BLOCK = {"qkv_w": "qkv_w", "qkv_b": "qkv_b", "out_w": "out_w", "out_b": "out_b", "norm1_w": "norm1.g",
          "norm1_b": "norm1.b", "ffn1_w": "mlp1.w", "ffn1_b": "mlp1.b", "ffn2_w": "mlp2.w", "ffn2_b": "mlp2.b",
          "norm2_w": "norm2.g", "norm2_b": "norm2.b"}


def _name(gguf_name):
    if gguf_name in _TOP:
        return _TOP[gguf_name]
    block, field = gguf_name.removeprefix("transformer.block").split(".")
    return f"block.{block}.{_BLOCK[field]}"


def load_ar(path, dtype=mx.float16):
    """The decoder for the ar.gguf at path, weights dequantized to dtype (the layout baicai's s1 export uses)."""
    reader = gguf.GGUFReader(path)
    meta = {f.name: f.parts[f.data[0]][0] for f in reader.fields.values() if f.name.startswith("ar.")}
    params = {}
    for t in reader.tensors:
        # GGUF lists dims innermost first; the dequantized numpy array is already (out, in) like torch.
        a = gguf.quants.dequantize(t.data, t.tensor_type).reshape([int(d) for d in reversed(t.shape)])
        params[_name(t.name)] = mx.array(np.ascontiguousarray(a, np.float32)).astype(dtype)
    d = int(meta["ar.hidden_dim"])
    config = {"model": {"hidden_dim": d, "embedding_dim": d, "head": int(meta["ar.head"]),
                        "n_layer": int(meta["ar.n_layer"]), "vocab_size": int(meta["ar.vocab_size"]),
                        "phoneme_vocab_size": int(meta["ar.phoneme_vocab_size"]), "EOS": int(meta["ar.eos"])},
              "data": {"max_sec": 54}}  # the s1 configs' max_sec; sets the default early stop (50 * max_sec)
    gpt = Text2SemanticDecoder(config).load(params)
    mx.eval(params)
    return gpt
