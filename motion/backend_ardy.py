"""ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 and its text path, loaded once on cuda, mps or cpu.

Output is the native SOMA-30 KimodoMotionRep inverse, matching `endfield-soma30-npz/v1` without post-processing.
Text vectors are in the 4096-d LLM2Vec space ARDY was trained on. text_encoder='torch' (default) uses Qwen3-8B
mean-pooled last hidden state through the community projection (needing MOTION_QWEN and MOTION_QWEN_PROJECTION).
text_encoder='adapter' runs Qwen3-Embedding-0.6B (text_model) with the kimodo-qwen3-0.6b adapter (text_projection) in torch
on device, translating Chinese with an MLX Qwen3.5 (translate_model): loaded on the first prompt missing from the
embed_cache file and released after text_idle_s idle seconds; text_encoder='llama' does the same with a Qwen3-8B GGUF
(text_model) in a process of the llama_server executable. Model checkpoints are read from CHECKPOINTS_DIR (ARDY_MODEL
overrides the default checkpoint name); set HF_HUB_OFFLINE=1 for offline runs.
"""
import contextlib
import os
import time

import numpy as np
import torch

from ardy import constraints as cs
from ardy.model import load_model
from backend_common import (TEXT_DIM, NoText, cached_encode, effector_pose, keyframe_tensors, load_on, load_qwen, make_parts,
                            skeleton_doc, sync, to_numpy)
from text_encoder_mlx import IDLE_S

MODEL = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
CROP_HISTORY_LENGTH = 240  # 30 fps * 10 s window minus 60-frame generation horizon


class ArdyBackend:
    backend_name = 'ardy'
    model_name = MODEL
    supports_keyframes = True
    min_steps = 1
    default_steps = 8
    default_weights = (2.0, 2.0)  # text, path
    max_segments = 4
    fast_sampler = False

    @property
    def styles(self):
        return []

    def __init__(self, device='cuda', half='none', mmap_vocab=False, warm_prompts=(), model_name=None, checkpoints_dir=None,
                 text_encoder='torch', text_model=None, text_projection=None, text_idle_s=IDLE_S, embed_cache=None,
                 llama_server=None, translate_model=None):
        self.device = device
        self.half = half
        self.lora = None
        self.cache = {}
        self.model_name = model_name or os.environ.get('ARDY_MODEL') or MODEL
        ckpt_dir = checkpoints_dir or os.environ.get('CHECKPOINTS_DIR')
        self.model = load_on(device, lambda d: load_model(self.model_name, device=d, checkpoints_dir=ckpt_dir, text_encoder=NoText()))
        self.max_steps = int(self.model.diffusion.num_base_steps)
        self.sk = self.model.skeleton
        self.text_kind = text_encoder
        self.tok = self.qwen = self.vocab = self.proj = self.text = None
        if self.text_kind == 'adapter':
            from text_encoder_adapter import AdapterEncoder
            from text_encoder_mlx import EmbedCache, LazyTextEncoder
            self.cache = EmbedCache(embed_cache)
            self.text = LazyTextEncoder(lambda: AdapterEncoder(text_model, text_projection, translate_model, device),
                                        text_idle_s, self.cache)
        elif self.text_kind == 'llama':
            import text_encoder_llama
            from text_encoder_mlx import EmbedCache, LazyTextEncoder
            self.cache = EmbedCache(embed_cache)
            self.text = LazyTextEncoder(lambda: text_encoder_llama.start(llama_server, text_model, text_projection),
                                        text_idle_s, self.cache)
        elif self.text_kind == 'torch':
            self.tok, self.qwen, self.vocab, self.proj = load_qwen(device, mmap_vocab)
        self._reference()
        with torch.inference_mode():
            for prompt in warm_prompts:
                self._encode(prompt)
        self.warm_prompts = len(warm_prompts)

    def _reference(self):
        """Grounded SOMA-30 neutral reference pose for effector IK and the /v1/skeleton document."""
        sk, dev = self.sk, self.device
        neutral = sk.neutral_joints.to(dev).float().clone()
        foot_y = neutral[list(sk.foot_joint_idx), 1].min()
        neutral[:, 1] -= foot_y
        shift = neutral[sk.root_idx].clone()
        shift[1] = 0.0
        self.ref_pos = (neutral - shift)[None]  # [1, 30, 3]
        self.ref_rot = torch.eye(3, device=dev, dtype=torch.float32).expand(1, len(sk.bone_order_names), 3, 3).clone()
        hv = cs.compute_global_heading(self.ref_pos, sk)[0]
        self.ref_heading = float(torch.atan2(hv[1], hv[0]))
        self.skeleton = skeleton_doc(sk)

    def text_status(self):
        """Text path kind, whether its encoder is in memory, and how many prompts are cached."""
        loaded = self.text.loaded if self.text is not None else self.text_kind == 'torch'
        return {'kind': self.text_kind, 'loaded': loaded, 'cache_size': len(self.cache)}

    def warm_text(self):
        """Loads the lazy text encoder if it is closed and restarts its idle clock; True when it loaded now. Torch keeps
        its encoder loaded: False."""
        return self.text is not None and self.text.warm()

    def _encode(self, prompt):
        if self.text is not None:
            return torch.from_numpy(self.text.encode(prompt).astype(np.float32)).to(self.device)[None]
        return cached_encode(self.cache, self.tok, self.qwen, self.vocab, self.proj, prompt, self.device)

    def english(self, prompt):
        """The English prompt is embedded as; the torch path embeds prompt itself."""
        return self.text.english(prompt) if self.text is not None else prompt

    def _root(self, root):
        sets = []
        for keys in ([k for k in root if k['yaw'] is not None], [k for k in root if k['yaw'] is None]):
            if not keys:
                continue
            # ARDY's Root2DConstraintSet stores scalar yaw radians and builds [cos, sin] internally;
            # frame_indices stay on CPU because ardy.constraints.create_pairs pairs them with CPU arange.
            heading = (torch.tensor([k['yaw'] for k in keys], dtype=torch.float32, device=self.device)
                       if keys[0]['yaw'] is not None else None)
            sets.append(cs.Root2DConstraintSet(
                self.sk,
                torch.tensor([k['frame'] for k in keys], dtype=torch.long),
                torch.tensor([[k['x'], k['z']] for k in keys], dtype=torch.float32, device=self.device),
                global_root_heading=heading,
            ))
        return sets

    def _effector(self, effector, root):
        """End-effector constraint from the grounded reference pose bent with analytic 2-bone IK."""
        pos, rot = effector_pose(self.sk, self.ref_pos, self.ref_rot, self.ref_heading, effector, root, self.device)
        return cs.EndEffectorConstraintSet(self.sk, torch.tensor([effector['frame']], dtype=torch.long), pos, rot, None,
                                           joint_names=[effector['joint']])

    def _keyframes(self, keyframes):
        return [cs.FullBodyConstraintSet(self.sk, *keyframe_tensors(keyframes, self.device))] if keyframes else []

    def generate(self, segments, seed, steps, weights, root, effectors, keyframes=(), style=None):
        """(native SOMA-30 arrays with B=1, encode ms, generate ms) of the segments (prompt, frames) as one motion.
        Constraint frames count from the first segment's start."""
        if style is not None and style not in self.styles:
            raise ValueError(f'unknown style: {style}')
        dev = self.device
        with torch.inference_mode():
            sync(dev)
            t0 = time.perf_counter()
            feats = [self._encode(text)[:, None] if text else None for text in (prompt.strip() for prompt, _ in segments)]
            sync(dev)
            encode_s = time.perf_counter()-t0
            t1 = time.perf_counter()
            torch.manual_seed(seed)
            out = self.model.motion_rep.inverse(make_parts(self, cs, segments, feats, steps, weights, root, effectors, keyframes),
                                                is_normalized=False)
            sync(dev)
        return to_numpy(out), encode_s*1e3, (time.perf_counter()-t1)*1e3

    def _placed(self, constraint):
        """constraint with its tensors where the model reads them: frame numbers stay on the CPU."""
        return constraint

    def _part(self, feat, frames, steps, weights, heading, obs, mask):
        """The normalized features [1, frames, D] of one part; feat None: an empty prompt."""
        dev = self.device
        autocast = (torch.autocast(device_type=dev, dtype=torch.float16)
                    if self.half == 'fp16' and dev in ('cuda', 'mps') else contextlib.nullcontext())
        with autocast:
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
