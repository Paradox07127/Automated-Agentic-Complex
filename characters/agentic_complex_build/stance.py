"""Body stance of a baked clip at its first and last frame, measured against the rig's bind pose, which stands: heights are above
the rig root's plane y=0, the pelvis the humanoid hips, the ankles the feet."""
import numpy as np

from .common import need
from .mmd import rotation
from .mmd.rig_math import humanoid_ids

# LIFTED stances are never measured: a config names them per clip.
LIFTED = ('air', 'boss')
STANCES = ('stand', 'sit', 'floor', 'lie') + LIFTED
# Pelvis above the lower ankle / bind from here is standing; the pelvis alone cannot tell it from sitting on a high table.
STAND_LEG = .85
FLOOR_PELVIS = .35  # pelvis height / bind below this is on the ground
LIE_TORSO_DEGREES = 35  # a lying pelvis-to-head axis is at most this far from horizontal ...
LIE_HEAD = .40  # ... and the head below this fraction of its bind height (a deep forward bend keeps it higher)
BONES = ('hips', 'head', 'leftFoot', 'rightFoot')


class Rig:
    def __init__(self, document, humanoid=None):
        need(document.get('schema') == 'metal-actor-rig-v1', 'stance_unsupported_rig')
        nodes = document['nodes']
        self.parent = [n['parent'] for n in nodes]
        need(all(n['index'] == i and -1 <= p < i for i, (n, p) in enumerate(zip(nodes, self.parent))), 'stance_rig_not_parent_first')
        found = humanoid_ids(humanoid, [n['path'] for n in nodes])
        self.bones = [found[bone] for bone in BONES]
        self.rotations, self.positions, self.scales = (np.array([n[k] for n in nodes], dtype=float) for k in ['rotation', 'position', 'scale'])
        self.reference = self.measure(self.ends(self.rotations[None], self.positions[None]))[0]
        pelvis, head, foot, elevation = self.reference
        need(pelvis > 0 and pelvis-foot > 0 and head > pelvis and elevation >= 90-LIE_TORSO_DEGREES, 'stance_bind_pose_is_not_standing')

    def ends(self, rotations, positions, scales=None):
        """World matrices [2, nodes, 4, 4] of the first and last of local TRS samples [frames, nodes, 4|3] in rig node order,
        rotations xyzw; the rig's scales where `scales` is None."""
        rotations, positions = (np.asarray(v, dtype=float)[[0, -1]] for v in (rotations, positions))
        need(rotations.ndim == 3 and rotations.shape[1:] == (len(self.parent), 4) and positions.shape == rotations.shape[:2]+(3,),
             'stance_pose_shape')
        scales = np.broadcast_to(self.scales, positions.shape) if scales is None else np.asarray(scales, dtype=float)[[0, -1]]
        need(scales.shape == positions.shape, 'stance_pose_shape')
        need(np.isfinite(rotations).all() and np.isfinite(positions).all() and np.isfinite(scales).all(), 'stance_pose_nonfinite')
        need((np.linalg.norm(rotations, axis=-1) > 1e-8).all(), 'stance_pose_zero_rotation')
        local = np.zeros(rotations.shape[:-1]+(4, 4))
        local[..., :3, :3] = rotation.as_matrix(rotations)*scales[..., None, :]
        local[..., :3, 3] = positions
        local[..., 3, 3] = 1
        world = np.empty_like(local)
        for i, p in enumerate(self.parent):
            world[:, i] = local[:, i] if p < 0 else world[:, p] @ local[:, i]
        return world

    def measure(self, world):
        """[frames, 4]: pelvis, head and lower-ankle heights, and the torso's elevation from horizontal in degrees."""
        p = world[:, self.bones][..., :3, 3]
        axis = p[:, 1]-p[:, 0]
        length = np.linalg.norm(axis, axis=-1)
        need((length > 1e-6).all(), 'stance_pose_degenerate_torso')
        elevation = np.degrees(np.arcsin(np.clip(np.abs(axis[:, 1])/length, 0, 1)))
        return np.stack([p[:, 0, 1], p[:, 1, 1], np.minimum(p[:, 2, 1], p[:, 3, 1]), elevation], -1)

    def classify(self, measured):
        pelvis, head, foot, elevation = measured
        rest_pelvis, rest_head, rest_foot, _ = self.reference
        if elevation <= LIE_TORSO_DEGREES and head/rest_head < LIE_HEAD:
            return 'lie'
        if pelvis/rest_pelvis < FLOOR_PELVIS:
            return 'floor'
        return 'stand' if (pelvis-foot)/(rest_pelvis-rest_foot) >= STAND_LEG else 'sit'


def stances(rig_document, rotations, positions, scales=None, humanoid=None):
    """(stance_start, stance_end) of local TRS samples [frames, nodes, 4|3] in rig node order."""
    rig = Rig(rig_document, humanoid)
    return tuple(rig.classify(row) for row in rig.measure(rig.ends(rotations, positions, scales)))
