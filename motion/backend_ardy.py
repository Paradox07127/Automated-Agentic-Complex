"""ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 and its Qwen3-8B (or HTTP) text path, loaded once on cuda, mps or cpu.

Output is the native SOMA-30 KimodoMotionRep inverse, matching `endfield-soma30-npz/v1` without post-processing.
Text: by default uses Qwen3-8B mean-pooled last hidden state through the community projection (same 4096-d LLM2Vec
space as Kimodo, needing MOTION_QWEN and MOTION_QWEN_PROJECTION), or calls an external JSON text-encoder service
when MOTION_TEXT_ENCODER_URL is set (POST {"text": prompt} -> {"embedding": [4096 floats]}, e.g. an MLX 4-bit
encoder on Apple Silicon). text_encoder='mlx' runs that MLX 4-bit encoder in this process instead: loaded on the
first prompt missing from the embed_cache file and released after text_idle_s idle seconds; text_encoder='llama' does
the same with a Qwen3-8B GGUF (text_model) in a process of the llama_server executable. Model checkpoints are read
from CHECKPOINTS_DIR or CHECKPOINT_DIR (ARDY_MODEL overrides the default checkpoint name); set HF_HUB_OFFLINE=1 for
offline runs.
"""
import contextlib
import json
import math
import os
import time
import urllib.request
from pathlib import Path

import numpy as np
import torch
from safetensors import safe_open
from safetensors.torch import load_file
from transformers import AutoModel, AutoTokenizer

from ardy import constraints as cs
from ardy.model import load_model
from text_encoder_mlx import IDLE_S

MODEL = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
MIN_STEPS = 1
MAX_STEPS = 10
DEFAULT_STEPS = 4
CROP_HISTORY_LENGTH = 240  # 30 fps * 10 s window minus 60-frame generation horizon
TEXT_DIM = 4096
LIMBS = {'LeftHand': ('LeftArm', 'LeftForeArm', 'LeftHand'), 'RightHand': ('RightArm', 'RightForeArm', 'RightHand'),
         'LeftFoot': ('LeftLeg', 'LeftShin', 'LeftFoot'), 'RightFoot': ('RightLeg', 'RightShin', 'RightFoot')}
CACHE = 256  # encoded prompts kept; the oldest goes first
TEXT_ENCODER_TIMEOUT = 10.0


class NoText:
    def __call__(self, texts):
        raise RuntimeError('text vectors are injected; ARDY loads no built-in text encoder')


def swing(a, b):
    """Shortest rotation taking direction a to direction b, exact near opposite directions."""
    a = a / torch.linalg.norm(a)
    b = b / torch.linalg.norm(b)
    v = torch.linalg.cross(a, b)
    c = torch.dot(a, b)
    u = v - a * torch.dot(a, v)
    if torch.linalg.norm(u) <= 1e-12:
        axis = torch.tensor([0.0, 1.0, 0.0] if torch.abs(a[0]) >= 0.9 else [1.0, 0.0, 0.0],
                            device=a.device, dtype=a.dtype)
        u = torch.linalg.cross(a, axis)
    u = u / torch.linalg.norm(u)
    z = u[0] * 0
    K = torch.stack([torch.stack([z, -u[2], u[1]]), torch.stack([u[2], z, -u[0]]), torch.stack([-u[1], u[0], z])])
    return torch.eye(3, device=a.device, dtype=a.dtype) + torch.linalg.norm(v) * K + (1 - c) * K @ K


def yaw_rotation(angle, device):
    """Rotation about +Y that raises SOMA heading angle by angle radians."""
    c, s = math.cos(angle), math.sin(angle)
    return torch.tensor([[c, 0, s], [0, 1, 0], [-s, 0, c]], dtype=torch.float32, device=device)


def sync(device):
    """Wait for queued device work so timers measure execution accurately."""
    if device == 'cuda':
        torch.cuda.synchronize()
    elif device == 'mps':
        torch.mps.synchronize()


def cast_float64_buffers(module):
    """Cast float64 buffers and parameters to float32 so MPS (which lacks float64) can host the module."""
    for m in module.modules():
        for k, b in list(m._buffers.items()):
            if b is not None and b.dtype == torch.float64:
                m._buffers[k] = b.float()
        for k, p in list(m._parameters.items()):
            if p is not None and p.dtype == torch.float64:
                m._parameters[k] = torch.nn.Parameter(p.float(), requires_grad=p.requires_grad)


def qwen_paths():
    """(Qwen3-8B directory, projection safetensors) named by MOTION_QWEN and MOTION_QWEN_PROJECTION."""
    return Path(os.environ['MOTION_QWEN']), Path(os.environ['MOTION_QWEN_PROJECTION'])


def vocab_rows(qwen_dir):
    """A slice over Qwen's embed_tokens.weight in its mmap'd safetensors shard; rows read on demand."""
    index = json.loads((qwen_dir / 'model.safetensors.index.json').read_text())['weight_map']
    key = next(k for k in index if k.endswith('embed_tokens.weight'))
    return safe_open(str(qwen_dir / index[key]), 'pt', device='cpu').get_slice(key)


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

    def __init__(self, device='cuda', half='none', fast_sampler=False, mmap_vocab=False, warm_prompts=(), lora=None,
                 model_name=None, checkpoints_dir=None, text_encoder_url=None, text_encoder=None, text_model=None,
                 text_projection=None, text_idle_s=IDLE_S, embed_cache=None, llama_server=None):
        if lora is not None:
            raise ValueError('ARDY backend does not support --lora')
        self.device = self.dev = device
        self.half = half
        self.lora = None
        self.cache = {}
        self.model_name = model_name or os.environ.get('ARDY_MODEL') or MODEL
        ckpt_dir = checkpoints_dir or os.environ.get('CHECKPOINTS_DIR') or os.environ.get('CHECKPOINT_DIR')
        if device == 'mps':
            self.model = load_model(self.model_name, device='cpu', checkpoints_dir=ckpt_dir, text_encoder=NoText())
            cast_float64_buffers(self.model)
            self.model.to(device)
            self.model.device = device
        else:
            self.model = load_model(self.model_name, device=device, checkpoints_dir=ckpt_dir, text_encoder=NoText())
        self.max_steps = int(self.model.diffusion.num_base_steps)
        self.sk = self.model.skeleton
        self._text_url = text_encoder_url or os.environ.get('MOTION_TEXT_ENCODER_URL') or None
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
            qwen, projection = qwen_paths()
            self.tok = AutoTokenizer.from_pretrained(qwen)
            self.tok.padding_side = 'left'
            if self.tok.pad_token is None:
                self.tok.pad_token = self.tok.eos_token
            self.qwen = AutoModel.from_pretrained(qwen, dtype=torch.bfloat16, use_safetensors=True, trust_remote_code=False)
            self.vocab = vocab_rows(qwen) if mmap_vocab else None
            if mmap_vocab:
                self.qwen.embed_tokens.weight.data = torch.empty(0, TEXT_DIM, dtype=torch.bfloat16)
            self.qwen = self.qwen.to(device).eval()
            sd = load_file(str(projection))
            self.proj = torch.nn.Linear(sd['weight'].shape[1], sd['weight'].shape[0]).to(device).eval()
            self.proj.load_state_dict(sd)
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
            vec = _encode_via_http(self._text_url, prompt)
            feat = torch.from_numpy(vec).to(self.dev)[None]  # [1, 4096]
        else:
            x = self.tok([prompt], return_tensors='pt', truncation=True, max_length=512)
            if self.vocab is None:
                x = x.to(self.dev)
                h = self.qwen(**x).last_hidden_state
            else:
                rows = torch.cat([self.vocab[i:i + 1] for i in x['input_ids'][0].tolist()])[None].to(self.dev)
                x = x.to(self.dev)
                h = self.qwen(inputs_embeds=rows, attention_mask=x['attention_mask']).last_hidden_state
            m = x['attention_mask'].unsqueeze(-1).to(h.dtype)
            feat = self.proj(((h * m).sum(1) / m.sum(1).clamp(min=1e-9)).float())
        if len(self.cache) >= CACHE:
            del self.cache[next(iter(self.cache))]
        self.cache[prompt] = feat
        return feat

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

    @staticmethod
    def _placement(root, frame):
        """Root (x, z, heading) at frame, linear between root keys; origin facing heading 0 without keys."""
        keys = sorted(root, key=lambda k: k['frame'])
        turns = [k for k in keys if k['yaw'] is not None]
        x = np.interp(frame, [k['frame'] for k in keys], [k['x'] for k in keys]) if keys else 0.0
        z = np.interp(frame, [k['frame'] for k in keys], [k['z'] for k in keys]) if keys else 0.0
        yaw = np.interp(frame, [k['frame'] for k in turns], [k['yaw'] for k in turns]) if turns else 0.0
        return float(x), float(z), float(yaw)

    def _effector(self, effector, root):
        """End-effector constraint from the grounded reference pose bent with analytic 2-bone IK."""
        sk, dev, joint, frame = self.sk, self.dev, effector['joint'], effector['frame']
        x, z, yaw = self._placement(root, frame)
        R = yaw_rotation(yaw - self.ref_heading, dev)
        pos = self.ref_pos @ R.T + torch.tensor([x, 0.0, z], device=dev)
        rot = R @ self.ref_rot
        target = torch.tensor(effector['pos'], dtype=torch.float32, device=dev)
        if joint == 'Hips':
            pos = pos - pos[:, sk.root_idx:sk.root_idx + 1] + target
        else:
            a, b, c = (sk.bone_index[n] for n in LIMBS[joint])
            a0, b0, c0 = pos[0, a], pos[0, b], pos[0, c]
            l1 = torch.linalg.norm(b0 - a0)
            l2 = torch.linalg.norm(c0 - b0)
            d = target - a0
            dist = torch.linalg.norm(d)
            if not abs(float(l1 - l2)) < float(dist) <= float(l1 + l2):
                raise ValueError(
                    f'{joint} target at frame {frame} is out of reach: {float(dist):.3f} m from {LIMBS[joint][0]}, '
                    f'limb {float(l1 + l2):.3f} m'
                )
            d = d / dist
            along = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist)
            height = torch.sqrt((l1 * l1 - along * along).clamp_min(0))
            line = c0 - a0
            line_norm = torch.linalg.norm(line)
            bend = b0 - a0 - (line / line_norm) * torch.dot(b0 - a0, line / line_norm) if line_norm > 1e-8 else torch.zeros_like(d)
            hint = bend - d * torch.dot(bend, d)
            hint_norm = torch.linalg.norm(hint)
            if hint_norm <= 1e-8:
                axis = torch.tensor([1.0, 0.0, 0.0] if torch.abs(d[1]) >= 0.9 else [0.0, 1.0, 0.0],
                                    device=dev, dtype=d.dtype)
                hint = torch.linalg.cross(d, axis)
                hint_norm = torch.linalg.norm(hint)
            hint = hint / hint_norm
            middle = a0 + d * along + hint * height
            trot = rot.clone()
            trot[0, a] = swing(b0 - a0, middle - a0) @ rot[0, a]
            trot[0, b] = swing(c0 - b0, target - middle) @ rot[0, b]
            rot, pos, _ = sk.fk(sk.global_rots_to_local_rots(trot), pos[:, sk.root_idx])
        return cs.EndEffectorConstraintSet(sk, torch.tensor([frame], dtype=torch.long), pos, rot, None, joint_names=[joint])

    def _keyframes(self, keyframes):
        if not keyframes:
            return []
        frames = torch.tensor([k['frame'] for k in keyframes], dtype=torch.long)
        pos = torch.tensor([k['joints'] for k in keyframes], dtype=torch.float32, device=self.dev)
        rot = torch.tensor([k['rotations'] for k in keyframes], dtype=torch.float32, device=self.dev)
        return [cs.FullBodyConstraintSet(self.sk, frames, pos, rot)]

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
        arrays = {k: (v.float() if v.is_floating_point() else v).cpu().numpy() for k, v in out.items() if torch.is_tensor(v)}
        return arrays, (t1 - t0) * 1e3, (t2 - t1) * 1e3
