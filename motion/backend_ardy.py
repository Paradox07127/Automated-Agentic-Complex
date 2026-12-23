"""ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 and its text path on cuda, mps or cpu, with text vectors in the 4096-d LLM2Vec
space ARDY was trained on. Output is the native SOMA-30 KimodoMotionRep inverse, without post-processing."""
import functools

import torch

from backend_common import TEXT_DIM, NoText, SomaBackend, load_on, skip_llm2vec
from text_encoder_mlx import IDLE_S, EmbedCache, LazyTextEncoder

skip_llm2vec('ardy')
from ardy import constraints  # noqa: E402
from ardy.model import load_model  # noqa: E402

CROP_HISTORY_LENGTH = 240  # 30 fps * 10 s window minus 60-frame generation horizon


class ArdyBackend(SomaBackend):
    cs = constraints
    model_name = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
    min_steps = 1
    default_steps = 8

    def __init__(self, device, text_encoder, text_model, text_projection, translate_model=None, llama_server=None,
                 text_idle_s=IDLE_S, embed_cache=None):
        """text_encoder: adapter (Qwen3-Embedding-0.6B in torch, translate_model an MLX Qwen3.5) or llama (a Qwen3-8B GGUF
        in a process of llama_server); loaded on the first prompt missing from embed_cache."""
        self.device = device
        self.model = load_on(device, lambda d: load_model(self.model_name, device=d, text_encoder=NoText()))
        self.max_steps = int(self.model.diffusion.num_base_steps)
        self.sk = self.model.skeleton

        if text_encoder == 'adapter':
            from text_encoder_adapter import AdapterEncoder  # here, so that the first prompt does not wait for transformers
            load = functools.partial(AdapterEncoder, text_model, text_projection, translate_model, device)
        else:
            from text_encoder_llama import LlamaQwen3Encoder
            load = functools.partial(LlamaQwen3Encoder, llama_server, text_model, text_projection)
        self.text_kind = text_encoder
        self.text = LazyTextEncoder(load, text_idle_s, EmbedCache(embed_cache))
        self.english = self.text.english
        self.warm_text = self.text.warm
        # The neutral pose, its feet on the ground.
        neutral = self.sk.neutral_joints.to(device).float().clone()
        neutral[:, 1] -= neutral[list(self.sk.foot_joint_idx), 1].min()
        self._set_reference(neutral[None], torch.eye(3, device=device).expand(1, len(neutral), 3, 3).clone())

    def text_status(self):
        return {'kind': self.text_kind, 'loaded': self.text.loaded, 'cache_size': len(self.text.cache)}

    def _encode(self, prompt):
        return torch.from_numpy(self.text.encode(prompt)).float().to(self.device)[None]

    def _headings(self, yaws):
        return yaws

    def _part(self, feat, frames, steps, weights, heading, obs, mask):
        """The normalized features [1, frames, D] of one part; feat None: an empty prompt."""
        dev = self.device
        return self.model(
            [''],
            frames,
            num_denoising_steps=steps,
            pad_mask=torch.ones((1, frames), dtype=torch.bool, device=dev),
            first_heading_angle=heading,
            motion_mask=mask,
            observed_motion=obs,
            cfg_weight=weights if feat is not None else (0.0, weights[1]),
            text_feat=torch.zeros(1, 1, TEXT_DIM, device=dev) if feat is None else feat,
            text_pad_mask=torch.full((1, 1), feat is not None, device=dev, dtype=torch.bool),
            progress_bar=lambda x: x,
            crop_history_length=CROP_HISTORY_LENGTH,
        )
