"""The text encoder of the motion models: a small model that reads Chinese, Japanese and English as typed and gives the 4096-d
vector the LLM2Vec encoder they were trained with gives the English. It also says whether the act travels or turns.

Its directory holds config.json, encoder.json, tokenizer.json and model.safetensors. The layers are Llama's, without a mask: every
token sees the whole sentence. Matrices are in MLX's 8-bit affine quantization."""
import gc
import json
from pathlib import Path

import torch
import torch.nn.functional as F
from safetensors.torch import load_file
from tokenizers import Tokenizer

QUANTIZED = ('weight', 'scales', 'biases')
MATRICES = ('self_attn.q_proj', 'self_attn.k_proj', 'self_attn.v_proj', 'self_attn.o_proj',
            'mlp.gate_proj', 'mlp.up_proj', 'mlp.down_proj')
NORMS = ('input_layernorm', 'post_attention_layernorm')
HEADS = 'heads.'


def unpack(weight, scales, biases):
    """The float32 matrix: a uint32 of weight holds four values, the first in its lowest byte, and each of a row's scales and
    biases is for an equal share of its values."""
    values = weight.contiguous().view(torch.uint8).unflatten(-1, (scales.shape[-1], -1)).float()
    return (values*scales.float()[..., None]+biases.float()[..., None]).flatten(-2)


def rotated(x, cos, sin):
    a, b = x.chunk(2, -1)
    return torch.cat((a*cos-b*sin, b*cos+a*sin), -1)


class MultilingualEncoder:
    def __init__(self, directory, device):
        directory = Path(directory)
        config, settings = (json.loads((directory / name).read_text(encoding='utf-8')) for name in ('config.json', 'encoder.json'))
        self.device, self.prefix = device, settings['prefix']
        self.tokenizer = Tokenizer.from_file(str(directory / 'tokenizer.json'))
        self.attention_heads, self.eps = config['num_attention_heads'], config['rms_norm_eps']
        width = config['hidden_size'] // self.attention_heads
        self.frequencies = config['rope_parameters']['rope_theta'] ** (-torch.arange(0, width, 2, device=device) / width)
        weights = load_file(directory / 'model.safetensors')
        # Both stay on the CPU: a sentence reads a few rows of the table, and the heads take well under 1 ms there.
        self.table = [weights[f'embed_tokens.{part}'] for part in QUANTIZED]
        self.heads = {k.removeprefix(HEADS): v.float() for k, v in weights.items() if k.startswith(HEADS)}
        self.norm = weights['norm.weight'].float().to(device)
        self.layers = [{**{name: unpack(*(weights[f'layers.{i}.{name}.{part}'] for part in QUANTIZED)).half().to(device) for name in MATRICES},
                        **{name: weights[f'layers.{i}.{name}.weight'].float().to(device) for name in NORMS}}
                       for i in range(config['num_hidden_layers'])]

    def _normed(self, x, weight):
        """In float32: the squares are over what fp16 holds."""
        return F.rms_norm(x.float(), weight.shape, weight, self.eps)

    def _sentence(self, text):
        """The float32 unit vector of text's last token, on the CPU."""
        ids = self.tokenizer.encode(self.prefix + text).ids
        x = unpack(*(part[ids] for part in self.table)).half().to(self.device)
        angles = torch.arange(len(ids), device=self.device)[:, None]*self.frequencies
        cos, sin = angles.cos().half(), angles.sin().half()
        for layer in self.layers:
            h = self._normed(x, layer['input_layernorm']).half()
            q, k, v = (F.linear(h, layer[f'self_attn.{name}']).unflatten(-1, (self.attention_heads, -1)).transpose(0, 1)
                       for name in ('q_proj', 'k_proj', 'v_proj'))
            seen = F.scaled_dot_product_attention(rotated(q, cos, sin)[None], rotated(k, cos, sin)[None], v[None])[0]
            x = x+F.linear(seen.transpose(0, 1).flatten(-2), layer['self_attn.o_proj'])
            h = self._normed(x, layer['post_attention_layernorm']).half()
            x = x+F.linear(F.silu(F.linear(h, layer['mlp.gate_proj']))*F.linear(h, layer['mlp.up_proj']), layer['mlp.down_proj'])
        return F.normalize(self._normed(x[-1], self.norm).cpu(), dim=0)

    @torch.inference_mode()
    def embed(self, text):
        """(the float32 [4096] vector, (travels, turns)) of text."""
        def linear(x, name):
            return F.linear(x, self.heads[f'{name}.weight'], self.heads[f'{name}.bias'])
        z = self._sentence(text)
        vector = linear(z, 'linear')+linear(F.gelu(linear(z, 'residual.0')), 'residual.2')
        travels, turns = (linear(z, 'acts') > 0).tolist()
        return vector.numpy(), (travels, turns)

    def embed_all(self, texts):
        return [self.embed(text) for text in texts]

    def close(self):
        self.layers = self.norm = self.frequencies = self.table = self.heads = self.tokenizer = None
        gc.collect()
        if self.device != 'cpu':
            getattr(torch, self.device).empty_cache()
