"""gsv.cpp's base model (the GGUFs agentd downloads for gsv_server, agent/agentd/voice/gsv_base_manifest.json) as the vendored
MLX BERT, HuBERT, SoVITS v5turbo and vocoder, in fp16."""
import re

import gguf
import mlx.core as mx
import numpy as np

from gsvmlx.sovits.models import Generator, SynthesizerTrnV3
from gsvmlx.text.bert import BertModel
from gsvmlx.text.hubert import HubertModel


def _read(path):
    """({name: array mapped from the file in its stored dtype, outermost axis first}, {metadata key: value}) of one
    GGUF. The arrays are read-only views of the file."""
    reader = gguf.GGUFReader(path)
    arrays = {t.name: t.data.reshape([int(d) for d in reversed(t.shape)])
              for t in reader.tensors}  # GGUF lists dims innermost first
    return arrays, {f.name: f.contents() for f in reader.fields.values()}


def _mx(a):
    return mx.array(np.ascontiguousarray(a)).astype(mx.float16)


def _filled(model, arrays):
    model.load_weights([(name, _mx(a)) for name, a in arrays.items()])
    mx.eval(model.parameters())
    return model


def load_hubert(path):
    src, meta = _read(path)
    # Convolutions: (kernel, in, out) -> MLX (out, kernel, in)
    return HubertModel({name: _mx(a.transpose(2, 0, 1) if a.ndim == 3 else a) for name, a in src.items()}, meta)


def load_bert(path):
    src, meta = _read(path)
    return BertModel({name: _mx(a) for name, a in src.items()}, meta)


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


def load_vocoder(path):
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
    return _filled(Generator(meta["gsv.voc.mel"], src["voc.conv_pre.weight"].shape[0], rates, meta["gsv.voc.ups_k"],
                             [src[f"voc.resblocks.{j}.convs1.0.weight"].shape[2] for j in range(3)]), out)


def load_sovits(cond, dit, refcode):
    src, meta = {}, {}
    for path in (cond, dit, refcode):
        a, m = _read(path)
        src.update(a)
        meta.update(m)
    out = {}
    for name, a in src.items():
        # gsv.cpp's own copies and buffers, and training's outputs
        if re.match(r"refcode\.|enc_p\.proj\.|linear_mel\.|dit\.rotary_embed\.|dit\.text_embed\.freqs_cis", name):
            continue
        name = re.sub(r"^(ref_enc\.(spectral\.\d|temporal\.\d\.conv1|fc))\.(fc|conv)\.", r"\1.", name).replace("weight_w", "weight")
        if ".conv_pos_embed." in name and name.endswith(".weight"):
            g, ocg, rows = a.shape  # (groups, out/groups, in/groups * kernel), convert_dit.py split_conv_pos
            k = meta["dit.conv_pos_kernel"]
            a = a.reshape(g * ocg, rows // k, k).transpose(0, 2, 1)
        elif name.endswith(".dwconv.weight"):
            a = a.T[:, :, None]  # depthwise (kernel, channels) -> (channels, kernel, 1)
        elif ".grn." in name:
            a = a.reshape(-1)
        elif ".emb_rel_" in name:
            a = a[None]
        elif a.ndim == 3:
            a = a.transpose(0, 2, 1)  # torch (out, in, kernel) -> MLX (out, kernel, in)
        out[name] = a
    return _filled(SynthesizerTrnV3(meta["cond.hidden"], src["ref_enc.fc.fc.weight"].shape[0], meta["dit.depth"],
                                    meta["dit.conv_layers"]), out)
