"""ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 and its Qwen3-8B (or HTTP) text path, loaded once on cuda, mps or cpu.

Output is the native SOMA-30 KimodoMotionRep inverse, matching `endfield-soma30-npz/v1` without post-processing.
Text: by default uses Qwen3-8B mean-pooled last hidden state through the community projection (same 4096-d LLM2Vec
space as Kimodo, needing MOTION_QWEN and MOTION_QWEN_PROJECTION), or calls an external JSON text-encoder service
at text_encoder_url (POST {"text": prompt} -> {"embedding": [4096 floats]}, e.g. text_encoder_mlx.py on Apple
Silicon). text_encoder='mlx' runs an MLX Qwen3-8B (text_model, 8-bit or 6-bit) in this process instead: loaded on the
first prompt missing from the embed_cache file and released after text_idle_s idle seconds; text_encoder='llama' does
the same with a Qwen3-8B GGUF (text_model) in a process of the llama_server executable. Model checkpoints are read
from CHECKPOINTS_DIR (ARDY_MODEL overrides the default checkpoint name); set HF_HUB_OFFLINE=1 for offline runs.
"""
import contextlib
import json
import os
import time
import urllib.request

import numpy as np
import torch

from ardy import constraints as cs
from ardy.model import load_model
from backend_common import (TEXT_DIM, NoText, effector_pose, encode_qwen, keyframe_tensors, load_on, load_qwen, remember, sync,
                            to_numpy)
from text_encoder_mlx import IDLE_S

MODEL = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
MIN_STEPS = 1
MAX_STEPS = 10
DEFAULT_STEPS = 4
CROP_HISTORY_LENGTH = 240  # 30 fps * 10 s window minus 60-frame generation horizon
TEXT_ENCODER_TIMEOUT = 10.0


def _encode_via_http(url, prompt, timeout=TEXT_ENCODER_TIMEOUT):
    req = urllib.request.Request(
        url,
        data=json.dumps({'text': prompt}).encode(),
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        doc = json.loads(resp.read())
    vec = np.asarray(doc['embedding'], dtype=np.float32)
    if vec.shape != (TEXT_DIM,) or not np.isfinite(vec).all():
        raise ValueError(f'text encoder returned invalid embedding shape {vec.shape}')
    return vec


class ArdyBackend:
    backend_name = 'ardy'
    model_name = MODEL
    supports_keyframes = True
    min_steps = MIN_STEPS
    max_steps = MAX_STEPS
    default_steps = DEFAULT_STEPS
    fast_sampler = False

    @property
    def styles(self):
        return []

    def __init__(self, device='cuda', half='none', mmap_vocab=False, warm_prompts=(), model_name=None, checkpoints_dir=None,
                 text_encoder_url=None, text_encoder=None, text_model=None, text_projection=None, text_idle_s=IDLE_S,
                 embed_cache=None, llama_server=None):
        self.device = self.dev = device
        self.half = half
        self.lora = None
        self.cache = {}
        self.model_name = model_name or os.environ.get('ARDY_MODEL') or MODEL
        ckpt_dir = checkpoints_dir or os.environ.get('CHECKPOINTS_DIR')
        self.model = load_on(device, lambda d: load_model(self.model_name, device=d, checkpoints_dir=ckpt_dir, text_encoder=NoText()))
        self.max_steps = int(self.model.diffusion.num_base_steps)
        self.sk = self.model.skeleton
        self._text_url = text_encoder_url
        self.text_kind = text_encoder or ('http' if self._text_url else 'torch')
        if self.text_kind == 'http' and self._text_url is None:
            raise ValueError('text_encoder http needs text_encoder_url')
        self.tok = self.qwen = self.vocab = self.proj = self.text = None
        if self.text_kind == 'mlx':
            from text_encoder_mlx import EmbedCache, LazyTextEncoder, MLXQwen3Encoder
            self.cache = EmbedCache(embed_cache)
            self.text = LazyTextEncoder(lambda: MLXQwen3Encoder(text_model, text_projection), text_idle_s, self.cache)
            self.text.start_reaper()
        elif self.text_kind == 'llama':
            import text_encoder_llama
            from text_encoder_mlx import EmbedCache, LazyTextEncoder
            self.cache = EmbedCache(embed_cache)
            self.text = LazyTextEncoder(lambda: text_encoder_llama.start(llama_server, text_model, text_projection),
                                        text_idle_s, self.cache)
            self.text.start_reaper()
        elif self.text_kind == 'torch':
            self.tok, self.qwen, self.vocab, self.proj = load_qwen(device, mmap_vocab)
        self._reference()
        with torch.inference_mode():
            for prompt in warm_prompts:
                self._encode(prompt)
        self.warm_prompts = len(warm_prompts)

    def _reference(self):
        """Grounded SOMA-30 neutral reference pose for effector IK and the /v1/skeleton document."""
        sk, dev = self.sk, self.dev
        neutral = sk.neutral_joints.to(dev).float().clone()
        foot_y = neutral[list(sk.foot_joint_idx), 1].min()
        neutral[:, 1] -= foot_y
        shift = neutral[sk.root_idx].clone()
        shift[1] = 0.0
        self.ref_pos = (neutral - shift)[None]  # [1, 30, 3]
        self.ref_rot = torch.eye(3, device=dev, dtype=torch.float32).expand(1, len(sk.bone_order_names), 3, 3).clone()
        hv = cs.compute_global_heading(self.ref_pos, sk)[0]
        self.ref_heading = float(torch.atan2(hv[1], hv[0]))
        self.skeleton = {
            'name': sk.name,
            'names': list(sk.bone_order_names),
            'parents': sk.joint_parents.cpu().tolist(),
            'neutral_joints': sk.neutral_joints.cpu().tolist(),
            'root_idx': sk.root_idx,
            'foot_indices': list(sk.foot_joint_idx),
            'hand_index': sk.bone_index[sk.right_hand_joint_names[0]],
        }

    def text_status(self):
        """Text path kind, whether its encoder is in memory, and how many prompts are cached."""
        loaded = self.text.loaded if self.text is not None else self.text_kind == 'torch'
        return {'kind': self.text_kind, 'loaded': loaded, 'cache_size': len(self.cache)}

    def warm_text(self):
        """Loads the mlx text encoder if it is closed and restarts its idle clock; True when it loaded now. Torch keeps
        its encoder loaded and http has none here: False."""
        return self.text is not None and self.text.warm()

    def _encode(self, prompt):
        if self.text is not None:
            return torch.from_numpy(self.text.encode(prompt).astype(np.float32)).to(self.dev)[None]
        if prompt in self.cache:
            return self.cache[prompt]
        if self.text_kind == 'http':
            feat = torch.from_numpy(_encode_via_http(self._text_url, prompt)).to(self.dev)[None]  # [1, 4096]
        else:
            feat = encode_qwen(self.tok, self.qwen, self.vocab, self.proj, prompt, self.dev)
        return remember(self.cache, prompt, feat)

    def _root(self, root):
        sets = []
        for keys in ([k for k in root if k['yaw'] is not None], [k for k in root if k['yaw'] is None]):
            if not keys:
                continue
            # ARDY's Root2DConstraintSet stores scalar yaw radians and builds [cos, sin] internally;
            # frame_indices stay on CPU because ardy.constraints.create_pairs pairs them with CPU arange.
            heading = (torch.tensor([k['yaw'] for k in keys], dtype=torch.float32, device=self.dev)
                       if keys[0]['yaw'] is not None else None)
            sets.append(cs.Root2DConstraintSet(
                self.sk,
                torch.tensor([k['frame'] for k in keys], dtype=torch.long),
                torch.tensor([[k['x'], k['z']] for k in keys], dtype=torch.float32, device=self.dev),
                global_root_heading=heading,
            ))
        return sets

    def _effector(self, effector, root):
        """End-effector constraint from the grounded reference pose bent with analytic 2-bone IK."""
        pos, rot = effector_pose(self.sk, self.ref_pos, self.ref_rot, self.ref_heading, effector, root, self.dev)
        return cs.EndEffectorConstraintSet(self.sk, torch.tensor([effector['frame']], dtype=torch.long), pos, rot, None,
                                           joint_names=[effector['joint']])

    def _keyframes(self, keyframes):
        return [cs.FullBodyConstraintSet(self.sk, *keyframe_tensors(keyframes, self.dev))] if keyframes else []

    def generate(self, prompt, frames, seed, steps, root, effectors, keyframes=(), style=None):
        """(native SOMA-30 arrays with B=1, encode ms, generate ms)."""
        if style is not None and style not in self.styles:
            raise ValueError(f'unknown style: {style}')
        if not self.min_steps <= steps <= self.max_steps:
            raise ValueError(f'steps must be in [{self.min_steps}, {self.max_steps}] for {self.model_name}')
        m, dev = self.model, self.dev
        autocast = (torch.autocast(device_type=dev, dtype=torch.float16)
                    if self.half == 'fp16' and dev in ('cuda', 'mps') else contextlib.nullcontext())
        with torch.inference_mode():
            constraints = self._root(root) + [self._effector(e, root) for e in effectors] + self._keyframes(keyframes)
            sync(dev)
            t0 = time.perf_counter()
            text = prompt.strip()
            feat = self._encode(text)[:, None] if text else torch.zeros(1, 1, TEXT_DIM, device=dev)
            sync(dev)
            t1 = time.perf_counter()
            lengths = torch.tensor([frames], device=dev)
            pad_mask = torch.ones((1, frames), dtype=torch.bool, device=dev)
            first_heading = torch.zeros(1, device=dev)
            obs, mask = (m.motion_rep.create_conditions_from_constraints_batched(
                constraints, lengths, to_normalize=True, device=dev) if constraints else (None, None))
            torch.manual_seed(seed)
            with autocast:
                motion = m(
                    [''],
                    frames,
                    num_denoising_steps=steps,
                    pad_mask=pad_mask,
                    first_heading_angle=first_heading,
                    motion_mask=mask,
                    observed_motion=obs,
                    cfg_weight=(2.0, 2.0) if text else (0.0, 2.0),
                    text_feat=feat,
                    text_pad_mask=torch.full((1, 1), bool(text), device=dev, dtype=torch.bool),
                    crop_history_length=CROP_HISTORY_LENGTH,
                    progress_bar=lambda x: x,
                )
            out = m.motion_rep.inverse(motion.float(), is_normalized=True)
            sync(dev)
            t2 = time.perf_counter()
        return to_numpy(out), (t1 - t0) * 1e3, (t2 - t1) * 1e3
