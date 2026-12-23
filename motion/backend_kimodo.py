"""Kimodo-SOMA-RP-v1.2 and its Qwen3-8B text path, loaded once on a cuda, mps or cpu device.

Text: Qwen3-8B mean-pooled last hidden state through the community projection, injected as one text token. An empty prompt
takes the constraints-only branch. Output is the native SOMA-30 motion_rep.inverse, without post-processing.
Needs CHECKPOINT_DIR, CHECKPOINTS_DIR, MOTION_QWEN (the Qwen3-8B directory), MOTION_QWEN_PROJECTION (the projection
safetensors) and HF_HUB_OFFLINE=1.
"""
import functools
import io
import math
import os
from pathlib import Path

import torch

from backend_common import TEXT_DIM, NoText, SomaBackend, load_on, skip_llm2vec

skip_llm2vec('kimodo')
import kimodo  # noqa: E402
from kimodo import constraints as cs, load_model  # noqa: E402
from kimodo.model.backbone import TransformerEncoderBlock, pad_x_and_mask_to_fixed_size  # noqa: E402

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
                   cfg_weight, text_feat, text_pad_mask, cfg_type, progress_bar):
    """Kimodo._generate (kimodo_model.py:562-634) with denoising_step, separated CFG (cfg.py:94-129) and DDIMSampler
    (diffusion.py:118-132) inlined: the same tensor ops in the same order, but the schedule is built once per step count
    and the CFG inputs once per request, instead of every step."""
    dev = self.device
    if motion_mask is not None and motion_mask.dtype == torch.bool:
        motion_mask = 1*motion_mask
    B = text_feat.shape[0]
    cur = torch.randn((B, max_frames, self.motion_rep.motion_rep_dim), device=dev)
    n = num_denoising_steps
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
    net = model.denoiser.model
    forward = _forward_unmasked if fast_sampler else TransformerEncoderBlock.forward
    for block in (net.root_model, net.body_model):
        if half == 'fp16':
            for part in HALF_PARTS:
                getattr(block, part).to(torch.float16)
            block.forward = functools.partial(_half_forward, block, forward)
        elif fast_sampler:
            block.forward = functools.partial(forward, block)
    if fast_sampler:
        model._generate = functools.partial(_generate_fast, model, {})


def lora_delta(A, B, scale):
    """scale·[B_q A_q; B_k A_k; B_v A_v] for an in_proj_weight [3d, d]; A [3, r, d], B [3, d, r]."""
    return scale*torch.bmm(B, A).reshape(-1, A.shape[-1])


def lora_key(entry):
    """Prefix of an entry's '.A'/'.B' tensors: '<module>' for qkv, else '<module>.<param>'."""
    return entry['module'] if entry['kind'] == 'qkv' else f'{entry["module"]}.{entry["param"]}'


def merge_lora(net, config, tensors):
    """W + (alpha/rank)·B·A into each entry's weight of net."""
    scale = config['alpha']/config['rank']
    with torch.no_grad():
        for e in config['entries']:
            w, key = getattr(net.get_submodule(e['module']), e['param']), lora_key(e)
            A, B = tensors[key+'.A'].to(w), tensors[key+'.B'].to(w)
            w.add_(lora_delta(A, B, scale) if e['kind'] == 'qkv' else scale*(B@A))


def to_device(c, device):
    """Constraint set c with every tensor attribute moved to device."""
    for k, v in vars(c).items():
        if torch.is_tensor(v): setattr(c, k, v.to(device))
    return c


def qwen_paths():
    """(Qwen3-8B directory, projection safetensors)"""
    return Path(os.environ['MOTION_QWEN']), Path(os.environ['MOTION_QWEN_PROJECTION'])


def qwen_encoder(device):
    """encode(prompt) -> [1, 4096] Qwen3-8B mean-pooled last hidden state of prompt through the projection."""
    from safetensors.torch import load_file
    from transformers import AutoModel, AutoTokenizer
    qwen_dir, projection = qwen_paths()
    tok = AutoTokenizer.from_pretrained(qwen_dir)
    qwen = AutoModel.from_pretrained(qwen_dir, dtype=torch.bfloat16, use_safetensors=True).to(device).eval()
    sd = load_file(str(projection)); proj = torch.nn.Linear(sd['weight'].shape[1], sd['weight'].shape[0]).to(device).eval()
    proj.load_state_dict(sd)

    @functools.lru_cache(256)
    def encode(prompt):
        h = qwen(**tok([prompt], return_tensors='pt', truncation=True, max_length=512).to(device)).last_hidden_state
        return proj((h.sum(1)/h.shape[1]).float())
    return encode


class KimodoBackend(SomaBackend):
    cs = cs
    model_name = MODEL
    min_steps = 10
    max_steps = 100
    default_steps = 50

    def __init__(self, device, half='none', fast_sampler=False, warm_prompts=(), lora=None, encode=None, english=lambda prompt: prompt):
        """encode(prompt) -> its text vector [1, TEXT_DIM] on device, and english(prompt) -> the English it embeds, in place
        of the Qwen3-8B text path."""
        self.device = device
        self.model = load_on(device, lambda d: load_model(MODEL, device=d, text_encoder=NoText()))
        if lora is not None:
            lora = torch.load(io.BytesIO(Path(lora).read_bytes()), map_location='cpu', weights_only=True)
            merge_lora(self.model.denoiser.model, lora['config'], lora['tensors'])  # before patch_denoiser casts to fp16
            self.lora = {'name': lora['config']['name']}
        patch_denoiser(self.model, half, fast_sampler)
        self.sk = self.model.skeleton
        self._encode, self.english = encode or qwen_encoder(device), english
        self._reference()
        with torch.inference_mode():
            for prompt in warm_prompts:
                self._encode(prompt)

    def _reference(self):
        """Effectors are reached from the public right-hand example's first frame."""
        ref = next(c for c in cs.load_constraints_lst(str(EXAMPLE), self.sk) if c.name == 'right-hand')
        self._set_reference(ref.global_joints_positions[:1].to(self.device).float(), ref.global_joints_rots[:1].to(self.device).float())

    def _headings(self, yaws):
        return [[math.cos(yaw), math.sin(yaw)] for yaw in yaws]

    def _placed(self, constraint):
        return to_device(constraint, self.device)

    def _part(self, feat, frames, steps, weights, heading, obs, mask):
        """The normalized features [1, frames, D] of one part; feat None: an empty prompt."""
        dev, text = self.device, feat is not None
        return self.model._generate([''], frames, steps, torch.ones(1, frames, device=dev, dtype=torch.bool), heading, mask, obs,
                                    cfg_weight=list(weights) if text else [0., weights[1]], cfg_type='separated',
                                    text_feat=feat if text else torch.zeros(1, 1, TEXT_DIM, device=dev),
                                    text_pad_mask=torch.full((1, 1), text, device=dev), progress_bar=lambda x: x)
