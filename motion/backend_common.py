"""What the ARDY and Kimodo backends share: device helpers, the torch Qwen3-8B text path, root placement and the 2-bone
effector IK on a SOMA-30 reference pose. Imports neither ardy nor kimodo: the Windows venv has only ardy."""
import json
import math
import os
from pathlib import Path

import numpy as np
import torch
from safetensors import safe_open
from safetensors.torch import load_file
from transformers import AutoModel, AutoTokenizer

from acts import travels

TEXT_DIM = 4096
# (upper, middle, end) joints the effector IK bends; a Hips effector moves the whole reference pose.
LIMBS = {'LeftHand': ('LeftArm', 'LeftForeArm', 'LeftHand'), 'RightHand': ('RightArm', 'RightForeArm', 'RightHand'),
         'LeftFoot': ('LeftLeg', 'LeftShin', 'LeftFoot'), 'RightFoot': ('RightLeg', 'RightShin', 'RightFoot')}
CACHE = 256  # encoded prompts kept; the oldest goes first
STOPPING_S = 0.4  # how long she would go on at her last speed in the way she needs to stop
STOPPED = 30  # frames from an act's start by which she stands
JOINED = 5  # frames a part shares with the one before, Kimodo's own num_transition_frames


class NoText:
    def __call__(self, texts):
        raise RuntimeError('text vectors are injected; the model loads no text encoder')


def swing(a, b):
    """Shortest rotation taking direction a to direction b (gen_geom.py), as sin and 1 - cos about a unit axis across a,
    which keeps it exact near opposite directions; exactly opposite ones turn about any axis across a."""
    a = a/torch.linalg.norm(a); b = b/torch.linalg.norm(b); v = torch.linalg.cross(a, b); c = torch.dot(a, b)
    u = v - a*torch.dot(a, v)  # a's part of the rounded cross product would tilt a half turn's axis
    if torch.linalg.norm(u) <= 1e-12:
        u = torch.linalg.cross(a, torch.tensor([0.0, 1.0, 0.0] if torch.abs(a[0]) >= 0.9 else [1.0, 0.0, 0.0],
                                               device=a.device, dtype=a.dtype))
    u = u/torch.linalg.norm(u); z = u[0]*0
    K = torch.stack([torch.stack([z, -u[2], u[1]]), torch.stack([u[2], z, -u[0]]), torch.stack([-u[1], u[0], z])])
    return torch.eye(3, device=a.device, dtype=a.dtype) + torch.linalg.norm(v)*K + (1-c)*K @ K


def yaw_rotation(angle, device):
    """Rotation about +Y that raises the SOMA heading angle (atan2 of the right-to-left hip vector) by angle."""
    c, s = math.cos(angle), math.sin(angle)
    return torch.tensor([[c, 0, s], [0, 1, 0], [-s, 0, c]], dtype=torch.float32, device=device)


def sync(device):
    """Wait for the work queued on device, so a timer around it measures the work."""
    if device == 'cuda':
        torch.cuda.synchronize()
    elif device == 'mps':
        torch.mps.synchronize()


def load_on(device, load):
    """load(device); for MPS, which has no float64, load('cpu') with its float64 buffers and parameters (neutral joints,
    normalization stats) cast to float32, then moved."""
    if device != 'mps':
        return load(device)
    model = load('cpu')
    for m in model.modules():
        for k, b in list(m._buffers.items()):
            if b is not None and b.dtype == torch.float64:
                m._buffers[k] = b.float()
        for k, p in list(m._parameters.items()):
            if p is not None and p.dtype == torch.float64:
                m._parameters[k] = torch.nn.Parameter(p.float(), requires_grad=p.requires_grad)
    model.to(device)
    model.device = device
    return model


def qwen_paths():
    """(Qwen3-8B directory, projection safetensors) named by MOTION_QWEN and MOTION_QWEN_PROJECTION."""
    return Path(os.environ['MOTION_QWEN']), Path(os.environ['MOTION_QWEN_PROJECTION'])


def load_qwen(device, mmap_vocab):
    """(tokenizer, Qwen3-8B, its vocabulary slice when mmap_vocab else None, projection) on device. The slice lies over
    embed_tokens.weight in its mmap'd safetensors shard; rows are read on demand."""
    qwen_dir, projection = qwen_paths()
    tok = AutoTokenizer.from_pretrained(qwen_dir); tok.padding_side = 'left'
    if tok.pad_token is None: tok.pad_token = tok.eos_token
    qwen = AutoModel.from_pretrained(qwen_dir, dtype=torch.bfloat16, use_safetensors=True, trust_remote_code=False)
    vocab = None
    if mmap_vocab:  # dropped before the move, so the table never reaches the device
        index = json.loads((qwen_dir/'model.safetensors.index.json').read_text(encoding='utf-8'))['weight_map']
        key = next(k for k in index if k.endswith('embed_tokens.weight'))
        vocab = safe_open(str(qwen_dir/index[key]), 'pt', device='cpu').get_slice(key)
        qwen.embed_tokens.weight.data = torch.empty(0, TEXT_DIM, dtype=torch.bfloat16)
    qwen = qwen.to(device).eval()
    sd = load_file(str(projection)); proj = torch.nn.Linear(sd['weight'].shape[1], sd['weight'].shape[0]).to(device).eval()
    proj.load_state_dict(sd)
    return tok, qwen, vocab, proj


def encode_qwen(tok, qwen, vocab, proj, prompt, device):
    """[1, 4096] Qwen3-8B mean-pooled last hidden state of prompt through the projection."""
    x = tok([prompt], return_tensors='pt', truncation=True, max_length=512)
    if vocab is None:
        x = x.to(device); h = qwen(**x).last_hidden_state
    else:
        rows = torch.cat([vocab[i:i+1] for i in x['input_ids'][0].tolist()])[None].to(device)
        x = x.to(device); h = qwen(inputs_embeds=rows, attention_mask=x['attention_mask']).last_hidden_state
    m = x['attention_mask'].unsqueeze(-1).to(h.dtype)
    return proj(((h*m).sum(1)/m.sum(1).clamp(min=1e-9)).float())


def remember(cache, prompt, feat):
    """feat, kept in cache under prompt; the oldest entry goes first past CACHE entries."""
    if len(cache) >= CACHE:
        del cache[next(iter(cache))]
    cache[prompt] = feat
    return feat


def cached_encode(cache, tok, qwen, vocab, proj, prompt, device):
    """encode_qwen of prompt, from cache when it is there, else kept in it."""
    if prompt in cache:
        return cache[prompt]
    return remember(cache, prompt, encode_qwen(tok, qwen, vocab, proj, prompt, device))


def skeleton_doc(sk):
    """The /v1/skeleton document of skeleton sk."""
    return {'name': sk.name, 'names': list(sk.bone_order_names), 'parents': sk.joint_parents.cpu().tolist(),
            'neutral_joints': sk.neutral_joints.cpu().tolist(), 'root_idx': sk.root_idx, 'foot_indices': list(sk.foot_joint_idx),
            'hand_index': sk.bone_index[sk.right_hand_joint_names[0]]}


def placement(root, frame):
    """Root (x, z, heading) at frame, linear between the root keys; the origin facing heading 0 without keys."""
    keys = sorted(root, key=lambda k: k['frame']); turns = [k for k in keys if k['yaw'] is not None]
    x = np.interp(frame, [k['frame'] for k in keys], [k['x'] for k in keys]) if keys else 0.
    z = np.interp(frame, [k['frame'] for k in keys], [k['z'] for k in keys]) if keys else 0.
    yaw = np.interp(frame, [k['frame'] for k in turns], [k['yaw'] for k in turns]) if turns else 0.
    return float(x), float(z), float(yaw)


def effector_pose(sk, ref_pos, ref_rot, ref_heading, effector, root, device):
    """(global positions, global rotations) [1, 30, ...] of the reference pose placed at the root and bent to reach the
    effector's target (gen_geom.py)."""
    joint, frame = effector['joint'], effector['frame']
    x, z, yaw = placement(root, frame)
    R = yaw_rotation(yaw-ref_heading, device)
    pos = ref_pos @ R.T+torch.tensor([x, 0.0, z], device=device); rot = R @ ref_rot
    target = torch.tensor(effector['pos'], dtype=torch.float32, device=device)
    if joint == 'Hips':
        return pos-pos[:, sk.root_idx:sk.root_idx+1]+target, rot
    a, b, c = (sk.bone_index[n] for n in LIMBS[joint])
    a0, b0, c0 = pos[0, a], pos[0, b], pos[0, c]; l1 = torch.linalg.norm(b0-a0); l2 = torch.linalg.norm(c0-b0)
    d = target-a0; dist = torch.linalg.norm(d)
    if not abs(float(l1-l2)) < float(dist) <= float(l1+l2):
        raise ValueError(f'{joint} target at frame {frame} is out of reach: {float(dist):.3f} m from {LIMBS[joint][0]}, limb {float(l1+l2):.3f} m')
    d = d/dist
    along = (l1*l1-l2*l2+dist*dist)/(2*dist); height = torch.sqrt((l1*l1-along*along).clamp_min(0))
    # Bend in the reference limb's own plane: the middle joint's offset from the upper-to-end line.
    line = c0 - a0
    line_norm = torch.linalg.norm(line)
    if line_norm > 1e-8:
        line = line / line_norm
        bend = b0 - a0 - line * torch.dot(b0 - a0, line)
    else:
        bend = torch.zeros_like(d)
    hint = bend - d * torch.dot(bend, d)
    hint_norm = torch.linalg.norm(hint)
    if hint_norm <= 1e-8:
        axis = torch.tensor([0.0, 1.0, 0.0], device=device, dtype=d.dtype)
        if torch.abs(d[1]) >= 0.9:
            axis = torch.tensor([1.0, 0.0, 0.0], device=device, dtype=d.dtype)
        hint = torch.linalg.cross(d, axis)
        hint_norm = torch.linalg.norm(hint)
    hint = hint / hint_norm
    middle = a0 + d * along + hint * height
    trot = rot.clone(); trot[0, a] = swing(b0-a0, middle-a0) @ rot[0, a]; trot[0, b] = swing(c0-b0, target-middle) @ rot[0, b]
    rot, pos, _ = sk.fk(sk.global_rots_to_local_rots(trot), pos[:, sk.root_idx])
    assert torch.linalg.norm(pos[0, c]-target) < 1e-4, 'reference FK must reproduce the effector target'
    return pos, rot


def keyframe_tensors(keyframes, device, frame_device=None):
    """(frame indices on frame_device, joint positions, rotations) of the parsed keyframes."""
    frames = torch.tensor([k['frame'] for k in keyframes], dtype=torch.long, device=frame_device)
    pos = torch.tensor([k['joints'] for k in keyframes], dtype=torch.float32, device=device)
    rot = torch.tensor([k['rotations'] for k in keyframes], dtype=torch.float32, device=device)
    return frames, pos, rot


def to_numpy(out):
    """The tensors of motion_rep.inverse's output as float32 (floating) numpy arrays."""
    return {k: (v.float() if v.is_floating_point() else v).cpu().numpy() for k, v in out.items() if torch.is_tensor(v)}


def make_parts(backend, cs, segments, feats, steps, weights, root, effectors, keyframes):
    """The unnormalized features [1, frames, D] of the segments (prompt, frames) as one motion, joined as Kimodo's own
    _multiprompt does: each part is made anew, held to the last JOINED frames of the one before, and blended into them. Going
    on from a longer history instead, ARDY keeps standing as that history does. cs: the model's constraints module;
    constraint frames count from the first segment's start."""
    rep, dev, sk = backend.model.motion_rep, backend.device, backend.sk
    parts, start = [], 0
    for (text, frames), feat in zip(segments, feats):
        before, total = (JOINED, JOINED+frames) if parts else (0, frames)
        # Every root key counts from this part's start too: an effector is placed on the whole route.
        route, own_effectors, own_keyframes = ([dict(k, frame=k['frame']-start+before) for k in keys] for keys in (root, effectors, keyframes))
        own_root, own_effectors, own_keyframes = ([k for k in keys if before <= k['frame'] < before+frames]
                                                  for keys in (route, own_effectors, own_keyframes))
        if parts:
            last = rep.inverse(parts[-1][:, -JOINED:], is_normalized=False)
            pos, rot, ground = last['posed_joints'][0], last['global_rot_mats'][0], last['smooth_root_pos'][0][..., [0, 2]]
            # An act on the spot after a walk would be done walking on, unless a root, full-body or Hips key places her.
            if not (own_root or own_keyframes or any(e['joint'] == 'Hips' for e in own_effectors)
                    or (text.strip() and travels(backend.english(text)))):
                x, z = (ground[-1]+(ground[-1]-ground[0])/(JOINED-1)*30*STOPPING_S).tolist()
                own_root = [{'frame': before+f, 'x': x, 'z': z, 'yaw': None}
                            for f in sorted({min(STOPPED, frames-1), *range(STOPPED, frames, 30), frames-1})]
        held = (backend._root(own_root)+[backend._effector(e, route or own_root) for e in own_effectors]
                + backend._keyframes(own_keyframes))
        heading = torch.zeros(1, device=dev)
        if parts:
            shared = torch.arange(JOINED)
            held = [backend._placed(cs.FullBodyConstraintSet(sk, shared, pos, rot, ground)),
                    backend._placed(cs.EndEffectorConstraintSet(sk, shared, pos, rot, ground,
                                                                joint_names=['LeftHand', 'RightHand', 'LeftFoot', 'RightFoot']))]+held
            facing = cs.compute_global_heading(pos[:1], sk)[0]
            heading = torch.atan2(facing[1], facing[0])[None]
        obs = mask = None
        if held:
            obs, mask = rep.create_conditions_from_constraints_batched([held], torch.tensor([total], device=dev),
                                                                       to_normalize=not parts, device=dev)
        if parts:  # a part is made from the origin
            obs = rep.normalize(rep.translate_2d(obs, -ground[:1])*mask)
        made = rep.unnormalize(backend._part(feat, total, steps, weights, heading, obs, mask).float())
        if parts:
            made = rep.translate_2d(made, ground[:1])
            old = torch.linspace(1, 0, JOINED, device=dev)[:, None]
            parts[-1] = torch.cat([parts[-1][:, :-JOINED], parts[-1][:, -JOINED:]*old+made[:, :JOINED]*(1-old)], 1)
        parts.append(made[:, before:])
        start += frames
    return torch.cat(parts, 1)
