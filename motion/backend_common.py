"""What the ARDY and Kimodo backends share. Imports neither ardy nor kimodo: the Windows venv has only ardy."""
import sys
import time
import types

import torch

TEXT_DIM = 4096
LIMBS = ('LeftHand', 'RightHand', 'LeftFoot', 'RightFoot')
STOPPING_S = 0.4  # how long she would go on at her last speed in the way she needs to stop
STOPPED = 30  # frames from an act's start by which she stands
JOINED = 5  # frames a part shares with the one before, Kimodo's own num_transition_frames


def skip_llm2vec(package):
    """Before package's model is imported: its LLM2Vec encoder, never used here, would import peft for over a second."""
    sys.modules[f'{package}.model.llm2vec'] = types.SimpleNamespace(LLM2VecEncoder=None)


class NoText:
    def __call__(self, texts):
        raise RuntimeError('text vectors are injected; the model loads no text encoder')


def load_on(device, load):
    """load(device); MPS has no float64, which some of the models' buffers are."""
    if device != 'mps':
        return load(device)
    model = load('cpu').float().to(device)
    model.device = device
    return model


class SomaBackend:
    """A model that generates SOMA-30 motions with KimodoMotionRep features. A subclass sets cs (its package's constraints
    module), device, model, sk and text (a LazyTextEncoder), calls _set_skeleton, and has _headings(yaws) -> what cs takes for
    them, and _part."""
    default_weights = (2.0, 2.0)  # text, path
    join_weight = None  # in place of the path's for a part without constraints, which is held to the part before alone
    max_segments = 4
    constraints = True
    lora = None  # {'name'} of the merged LoRA

    def _encode(self, prompt):
        """[1, TEXT_DIM] on device."""
        return torch.from_numpy(self.text.encode(prompt)).to(self.device)[None]

    def _set_skeleton(self):
        """Makes the skeleton document from sk."""
        sk = self.sk
        self.skeleton = {'name': sk.name, 'names': list(sk.bone_order_names), 'parents': sk.joint_parents.cpu().tolist(),
                         'neutral_joints': sk.neutral_joints.cpu().tolist(), 'root_idx': sk.root_idx,
                         'foot_indices': list(sk.foot_joint_idx), 'hand_index': sk.bone_index[sk.right_hand_joint_names[0]]}

    def generate(self, segments, seed, steps, weights, root):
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
            out = self.model.motion_rep.inverse(self._parts(segments, feats, steps, weights, root),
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

    def _parts(self, segments, feats, steps, weights, root):
        """The unnormalized features [1, frames, D] of the segments (prompt, frames) as one motion, joined as Kimodo's own
        _multiprompt does: each part is made anew, held to the last JOINED frames of the one before, and blended into them.
        Going on from a longer history instead, ARDY keeps standing as that history does."""
        rep, dev, sk, cs = self.model.motion_rep, self.device, self.sk, self.cs
        parts, start = [], 0
        for (text, frames), feat in zip(segments, feats):
            before, total = (JOINED, JOINED+frames) if parts else (0, frames)
            own_root = [dict(k, frame=k['frame']-start+before) for k in root if start <= k['frame'] < start+frames]
            held_by = self.join_weight if parts and not own_root and self.join_weight is not None else weights[1]
            if parts:
                last = rep.inverse(parts[-1][:, -JOINED:], is_normalized=False)
                pos, rot, ground = last['posed_joints'][0], last['global_rot_mats'][0], last['smooth_root_pos'][0][..., [0, 2]]
                # An act on the spot after a walk would be done walking on, unless a root key places her.
                if not (own_root or (text.strip() and self.text.travels(text))):
                    x, z = (ground[-1]+(ground[-1]-ground[0])/(JOINED-1)*30*STOPPING_S).tolist()
                    own_root = [{'frame': before+f, 'x': x, 'z': z, 'yaw': None}
                                for f in sorted({min(STOPPED, frames-1), *range(STOPPED, frames, 30), frames-1})]
            held = self._root(own_root)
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
            made = rep.unnormalize(self._part(feat, total, steps, (weights[0], held_by), heading, obs, mask).float())
            if parts:
                made = rep.translate_2d(made, ground[:1])
                old = torch.linspace(1, 0, JOINED, device=dev)[:, None]
                parts[-1] = torch.cat([parts[-1][:, :-JOINED], parts[-1][:, -JOINED:]*old+made[:, :JOINED]*(1-old)], 1)
            parts.append(made[:, before:])
            start += frames
        return torch.cat(parts, 1)
