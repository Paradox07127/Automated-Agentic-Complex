"""Qwen3-Embedding-0.6B with the kimodo-qwen3-0.6b adapter (LoRA on every projection plus an MLP to 4096) as ARDY's
text encoder, in torch on the motion model's device. A prompt with Chinese is translated by an MLX Qwen3.5
(translate_model) loaded on the first such prompt; the adapter itself was trained on English only.
"""
import gc
import json
from pathlib import Path

import torch
from safetensors.torch import load_file
from torch import nn
from transformers import AutoModel, AutoTokenizer

from text_encoder_mlx import MLXTranslator

LORA = 'lora.base_model.model.'
PROJECTOR = 'projector.net.'


class AdapterEncoder:
    def __init__(self, base_dir, adapter_path, translate_model, device):
        adapter_path = Path(adapter_path)
        cfg = json.loads((adapter_path.parent / 'config.json').read_text(encoding='utf-8'))
        sd = load_file(str(adapter_path), device=device)
        self.device = device
        self.max_length = cfg['max_length']
        self.tokenizer = AutoTokenizer.from_pretrained(base_dir)
        self.lm = AutoModel.from_pretrained(base_dir, dtype=torch.bfloat16, device_map=device).eval()
        weights = dict(self.lm.named_parameters())
        scale = cfg['lora']['lora_alpha'] / cfg['lora']['r']
        for key, a in sd.items():
            if key.startswith(LORA) and key.endswith('.lora_A.weight'):
                w = weights[key[len(LORA):-len('lora_A.weight')] + 'weight']
                b = sd[key[:-len('lora_A.weight')] + 'lora_B.weight']
                w.data.add_((scale * (b.float() @ a.float())).to(w.dtype))
        # Identity sits where training had Dropout, so the state dict indices match.
        i, h, o = (cfg['projector'][k] for k in ('in_dim', 'hidden_dim', 'out_dim'))
        self.proj = nn.Sequential(nn.Linear(i, h), nn.LayerNorm(h), nn.GELU(), nn.Identity(),
                                  nn.Linear(h, h), nn.LayerNorm(h), nn.GELU(), nn.Identity(), nn.Linear(h, o))
        # The MLP stays on the CPU (well under 1 ms there): moving its 56 MB to MPS grows the allocator's heaps by ~1 GB.
        self.proj.load_state_dict({k[len(PROJECTOR):]: v.float().cpu() for k, v in sd.items() if k.startswith(PROJECTOR)})
        del sd, a, b  # the adapter file's tensors on the device, which the MPS allocator otherwise keeps cached
        self._free()
        self.translate_model = translate_model
        self.translator = None

    @torch.inference_mode()
    def embed(self, text):
        """The float32 [4096] embedding of text: last token (the tokenizer appends <|endoftext|>), L2-normalised, through
        the MLP."""
        enc = self.tokenizer([text], truncation=True, max_length=self.max_length, return_tensors='pt').to(self.device)
        last = self.lm(**enc).last_hidden_state[0, -1].float().cpu()
        return self.proj(last / last.norm()).numpy()

    def translate(self, text):
        if self.translator is None:
            self.translator = MLXTranslator(self.translate_model)
        return self.translator.translate(text)

    def close(self):
        if self.translator is not None:
            self.translator.close()
        self.lm = self.proj = self.tokenizer = self.translator = None
        self._free()

    def _free(self):
        gc.collect()
        if self.device != 'cpu':
            getattr(torch, self.device).empty_cache()
