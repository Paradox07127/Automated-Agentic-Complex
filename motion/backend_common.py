"""What the ARDY and Kimodo backends share. Imports neither ardy nor kimodo: the Windows venv has only ardy."""
import math
import sys
import time
import types

import numpy as np
import torch

from acts import travels

TEXT_DIM = 4096
# (upper, middle, end) joints the effector IK bends; a Hips effector moves the whole reference pose.
LIMBS = {'LeftHand': ('LeftArm', 'LeftForeArm', 'LeftHand'), 'RightHand': ('RightArm', 'RightForeArm', 'RightHand'),
         'LeftFoot': ('LeftLeg', 'LeftShin', 'LeftFoot'), 'RightFoot': ('RightLeg', 'RightShin', 'RightFoot')}
STOPPING_S = 0.4  # how long she would go on at her last speed in the way she needs to stop
STOPPED = 30  # frames from an act's start by which she stands
JOINED = 5  # frames a part shares with the one before, Kimodo's own num_transition_frames


def skip_llm2vec(package):
    """Before package's model is imported: its LLM2Vec encoder, never used here, would import peft for over a second."""
    sys.modules[f'{package}.model.llm2vec'] = types.SimpleNamespace(LLM2VecEncoder=None)


class NoText:
    def __call__(self, texts):
        raise RuntimeError('text vectors are injected; the model loads no text encoder')


def swing(a, b):
    """Shortest rotation taking direction a to direction b, as sin and 1 - cos about a unit axis across a, which keeps it
    exact near opposite directions; exactly opposite ones turn about any axis across a."""
    a = a/torch.linalg.norm(a); b = b/torch.linalg.norm(b); v = torch.linalg.cross(a, b); c = torch.dot(a, b)
    u = v - a*torch.dot(a, v)  # a's part of the rounded cross product would tilt a half turn's axis
    if torch.linalg.norm(u) <= 1e-12:
        u = across(a)
    u = u/torch.linalg.norm(u); z = u[0]*0
    K = torch.stack([torch.stack([z, -u[2], u[1]]), torch.stack([u[2], z, -u[0]]), torch.stack([-u[1], u[0], z])])
    return torch.eye(3, device=a.device, dtype=a.dtype) + torch.linalg.norm(v)*K + (1-c)*K @ K


def across(d):
    """A direction across the unit vector d."""
    return torch.linalg.cross(d, d.new_tensor([0.0, 1.0, 0.0] if torch.abs(d[1]) < 0.9 else [1.0, 0.0, 0.0]))


def load_on(device, load):
    """load(device); MPS has no float64, which some of the models' buffers are."""
    if device != 'mps':
        return load(device)
    model = load('cpu').float().to(device)
    model.device = device
    return model


def placement(root, frame):
    """Root (x, z, heading) at frame, linear between the root keys; the origin facing heading 0 without keys."""
    keys = sorted(root, key=lambda k: k['frame'])

    def at(key):
        known = [k for k in keys if k[key] is not None]
        return float(np.interp(frame, [k['frame'] for k in known], [k[key] for k in known])) if known else 0.
    return at('x'), at('z'), at('yaw')


class SomaBackend:
    """A model that generates SOMA-30 motions with KimodoMotionRep features. A subclass sets cs (its package's constraints
    module), device, model and sk, calls _set_reference, and has _encode(prompt) -> [1, TEXT_DIM] on device, english(prompt) ->
    the English that embeds, _headings(yaws) -> what cs takes for them, and _part."""
    supports_keyframes = True
    default_weights = (2.0, 2.0)  # text, path
    max_segments = 4
    lora = None  # {'name'} of the merged LoRA

    @property
    def styles(self):
        return [self.lora['name']] if self.lora else []

    def _set_reference(self, pos, rot):
        """Takes the pose [1, 30, ...] effectors are reached from, moved over the origin, and makes the skeleton document."""
        sk = self.sk
        over = pos[:, sk.root_idx].clone(); over[:, 1] = 0
        self.ref_pos, self.ref_rot = pos-over[:, None], rot
        hv = self.cs.compute_global_heading(self.ref_pos, sk)[0]
        self.ref_heading = float(torch.atan2(hv[1], hv[0]))
        self.skeleton = {'name': sk.name, 'names': list(sk.bone_order_names), 'parents': sk.joint_parents.cpu().tolist(),
                         'neutral_joints': sk.neutral_joints.cpu().tolist(), 'root_idx': sk.root_idx,
                         'foot_indices': list(sk.foot_joint_idx), 'hand_index': sk.bone_index[sk.right_hand_joint_names[0]]}

    def generate(self, segments, seed, steps, weights, root, effectors, keyframes=()):
        """(native SOMA-30 arrays with B=1, encode ms, generate ms) of the segments (prompt, frames) as one motion.
        Constraint frames count from the first segment's start."""
        def clock():
            if self.device != 'cpu':
                getattr(torch, self.device).synchronize()
            return time.perf_counter()*1e3
        with torch.inference_mode():
            t0 = clock()
            feats = [self._encode(text)[:, None] if text else None for text in (prompt.strip() for prompt, _ in segments)]
            t1 = clock()
            torch.manual_seed(seed)
            out = self.model.motion_rep.inverse(self._parts(segments, feats, steps, weights, root, effectors, keyframes),
                                                is_normalized=False)
            t2 = clock()
        arrays = {k: (v.float() if v.is_floating_point() else v).cpu().numpy() for k, v in out.items() if torch.is_tensor(v)}
        return arrays, t1-t0, t2-t1

    def _placed(self, constraint):
        """constraint with its tensors where the model reads them."""
        return constraint

    def _root(self, root):
        sets = []
        for keys in ([k for k in root if k['yaw'] is not None], [k for k in root if k['yaw'] is None]):
            if keys:
                heading = None if keys[0]['yaw'] is None else torch.tensor(self._headings([k['yaw'] for k in keys]), device=self.device)
                sets.append(self._placed(self.cs.Root2DConstraintSet(
                    self.sk, torch.tensor([k['frame'] for k in keys]),
                    torch.tensor([[k['x'], k['z']] for k in keys], device=self.device), global_root_heading=heading)))
        return sets

    def _effector(self, effector, root):
        """The end-effector constraint of the reference pose placed at the root and bent to reach the effector's target."""
        sk, device, joint, frame = self.sk, self.device, effector['joint'], effector['frame']
        x, z, yaw = placement(root, frame)
        c, s = math.cos(yaw-self.ref_heading), math.sin(yaw-self.ref_heading)
        R = torch.tensor([[c, 0, s], [0, 1, 0], [-s, 0, c]], device=device)
        pos = self.ref_pos @ R.T+torch.tensor([x, 0.0, z], device=device); rot = R @ self.ref_rot
        target = torch.tensor(effector['pos'], device=device)
        if joint == 'Hips':
            pos = pos-pos[:, sk.root_idx:sk.root_idx+1]+target
        else:
            a, b, c = (sk.bone_index[n] for n in LIMBS[joint])
            a0, b0, c0 = pos[0, a], pos[0, b], pos[0, c]; l1 = torch.linalg.norm(b0-a0); l2 = torch.linalg.norm(c0-b0)
            d = target-a0; dist = torch.linalg.norm(d)
            if not abs(float(l1-l2)) < float(dist) <= float(l1+l2):
                raise ValueError(f'{joint} target at frame {frame} is out of reach: {float(dist):.3f} m from {LIMBS[joint][0]}, limb {float(l1+l2):.3f} m')
            d = d/dist
            along = (l1*l1-l2*l2+dist*dist)/(2*dist); height = torch.sqrt((l1*l1-along*along).clamp_min(0))
            # Bend in the reference limb's own plane: the middle joint's offset from the upper-to-end line.
            line = (c0-a0)/torch.linalg.norm(c0-a0)
            bend = b0-a0-line*torch.dot(b0-a0, line)
            hint = bend-d*torch.dot(bend, d)
            if torch.linalg.norm(hint) <= 1e-8:
                hint = across(d)
            middle = a0+d*along+hint/torch.linalg.norm(hint)*height
            trot = rot.clone(); trot[0, a] = swing(b0-a0, middle-a0) @ rot[0, a]; trot[0, b] = swing(c0-b0, target-middle) @ rot[0, b]
            rot, pos, _ = sk.fk(sk.global_rots_to_local_rots(trot), pos[:, sk.root_idx])
        return self._placed(self.cs.EndEffectorConstraintSet(sk, torch.tensor([frame]), pos, rot, None, joint_names=[joint]))

    def _keyframes(self, keyframes):
        if not keyframes:
            return []
        return [self._placed(self.cs.FullBodyConstraintSet(self.sk, torch.tensor([k['frame'] for k in keyframes]),
                                                           torch.tensor([k['joints'] for k in keyframes], device=self.device),
                                                           torch.tensor([k['rotations'] for k in keyframes], device=self.device)))]

    def _parts(self, segments, feats, steps, weights, root, effectors, keyframes):
        """The unnormalized features [1, frames, D] of the segments (prompt, frames) as one motion, joined as Kimodo's own
        _multiprompt does: each part is made anew, held to the last JOINED frames of the one before, and blended into them.
        Going on from a longer history instead, ARDY keeps standing as that history does."""
        rep, dev, sk, cs = self.model.motion_rep, self.device, self.sk, self.cs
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
                        or (text.strip() and travels(self.english(text)))):
                    x, z = (ground[-1]+(ground[-1]-ground[0])/(JOINED-1)*30*STOPPING_S).tolist()
                    own_root = [{'frame': before+f, 'x': x, 'z': z, 'yaw': None}
                                for f in sorted({min(STOPPED, frames-1), *range(STOPPED, frames, 30), frames-1})]
            held = self._root(own_root)+[self._effector(e, route or own_root) for e in own_effectors]+self._keyframes(own_keyframes)
            heading = torch.zeros(1, device=dev)
            if parts:
                shared = torch.arange(JOINED)
                held = [self._placed(cs.FullBodyConstraintSet(sk, shared, pos, rot, ground)),
                        self._placed(cs.EndEffectorConstraintSet(sk, shared, pos, rot, ground, joint_names=list(LIMBS)))]+held
                facing = cs.compute_global_heading(pos[:1], sk)[0]
                heading = torch.atan2(facing[1], facing[0])[None]
            obs = mask = None
            if held:
                obs, mask = rep.create_conditions_from_constraints_batched([held], torch.tensor([total], device=dev),
                                                                           to_normalize=not parts, device=dev)
            if parts:  # a part is made from the origin
                obs = rep.normalize(rep.translate_2d(obs, -ground[:1])*mask)
            made = rep.unnormalize(self._part(feat, total, steps, weights, heading, obs, mask).float())
            if parts:
                made = rep.translate_2d(made, ground[:1])
                old = torch.linspace(1, 0, JOINED, device=dev)[:, None]
                parts[-1] = torch.cat([parts[-1][:, :-JOINED], parts[-1][:, -JOINED:]*old+made[:, :JOINED]*(1-old)], 1)
            parts.append(made[:, before:])
            start += frames
        return torch.cat(parts, 1)
