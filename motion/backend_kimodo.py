"""Kimodo-SOMA-RP-v1.2 and its Qwen3-8B text path, loaded once on a cuda, mps or cpu device.

Text: Qwen3-8B mean-pooled last hidden state through the community projection, one prompt per call (p7/ws_p7_encode.py),
injected as one text token with cfg_weight [2, 2] (gen_text.py). An empty prompt takes the constraints-only branch,
zero text and cfg_weight [0, 2] (gen_geom.py). Output is the native SOMA-30 motion_rep.inverse, without post-processing.
Needs CHECKPOINT_DIR, CHECKPOINTS_DIR, MOTION_QWEN (the Qwen3-8B directory), MOTION_QWEN_PROJECTION (the projection
safetensors) and HF_HUB_OFFLINE=1.
Encoded prompts are cached by string. Options: both transformer stages in fp16, a sampler loop without host syncs
(same output), Qwen's vocabulary rows read from the mmap'd safetensors instead of a table on the device, and a LoRA
(lora/train.py) merged into the attention in_proj weights (and out_proj, feed-forward weights when trained on them).
"""
import functools
import hashlib
import io
import math
import time
from pathlib import Path

import torch
import kimodo
from kimodo import load_model
from kimodo import constraints as cs
from kimodo.model.backbone import TransformerEncoderBlock, pad_x_and_mask_to_fixed_size
from backend_common import (TEXT_DIM, NoText, cached_encode, effector_pose, keyframe_tensors, load_on, load_qwen, make_parts,  # noqa: F401
                            qwen_paths, skeleton_doc, sync, to_numpy)

MODEL = 'Kimodo-SOMA-RP-v1.2'
# kimodo is an editable install of its checkout, so the demo assets sit next to the package.
EXAMPLE = Path(kimodo.__file__).parent / 'assets/demo/examples/kimodo-soma-rp/04_ee_constraint/constraints.json'
# The parts of each transformer stage that --half casts; the skeleton and motion_rep stay fp32.
HALF_PARTS = ('embed_text', 'sequence_pos_encoder', 'embed_timestep', 'input_linear', 'output_linear', 'linear_first_heading_angle', 'seqTransEncoder')


def _forward_unmasked(self, x, x_pad_mask, text_feat, text_feat_pad_mask, timesteps, first_heading_angle=None):
    """TransformerEncoderBlock.forward (backbone.py:156-232) without its padding mask, which is all False here:
    use_text_mask is off and the service pads no frame."""
    x = self.input_linear(x)
    if self.num_text_tokens is not None:
        text_feat, text_feat_pad_mask = pad_x_and_mask_to_fixed_size(text_feat, text_feat_pad_mask, self.num_text_tokens)
    prefix = torch.cat((self.embed_text(text_feat), self.embed_timestep(timesteps)), axis=1)
    if self.input_first_heading_angle:
        h = self.linear_first_heading_angle(torch.stack([torch.cos(first_heading_angle), torch.sin(first_heading_angle)], axis=-1))
        prefix = torch.cat((prefix, h[:, None]), axis=1)
    n = prefix.shape[1]
    out = self.seqTransEncoder(self.sequence_pos_encoder(torch.cat((prefix, x), axis=1)), src_key_padding_mask=None)
    return self.output_linear(out[:, n:])


def _half_forward(block, forward, x, x_pad_mask, text_feat, text_feat_pad_mask, timesteps, first_heading_angle=None):
    """forward on an fp16 block: float inputs cast in, the output cast back to fp32."""
    return forward(block, x.half(), x_pad_mask, text_feat.half(), text_feat_pad_mask, timesteps,
                   None if first_heading_angle is None else first_heading_angle.half()).float()


def _generate_fast(self, schedules, texts, max_frames, num_denoising_steps, pad_mask, first_heading_angle, motion_mask, observed_motion,
                   cfg_weight=2.0, text_feat=None, text_pad_mask=None, guide_masks=None, cfg_type=None, progress_bar=None):
    """Kimodo._generate (kimodo_model.py:562-634) with denoising_step, separated CFG (cfg.py:94-129) and DDIMSampler
    (diffusion.py:118-132) inlined: the same tensor ops in the same order, but the schedule is built once per step count
    and the CFG inputs once per request, instead of every step."""
    assert text_feat is not None and cfg_type == 'separated' and guide_masks is None
    dev = self.device
    if motion_mask is not None and motion_mask.dtype == torch.bool:
        motion_mask = 1*motion_mask
    B = text_feat.shape[0]
    cur = torch.randn((B, max_frames, self.motion_rep.motion_rep_dim), device=dev)
    n = int(num_denoising_steps)
    if n not in schedules:
        use_t, map_t = self.diffusion.space_timesteps(torch.tensor([n], device=dev)[0])
        self.diffusion.calc_diffusion_vars(use_t); d = self.diffusion
        schedules[n] = (map_t, d.sqrt_recip_alphas_cumprod, d.sqrt_recipm1_alphas_cumprod, d.alphas_cumprod_prev)
    map_t, sra, srm1, acp = schedules[n]
    w0, w1 = cfg_weight
    tf3 = torch.concatenate([text_feat, 0*text_feat, 0*text_feat], dim=0)
    mm3 = None if motion_mask is None else torch.concatenate([0*motion_mask, motion_mask, 0*motion_mask], dim=0)
    ob3 = None if observed_motion is None else torch.concatenate([observed_motion]*3, dim=0)
    fh3 = None if first_heading_angle is None else torch.concatenate([first_heading_angle]*3, dim=0)
    pm3 = torch.concatenate([pad_mask]*3, dim=0)
    tm3 = torch.concatenate([text_pad_mask, False*text_pad_mask, False*text_pad_mask], dim=0)
    net = self.denoiser.model
    for i in reversed(range(n)):
        t = torch.full((B,), i, dtype=torch.long, device=dev); tmap = map_t[t]
        out = net(torch.concatenate([cur, cur, cur], dim=0), pm3, tf3, tm3, torch.concatenate([tmap, tmap, tmap], dim=0),
                  first_heading_angle=fh3, motion_mask=mm3, observed_motion=ob3)
        o_text, o_con, o_unc = torch.chunk(out, 3)
        pred = o_unc+(w0*(o_text-o_unc))+(w1*(o_con-o_unc))
        eps = (sra[t, None, None]*cur-pred)/srm1[t, None, None]
        abp = acp[t, None, None]
        cur = pred*torch.sqrt(abp)+torch.sqrt(1-abp)*eps
    return cur


def patch_denoiser(model, half, fast_sampler):
    """half 'fp16' casts both transformer stages; fast_sampler replaces model._generate with _generate_fast and drops
    the stages' all-False padding mask."""
    net = model.denoiser.model
    forward = _forward_unmasked if fast_sampler else TransformerEncoderBlock.forward
    for block in (net.root_model, net.body_model):
        if fast_sampler:
            assert not block.use_text_mask, 'the unmasked forward needs use_text_mask off'
        if half == 'fp16':
            for part in HALF_PARTS:
                getattr(block, part).to(torch.float16)
            block.forward = functools.partial(_half_forward, block, forward)
        elif fast_sampler:
            block.forward = functools.partial(forward, block)
    if fast_sampler:
        model._generate = functools.partial(_generate_fast, model, {})


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 24), b''):
            h.update(chunk)
    return h.hexdigest()


def lora_delta(A, B, scale):
    """scale·[B_q A_q; B_k A_k; B_v A_v] for an in_proj_weight [3d, d]; A [3, r, d], B [3, d, r]."""
    return scale*torch.bmm(B, A).reshape(-1, A.shape[-1])


def read_lora(path):
    """(config, tensors '<layer>.A'/'<layer>.B') of a lora.pt."""
    lora = torch.load(io.BytesIO(Path(path).read_bytes()), map_location='cpu', weights_only=True)
    return lora['config'], lora['tensors']


def lora_key(entry):
    """Prefix of an entry's '.A'/'.B' tensors: '<module>' for qkv, else '<module>.<param>'."""
    return entry['module'] if entry['kind'] == 'qkv' else f'{entry["module"]}.{entry["param"]}'


def merge_lora(net, config, tensors):
    """W + (alpha/rank)·B·A into each entry's weight of net."""
    scale = config['alpha']/config['rank']
    entries = config['entries']
    with torch.no_grad():
        for e in entries:
            w, key = getattr(net.get_submodule(e['module']), e['param']), lora_key(e)
            A, B = tensors[key+'.A'].to(w), tensors[key+'.B'].to(w)
            w.add_(lora_delta(A, B, scale) if e['kind'] == 'qkv' else scale*(B@A))


def to_device(c, device):
    """Constraint set c with every tensor attribute moved to device."""
    for k, v in vars(c).items():
        if torch.is_tensor(v): setattr(c, k, v.to(device))
    return c


class KimodoBackend:
    backend_name = 'kimodo'
    model_name = MODEL
    supports_keyframes = True
    min_steps = 10
    max_steps = 100
    default_steps = 50
    default_weights = (2.0, 2.0)  # text, path
    max_segments = 4

    @property
    def styles(self):
        return [self.lora['name']] if self.lora else []

    def __init__(self, device='cuda', half='none', fast_sampler=False, mmap_vocab=False, warm_prompts=(), lora=None, encode=None,
                 english=None):
        """encode(prompt) -> its text vector [1, TEXT_DIM] on device, and english(prompt) -> the English it embeds, in place
        of the Qwen3-8B text path; given together."""
        self.device = device
        self.half, self.fast_sampler = half, fast_sampler
        self.cache = {}
        self.model = load_on(device, lambda d: load_model(MODEL, device=d, text_encoder=NoText()))
        self.lora = None  # {'name'} of the merged LoRA
        if lora is not None:
            config, tensors = read_lora(lora)
            merge_lora(self.model.denoiser.model, config, tensors)  # before patch_denoiser casts to fp16
            self.lora = {'name': config['name']}
        patch_denoiser(self.model, half, fast_sampler)
        self.sk = self.model.skeleton
        if encode is not None:
            self._encode, self.english = encode, english
        else:
            self.tok, self.qwen, self.vocab, self.proj = load_qwen(device, mmap_vocab)
        self._reference()
        with torch.inference_mode():
            for prompt in warm_prompts:
                self._encode(prompt)
        self.warm_prompts = len(warm_prompts)

    def _reference(self):
        """Effector reference pose and the skeleton document, from self.model on self.device."""
        sk, device = self.sk, self.device
        # Effector reference pose: the public right-hand example's first frame with its root over the origin (gen_geom.py).
        ref = next(c for c in cs.load_constraints_lst(str(EXAMPLE), sk) if c.name == 'right-hand')
        pos = ref.global_joints_positions[:1].to(device).float().clone(); rot = ref.global_joints_rots[:1].to(device).float().clone()
        shift = pos[:, sk.root_idx].clone(); shift[:, 1] = 0
        self.ref_pos, self.ref_rot = pos-shift[:, None], rot
        hv = cs.compute_global_heading(self.ref_pos, sk)[0]; self.ref_heading = float(torch.atan2(hv[1], hv[0]))
        self.skeleton = skeleton_doc(sk)

    def _encode(self, prompt):
        return cached_encode(self.cache, self.tok, self.qwen, self.vocab, self.proj, prompt, self.device)

    def english(self, prompt):
        """The English prompt is embedded as: prompt itself on the Qwen3-8B path."""
        return prompt

    def _root(self, root):
        sets = []
        for keys in ([k for k in root if k['yaw'] is not None], [k for k in root if k['yaw'] is None]):
            if not keys: continue
            heading = torch.tensor([[math.cos(k['yaw']), math.sin(k['yaw'])] for k in keys], device=self.device) if keys[0]['yaw'] is not None else None
            sets.append(to_device(cs.Root2DConstraintSet(self.sk, torch.tensor([k['frame'] for k in keys], device=self.device),
                torch.tensor([[k['x'], k['z']] for k in keys], dtype=torch.float32, device=self.device), global_root_heading=heading), self.device))
        return sets

    def _effector(self, effector, root):
        """End-effector constraint from the reference pose placed at the root and bent to reach the target (gen_geom.py)."""
        pos, rot = effector_pose(self.sk, self.ref_pos, self.ref_rot, self.ref_heading, effector, root, self.device)
        return to_device(cs.EndEffectorConstraintSet(self.sk, torch.tensor([effector['frame']], device=self.device), pos, rot, None,
                                                      joint_names=[effector['joint']]), self.device)

    def _keyframes(self, keyframes):
        return [to_device(cs.FullBodyConstraintSet(self.sk, *keyframe_tensors(keyframes, self.device, self.device)), self.device)] if keyframes else []

    def generate(self, segments, seed, steps, weights, root, effectors, keyframes=(), style=None):
        """(native SOMA-30 arrays with B=1, encode ms, generate ms) of the segments (prompt, frames) as one motion.
        Constraint frames count from the first segment's start."""
        if style is not None and style not in self.styles:
            raise ValueError(f'unknown style: {style}')
        dev = self.device
        with torch.inference_mode():
            sync(dev); t0 = time.perf_counter()
            feats = [self._encode(text)[:, None] if text else None for text in (prompt.strip() for prompt, _ in segments)]
            sync(dev); t1 = time.perf_counter()
            torch.manual_seed(seed)
            out = self.model.motion_rep.inverse(make_parts(self, cs, segments, feats, steps, weights, root, effectors, keyframes),
                                                is_normalized=False, return_numpy=False)
            sync(dev); t2 = time.perf_counter()
        return to_numpy(out), (t1-t0)*1e3, (t2-t1)*1e3

    def _placed(self, constraint):
        """constraint with its tensors where the model reads them."""
        return to_device(constraint, self.device)

    def _part(self, feat, frames, steps, weights, heading, obs, mask):
        """The normalized features [1, frames, D] of one part; feat None: an empty prompt."""
        dev, text = self.device, feat is not None
        return self.model._generate([''], frames, steps, torch.ones(1, frames, device=dev, dtype=torch.bool), heading, mask, obs,
                                    cfg_weight=list(weights) if text else [0., weights[1]], cfg_type='separated',
                                    text_feat=feat if text else torch.zeros(1, 1, TEXT_DIM, device=dev),
                                    text_pad_mask=torch.full((1, 1), text, device=dev), progress_bar=lambda x: x)
