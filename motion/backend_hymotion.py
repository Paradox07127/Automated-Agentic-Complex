"""HY-Motion 1.0 or its Lite on cuda, mps or cpu. It moves a body of SMPL's 22 joints; what goes out is the same motion on SOMA-30,
in the arrays the other backends give. It takes no constraints; of several acts in a row each is made alone and joined to the one before."""
import time
from pathlib import Path

import numpy as np
import torch
from ardy.motion_rep.reps.kimodo_motionrep import KimodoMotionRep
from ardy.skeleton import SOMASkeleton30
from scipy.signal import savgol_filter

from hymotion import FEATURES, FRAMES, MotionTransformer, PromptEncoder

NAMES = {'hymotion': 'HY-Motion-1.0', 'hymotion-lite': 'HY-Motion-1.0-Lite'}
PARENTS = (-1, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 12, 13, 14, 16, 17, 18, 19)
# A SOMA-30 joint: the joint of the 22 whose turn it takes, and, where both bodies have the bone but at rest not in one direction,
# the joints of each at its far end.
BODY = {'Hips': (0,), 'Spine1': (3,), 'Spine2': (6,), 'Chest': (9,), 'Neck1': (12,), 'Neck2': (12,), 'Head': (15,), 'Jaw': (15,),
        'LeftEye': (15,), 'RightEye': (15,)}
for side, (collar, shoulder, elbow, wrist, hip, knee, ankle, toe) in (('Left', (13, 16, 18, 20, 1, 4, 7, 10)), ('Right', (14, 17, 19, 21, 2, 5, 8, 11))):
    BODY |= {f'{side}Shoulder': (collar,), f'{side}Arm': (shoulder, elbow, f'{side}ForeArm'), f'{side}ForeArm': (elbow, wrist, f'{side}Hand'),
             f'{side}Hand': (wrist,), f'{side}Leg': (hip, knee, f'{side}Shin'), f'{side}Shin': (knee, ankle, f'{side}Foot'),
             f'{side}Foot': (ankle,), f'{side}ToeBase': (toe,)}
# How high a joint is above the ground its part of the body rests on, metres.
ABOVE = {'ToeBase': .017, 'Foot': .067, 'Shin': .05, 'Hand': .03, 'ForeArm': .04, 'Hips': .1, 'Chest': .1, 'Head': .1}
STAND_M = .02  # a foot this little above the lower one stands too
AIR_M = .15  # with her lowest joint this much higher than ever in a motion nothing carries her: one that lies is higher than a toe that stands
SMOOTH = np.exp(-.5*np.arange(-4, 5)**2)  # frames
JOINED = 12  # frames in which an act fades into the next
FADE = ((t := (np.arange(JOINED)+1)/(JOINED+1))*t*(3-2*t))[:, None]


def shortest(a, b):
    """The smallest rotation that turns the direction a to b, which are not opposite."""
    a, b = a/np.linalg.norm(a), b/np.linalg.norm(b)
    v = np.cross(a, b)
    k = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3)+k+k @ k/(1+a @ b)


def rotations(six):
    """[..., 3, 3] of the two columns [..., 3, 2], which may be neither unit nor square to each other."""
    a = six[..., 0]/np.linalg.norm(six[..., 0], axis=-1, keepdims=True)
    b = six[..., 1]-np.sum(a*six[..., 1], -1, keepdims=True)*a
    b /= np.linalg.norm(b, axis=-1, keepdims=True)
    return np.stack((a, b, np.cross(a, b)), -1)


def smoothed(turns):
    """The mean rotation around each frame of [F, J, 3, 3], as the published pipeline takes it."""
    reach = len(SMOOTH)//2
    padded = np.concatenate((turns[:1].repeat(reach, 0), turns, turns[-1:].repeat(reach, 0)))
    u, _, v = np.linalg.svd(sum(w*padded[i:i+len(turns)] for i, w in enumerate(SMOOTH)))
    u[..., 2] *= np.linalg.det(u @ v)[..., None]
    return u @ v


def turned(made, yaw):
    """made [F, FEATURES] turned about the vertical through the origin."""
    c, s = np.cos(yaw), np.sin(yaw)
    turn, made = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]]), made.copy()
    made[:, :3] = made[:, :3] @ turn.T
    made[:, 3:9] = (turn @ made[:, 3:9].reshape(-1, 3, 2)).reshape(-1, 6)
    return made


class HyMotionBackend:
    min_steps, max_steps, default_steps = 20, 100, 50
    default_weights = (5.0, None)  # text; it follows no path
    max_segments = 4
    constraints = False
    lora = None

    def __init__(self, name, directory, device, text):
        """directory: server.py's HYMOTION_FILES; text: a LazyTextEncoder, which this makes one of a PromptEncoder."""
        self.model_name, self.device, self.text = NAMES[name], device, text
        self.dtype = torch.float32 if device == 'cpu' else torch.bfloat16

        text.load = lambda: PromptEncoder(directory, device, self.dtype)
        self.model = MotionTransformer(Path(directory) / 'motion.ckpt', device, self.dtype)
        self.joints = np.fromfile(Path(directory) / 'joints.bin', '<f4').reshape(-1, 3)[:len(PARENTS)].astype(float)
        self.sk = sk = SOMASkeleton30()
        self.rep = KimodoMotionRep(sk, 30)
        self.rest, self.index = sk.neutral_joints.numpy().astype(float), sk.bone_index
        self.skeleton = {'name': sk.name, 'names': list(sk.bone_order_names), 'parents': sk.joint_parents.tolist(),
                         'neutral_joints': sk.neutral_joints.tolist(), 'root_idx': sk.root_idx,
                         'foot_indices': list(sk.foot_joint_idx), 'hand_index': sk.bone_index[sk.right_hand_joint_names[0]]}
        self.bones = {name: shortest(self.rest[self.index[end[1]]]-self.rest[self.index[name]], self.joints[end[0]]-self.joints[joint])
                      for name, (joint, *end) in BODY.items() if end}
        leg = lambda at, *joints: sum(np.linalg.norm(at[b]-at[a]) for a, b in zip(joints, joints[1:]))  # noqa: E731
        self.scale = leg(self.rest, *(self.index[f'Left{part}'] for part in ('Leg', 'Shin', 'Foot')))/leg(self.joints, 1, 4, 7)

    def generate(self, segments, seed, steps, weights, root):
        """As SomaBackend's, without constraints."""
        with torch.inference_mode():
            t0 = time.perf_counter()
            read = iter(self.text.encode_all([text for text, _ in segments if text.strip()]))
            prompts = [tuple(part.to(self.device, self.dtype) for part in next(read)) if text.strip() else None for text, _ in segments]
            t1 = time.perf_counter()
            noise = torch.randn(len(segments), FRAMES, FEATURES, generator=torch.Generator().manual_seed(seed)).to(self.device)
            counts = [frames+JOINED for _, frames in segments[:-1]]+[segments[-1][1]]
            made, *rest = self.model.sample([part[:count] for part, count in zip(noise, counts)], prompts, steps, weights[0])
            for part in rest:
                made = self._joined(made, part)
            if not any(self.text.goes(text) for text, _ in segments):
                made = self._faced(made)
            motion = self._on_soma(made)
            t2 = time.perf_counter()
        return motion, (t1-t0)*1e3, (t2-t1)*1e3

    def _facing(self, frame):
        """The yaw of the hips in one frame [FEATURES]."""
        across = rotations(frame[3:9].reshape(3, 2)) @ (self.joints[1]-self.joints[2])
        return np.arctan2(-across[2], across[0])

    def _footing(self, made):
        """The yaws [F, 2] of the feet in made [F, FEATURES] and which of them [2] she stands on at the end, none in the air or over her hips.
        A foot's sideways axis tells its yaw: its toes point down or back as she kneels or lifts it behind her."""
        turns, at = rotations(made[:, 3:3+6*len(PARENTS)].reshape(len(made), -1, 3, 2)), made[:, None, :3].repeat(len(PARENTS), 1)
        for joint in range(1, len(PARENTS)):
            over = PARENTS[joint]
            at[:, joint] = at[:, over]+turns[:, over] @ (self.joints[joint]-self.joints[over])
            turns[:, joint] = turns[:, over] @ turns[:, joint]
        ankles, soles, low = [7, 8], [[7, 10], [8, 11]], at[..., 1].min(1)
        height = (at[-1, soles, 1]-self.joints[soles, 1]).min(1)  # of the ankle or the toe, over where it is at rest
        stands = (height <= height.min()+STAND_M) & (at[-1, ankles, 1] < at[-1, 0, 1]) & (low[-1] <= low.min()+AIR_M)
        return np.arctan2(-turns[:, ankles, 2, 0], turns[:, ankles, 0, 0]), stands

    def _faced(self, made):
        """made with the turn of the feet she stands on at the end taken back little by little; where she goes stays."""
        yaws, stands = self._footing(made)
        away = np.linspace(0, 1, len(made))
        away = away*away*(3-2*away)*np.angle(np.exp(1j*(yaws[0]-yaws[-1])[stands]).sum())
        return np.concatenate((made[:, :3], np.stack([turned(frame[None], yaw)[0, 3:] for frame, yaw in zip(made, away)])), 1)

    def _joined(self, before, after):
        """after placed where before stands JOINED frames from its end, facing the same way, the one fading into the other.
        Held to those frames while it is made instead, it jumps out of them: the model starts every motion standing."""
        at = before[-JOINED, :3]*(1, 0, 1)
        after = turned(after, self._facing(before[-JOINED])-self._facing(after[0]))
        after[:, :3] += at
        after[:JOINED] = before[-JOINED:]+(after[:JOINED]-before[-JOINED:])*FADE
        return np.concatenate((before[:-JOINED], after))

    def _on_soma(self, made):
        """The arrays, B=1, of the motion [F, FEATURES] of the 22 joints; it starts over the origin, its hips facing +z."""
        turns = smoothed(rotations(made[:, 3:3+6*len(PARENTS)].reshape(len(made), -1, 3, 2)))
        at = self.joints[0]+savgol_filter(made[:, :3], 11, 5, axis=0)
        for joint in range(1, len(PARENTS)):
            turns[:, joint] = turns[:, PARENTS[joint]] @ turns[:, joint]
        hips = at+(turns[:, 0] @ ((self.joints[1]+self.joints[2])/2-self.joints[0]))
        across = turns[0, 0] @ (self.joints[1]-self.joints[2])
        yaw = np.arctan2(-across[2], across[0])
        c, s = np.cos(yaw), np.sin(yaw)
        ahead = np.array([[c, 0, -s], [0, 1, 0], [s, 0, c]])
        turns, hips = ahead @ turns, hips @ ahead.T*self.scale
        sk, of = self.sk, self.index
        world = np.empty((len(made), len(self.rest), 3, 3))
        for name, joint in of.items():
            world[:, joint] = turns[:, BODY[name][0]] @ self.bones.get(name, np.eye(3)) if name in BODY else world[:, sk.joint_parents[joint]]
        root = hips-world[:, 0] @ ((self.rest[of['LeftLeg']]+self.rest[of['RightLeg']])/2-self.rest[0])
        root[:, [0, 2]] -= root[0, [0, 2]]
        world, root = torch.from_numpy(world).float(), torch.from_numpy(root).float()
        local = sk.global_rots_to_local_rots(world)
        _, joints, _ = sk.fk(local, root)
        root[:, 1] -= min((joints[:, joint, 1].min()-high for name, joint in of.items() for part, high in ABOVE.items() if name.endswith(part)))
        features = self.rep(local[None], root[None], to_normalize=False)
        return {k: v.numpy() for k, v in self.rep.inverse(features, is_normalized=False).items()}
