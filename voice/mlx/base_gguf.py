"""gsv.cpp's base model (the GGUFs agentd downloads for gsv_server, agent/agentd/voice/gsv_base_manifest.json) as the
arrays and configs of the vendored MLX BERT, HuBERT, SoVITS v5turbo and vocoder, under the names and layouts their
loaders read."""
import re

import gguf
import mlx.core as mx
import numpy as np


def _read(path):
    """({name: array mapped from the file in its stored dtype, outermost axis first}, {metadata key: value}) of one
    GGUF. The arrays are read-only views of the file."""
    reader = gguf.GGUFReader(path)
    arrays = {t.name: t.data.reshape([int(d) for d in reversed(t.shape)])
              for t in reader.tensors}  # GGUF lists dims innermost first
    return arrays, {f.name: f.contents() for f in reader.fields.values()}


def _rename(rules, name):
    for pattern, target in rules:
        m = re.fullmatch(pattern, name)
        if m:
            return m.expand(target) if target is not None else None
    raise KeyError(name)


def _mx(arrays, dtype):
    return {k: mx.array(np.ascontiguousarray(v)).astype(dtype) for k, v in arrays.items()}


_HUBERT = [
    (r"hubert\.feat_conv\.(\d+)\.w", r"feature_extractor.conv_layers.\1.conv.weight"),
    (r"hubert\.feat_conv\.(\d+)\.norm_w", r"feature_extractor.conv_layers.\1.layer_norm.weight"),
    (r"hubert\.feat_conv\.(\d+)\.norm_b", r"feature_extractor.conv_layers.\1.layer_norm.bias"),
    (r"hubert\.feat_proj\.norm_w", "feature_projection.layer_norm.weight"),
    (r"hubert\.feat_proj\.norm_b", "feature_projection.layer_norm.bias"),
    (r"hubert\.feat_proj\.w", "feature_projection.projection.weight"),
    (r"hubert\.feat_proj\.b", "feature_projection.projection.bias"),
    (r"hubert\.pos_conv\.w", "encoder.pos_conv_embed.conv.weight"),
    (r"hubert\.pos_conv\.b", "encoder.pos_conv_embed.conv.bias"),
    (r"hubert\.enc_norm_w", "encoder.layer_norm.weight"),
    (r"hubert\.enc_norm_b", "encoder.layer_norm.bias"),
    (r"hubert\.layer\.(\d+)\.([qkv])_w", r"encoder.layers.\1.attention.\2_proj.weight"),
    (r"hubert\.layer\.(\d+)\.([qkv])_b", r"encoder.layers.\1.attention.\2_proj.bias"),
    (r"hubert\.layer\.(\d+)\.out_w", r"encoder.layers.\1.attention.out_proj.weight"),
    (r"hubert\.layer\.(\d+)\.out_b", r"encoder.layers.\1.attention.out_proj.bias"),
    (r"hubert\.layer\.(\d+)\.ln1_w", r"encoder.layers.\1.layer_norm.weight"),
    (r"hubert\.layer\.(\d+)\.ln1_b", r"encoder.layers.\1.layer_norm.bias"),
    (r"hubert\.layer\.(\d+)\.ln2_w", r"encoder.layers.\1.final_layer_norm.weight"),
    (r"hubert\.layer\.(\d+)\.ln2_b", r"encoder.layers.\1.final_layer_norm.bias"),
    (r"hubert\.layer\.(\d+)\.ffn1_w", r"encoder.layers.\1.feed_forward.intermediate_dense.weight"),
    (r"hubert\.layer\.(\d+)\.ffn1_b", r"encoder.layers.\1.feed_forward.intermediate_dense.bias"),
    (r"hubert\.layer\.(\d+)\.ffn2_w", r"encoder.layers.\1.feed_forward.output_dense.weight"),
    (r"hubert\.layer\.(\d+)\.ffn2_b", r"encoder.layers.\1.feed_forward.output_dense.bias"),
]


def load_hubert(path, dtype=mx.float16):
    """(arrays, config) for gsvmlx's HubertModel from gsv-hubert-*.gguf."""
    src, meta = _read(path)
    out = {}
    for name, a in src.items():
        if name.startswith("hubert.feat_conv.") and name.endswith(".w"):
            a = a.transpose(2, 0, 1)  # (kernel, in, out) -> MLX (out, kernel, in)
        elif name == "hubert.pos_conv.w":
            a = a.transpose(2, 1, 0)  # -> torch (out, in/groups, kernel), which HubertModel transposes itself
        out[_rename(_HUBERT, name)] = a
    n_conv = meta["hubert.n_feat_conv"]
    config = {"hidden_size": meta["hubert.hidden_dim"], "num_attention_heads": meta["hubert.head"],
              "num_hidden_layers": meta["hubert.n_layer"], "layer_norm_eps": meta["hubert.layer_norm_eps"],
              "intermediate_size": src["hubert.layer.0.ffn1_w"].shape[0],
              "conv_dim": [src[f"hubert.feat_conv.{i}.w"].shape[2] for i in range(n_conv)],
              "conv_kernel": meta["hubert.conv_kernel"], "conv_stride": meta["hubert.conv_stride"]}
    return _mx(out, dtype), config


_L, _E = r"bert\.l(\d+)\.", r"bert.encoder.layer.\1."
_BERT = [
    (r"bert\.word_emb", "bert.embeddings.word_embeddings.weight"),
    (r"bert\.pos_emb", "bert.embeddings.position_embeddings.weight"),
    (r"bert\.type_emb", "bert.embeddings.token_type_embeddings.weight"),
    (r"bert\.emb_ln_w", "bert.embeddings.LayerNorm.weight"),
    (r"bert\.emb_ln_b", "bert.embeddings.LayerNorm.bias"),
    (_L + "qkv_([wb])", _E + r"attention.self.qkv_\2"),
    (_L + "attn_out_w", _E + "attention.output.dense.weight"),
    (_L + "attn_out_b", _E + "attention.output.dense.bias"),
    (_L + "attn_ln_w", _E + "attention.output.LayerNorm.weight"),
    (_L + "attn_ln_b", _E + "attention.output.LayerNorm.bias"),
    (_L + "ff1_w", _E + "intermediate.dense.weight"),
    (_L + "ff1_b", _E + "intermediate.dense.bias"),
    (_L + "ff2_w", _E + "output.dense.weight"),
    (_L + "ff2_b", _E + "output.dense.bias"),
    (_L + "out_ln_w", _E + "output.LayerNorm.weight"),
    (_L + "out_ln_b", _E + "output.LayerNorm.bias"),
]


def load_bert(path, dtype=mx.float16):
    """(arrays, config) for gsvmlx's BertModel from gsv-bert-*.gguf: only the bert.layers_used layers, so the model's
    last hidden state is the one GPT-SoVITS takes (hidden_states[-3] of 24)."""
    src, meta = _read(path)
    used = meta["bert.layers_used"]
    out = {}
    for name, a in src.items():
        m = re.match(r"bert\.l(\d+)\.", name)
        if m and int(m.group(1)) >= used:
            continue
        target = _rename(_BERT, name)
        if ".qkv_" in target:  # fused (3 * hidden, ...) rows: query, key, value
            kind = "weight" if target.endswith("_w") else "bias"
            for part, piece in zip(("query", "key", "value"), np.split(a, 3)):
                out[target.replace(target.rsplit(".", 1)[1], f"{part}.{kind}")] = piece
        else:
            out[target] = a
    config = {"hidden_size": meta["bert.hidden"], "num_attention_heads": meta["bert.head"],
              "intermediate_size": meta["bert.inter"], "layer_norm_eps": meta["bert.ln_eps"],
              "num_hidden_layers": used}
    return _mx(out, dtype), config


def _ups_weight(a, stride):
    """MLX ConvTranspose1d weight (out, kernel, in) from gsv.cpp's sub-pixel form of it (export_vocoder_gguf.py
    upsub): a[r * out + o, i, m] = w[i, o, (1 - m) * stride + r + pad] of the torch weight w (in, out, 2 * stride)."""
    cs, cin, taps = a.shape
    cout, k = cs // stride, 2 * stride
    w = np.zeros((cin, cout, k), np.float32)
    for m in range(taps):
        for r in range(stride):
            kk = (1 - m) * stride + r + stride // 2
            if 0 <= kk < k:
                w[:, :, kk] = a[r * cout:(r + 1) * cout, :, m].T
    return w.transpose(1, 2, 0)


def load_vocoder(path, dtype=mx.float16):
    """(arrays, config) for gsvmlx's v4/v5 Generator from gsv-vocoder-*.gguf."""
    src, meta = _read(path)
    rates = meta["gsv.voc.ups"]
    out = {}
    for name, a in src.items():
        name = name.removeprefix("voc.")
        m = re.fullmatch(r"upsub\.(\d+)\.(weight|bias)", name)
        if m:
            i = int(m.group(1))
            name = f"ups.{i}.{m.group(2)}"
            a = _ups_weight(a, rates[i]) if m.group(2) == "weight" else a[:a.shape[0] // rates[i]]  # bias tiled per phase
        elif a.ndim == 3:
            a = a.transpose(0, 2, 1)  # torch (out, in, kernel) -> MLX (out, kernel, in)
        out[name] = a
    config = {"initial_channel": meta["gsv.voc.mel"], "resblock": "1",
              "resblock_kernel_sizes": [src[f"voc.resblocks.{j}.convs1.0.weight"].shape[2] for j in range(3)],
              "resblock_dilation_sizes": [[1, 3, 5]] * 3, "upsample_rates": rates,
              "upsample_initial_channel": src["voc.conv_pre.weight"].shape[0],
              "upsample_kernel_sizes": meta["gsv.voc.ups_k"], "gin_channels": 0}
    return _mx(out, dtype), config


_ENC = r"enc_p\.encoder(\d|_ssl|_text)\."
_SOVITS = [
    (r"refcode\..+|dit\.rotary_embed\.inv_freq|dit\.text_embed\.freqs_cis", None),  # gsv.cpp's own copies and buffers
    (r"rvq\.codebook", "quantizer.codebook"),
    (r"wns1\.enc\.cond_layer\.weight_w", "wns1.cond"),
    (r"wns1\.enc\.cond_layer\.bias", "wns1.cond.b"),
    (r"wns1\.enc\.in_layers\.(\d+)\.weight_w", r"wns1.in.\1"),
    (r"wns1\.enc\.in_layers\.(\d+)\.bias", r"wns1.in.\1.b"),
    (r"wns1\.enc\.res_skip_layers\.(\d+)\.weight_w", r"wns1.skip.\1"),
    (r"wns1\.enc\.res_skip_layers\.(\d+)\.bias", r"wns1.skip.\1.b"),
    (r"ref_enc\.spectral\.(\d+)\.fc\.(weight|bias)", r"ref_enc.spectral.\1.\2"),
    (r"ref_enc\.temporal\.(\d+)\.conv(\d)\.conv\.weight", r"ref_enc.temporal.\1.w\2"),
    (r"ref_enc\.temporal\.(\d+)\.conv(\d)\.conv\.bias", r"ref_enc.temporal.\1.b\2"),
    (r"ref_enc\.slf_attn\.(\w+)\.weight", r"ref_enc.slf_attn.\1"),
    (r"ref_enc\.slf_attn\.(\w+)\.bias", r"ref_enc.slf_attn.\1.b"),
    (r"ref_enc\.fc\.fc\.weight", "ref_enc.fc"),
    (r"ref_enc\.fc\.fc\.bias", "ref_enc.fc.b"),
    (r"enc_p\.text_embedding\.weight", "enc_p.text_embedding"),
    (_ENC + r"attn_layers\.(\d+)\.(.+)", r"enc_p.enc\1.\2.attn.\3"),
    (_ENC + r"ffn_layers\.(\d+)\.conv_(\d)\.(weight|bias)", r"enc_p.enc\1.\2.ffn.conv\3.\4"),
    (_ENC + r"norm_layers_(\d)\.(\d+)\.gamma", r"enc_p.enc\1.\3.norm\2"),
    (_ENC + r"norm_layers_(\d)\.(\d+)\.beta", r"enc_p.enc\1.\3.norm\2.b"),
    (r"enc_p\.mrte\.cross_attention\.(.+)", r"enc_p.mrte.cross_attn.\1"),
    (r"dit\.transformer_blocks\.(\d+)\.attn\.(to_[qkv])\.(w|b)\w+", r"dit.blocks.\1.attn.\2.\3"),
    (r"dit\.transformer_blocks\.(\d+)\.attn\.to_out\.0\.(w|b)\w+", r"dit.blocks.\1.attn.to_out.\2"),
    (r"dit\.transformer_blocks\.(\d+)\.attn_norm\.linear\.(w|b)\w+", r"dit.blocks.\1.attn_norm.\2"),
    (r"dit\.transformer_blocks\.(\d+)\.ff\.ff\.(\d)(?:\.0)?\.(w|b)\w+", r"dit.blocks.\1.ff.\2.\3"),
    (r"dit\.input_embed\.conv_pos_embed\.conv1d\.0\.(w|b)\w+", r"dit.in.conv_pos_0.\1"),
    (r"dit\.input_embed\.conv_pos_embed\.conv1d\.2\.(w|b)\w+", r"dit.in.conv_pos_1.\1"),
    (r"dit\.input_embed\.proj\.bias", "dit.in.proj.b"),
    (r"dit\.(norm_out)\.linear\.(w|b)\w+", r"dit.\1.\2"),
    (r"dit\.(proj_out)\.(w|b)\w+", r"dit.\1.\2"),
    (r"dit\.time_embed\.time_mlp\.(\d)\.(w|b)\w+", r"dit.time_embed.\1.\2"),
    (r"dit\.text_embed\.text_blocks\.(\d+)\.dwconv\.weight", r"dit.text.\1.dw"),
    (r"dit\.text_embed\.text_blocks\.(\d+)\.dwconv\.bias", r"dit.text.\1.dw_b"),
    (r"dit\.text_embed\.text_blocks\.(\d+)\.grn\.(gamma|beta)", r"dit.text.\1.grn.\2"),
    (r"dit\.text_embed\.text_blocks\.(\d+)\.norm\.(w|b)\w+", r"dit.text.\1.norm_\2"),
    (r"dit\.text_embed\.text_blocks\.(\d+)\.pwconv(\d)\.(w|b)\w+", r"dit.text.\1.pw\2.\3"),
    (r"(.+)", r"\1"),
]


def load_sovits(cond, dit, refcode, dtype=mx.float16):
    """(arrays, meta) for gsvmlx's v5turbo SynthesizerTrnV3 from gsv-cond-*, gsv-dit-* and gsv-refcode-*.gguf."""
    src, meta = {}, {}
    for path in (cond, dit, refcode):
        a, m = _read(path)
        src.update(a)
        meta.update(m)
    out = {"dit.in.proj.w": np.concatenate([src.pop("dit.input_embed.proj.weight_mel"),
                                            src.pop("dit.input_embed.proj.weight_ctx")], axis=1)}
    for name, a in src.items():
        target = _rename(_SOVITS, name)
        if target is None:
            continue
        if target.startswith("dit.in.conv_pos_") and target.endswith(".w"):
            g, ocg, rows = a.shape  # (groups, out/groups, in/groups * kernel), convert_dit.py split_conv_pos
            k = meta["dit.conv_pos_kernel"]
            a = a.reshape(g * ocg, rows // k, k).transpose(0, 2, 1)
        elif target.endswith(".dw"):
            a = a.T[:, :, None]  # depthwise (kernel, channels) -> (channels, kernel, 1)
        elif ".grn." in target:
            a = a.reshape(-1)
        elif ".emb_rel_" in target:
            a = a[None]
        elif a.ndim == 3:
            a = a.transpose(0, 2, 1)  # torch (out, in, kernel) -> MLX (out, kernel, in)
        out[target] = a
    hidden = meta["cond.hidden"]
    hps = {"inter_channels": hidden, "hidden_channels": hidden, "gin_channels": src["ref_enc.fc.fc.weight"].shape[0],
           "semantic_frame_rate": f"{meta['cond.semantic_frame_rate_hz']}hz"}
    return _mx(out, dtype), {"model_hps": hps, "dit": {"depth": meta["dit.depth"], "text_blocks": meta["dit.conv_layers"]}}
