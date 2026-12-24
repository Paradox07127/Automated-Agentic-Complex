"""Retarget one generated SOMA-30 npz at runtime into an in-place metal-actor-clip-v1 document and its EFKEY001 keys."""
import io

import numpy as np
from .common import need
from .import_generated import KIND, FPS, SomaToRig, check_skeleton, contact_intervals, read_motion
from .import_vmd import encode_clip, package_rig
from . import secondary_fit, style_retarget
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import bone

TRACKS = 'endfield-generated-tracks/v1'
MIRROR = np.array([-1., 1, 1])
# kind: (its name, the ankle spread over hip width, the most a foot moves for it in metres). The authored turn clips' medians
# are 1.41-1.45.
SPREADS = dict(turn=('turn-stance', 1.45, .10), walk=('walk-stance', 1.40, .08), perform=('stand-stance', 1.55, .06))
PATH_MIN_M, PATH_MIN_DEG = 0.05, 5.0  # a perform that goes and turns no farther than this stays in place
HEADING_BLUR_S = 0.15  # s, sigma: a path's heading follows her turns and leaves the pelvis its sway


def skin_quality(model, rig_doc, q, t):
    """skin_offset_ratio: the largest distance of a secondary bone's local position t (F, N, 3) from rest over 1.5 times its
    farthest in the character's own clips plus 1 cm; skin_step_deg: the largest turn of a node's local rotation q (F, N, 4)
    between frames; skin_node: the node worst on either, its step over 60 degrees."""
    names = secondary_fit.node_names(rig_doc)
    rest = np.array([n['position'] for n in rig_doc['nodes']], float)
    ratio = np.zeros(len(names))
    for name, reach in model['envelope'].items():
        j = names.index(name)
        ratio[j] = np.linalg.norm(t[:, j]-rest[j], axis=-1).max()/(reach*1.5+.01)
    step = np.degrees(2*np.arccos(np.clip(np.abs(np.sum(q[1:]*q[:-1], -1)), 0, 1))).max(0, initial=0.)
    return dict(skin_offset_ratio=float(ratio.max()), skin_step_deg=float(step.max()),
                skin_node=names[int(np.argmax(np.maximum(ratio, step/60)))])


def _heading(xyz, si):
    """The hip vector's heading per frame, radians from frame 0, unwrapped, positive to her left, about Kimodo +Y."""
    d = xyz[:, si['RightLeg']]-xyz[:, si['LeftLeg']]
    theta = np.unwrap(np.arctan2(d[:, 2], -d[:, 0])); return theta-theta[0]


def path_of(root, theta):
    """(path, yaw) of a motion that goes somewhere, None for one that stays in place. root (F, 3): the smoothed root's
    travel from frame 0 in the rig root, metres; theta: _heading's. path (F, 2): that travel's x and z; yaw (F,): theta
    without the pelvis's sway, 0 at frame 0."""
    path = root[:, [0, 2]]
    k = np.arange(-round(3*HEADING_BLUR_S*FPS), round(3*HEADING_BLUR_S*FPS)+1); w = np.exp(-.5*(k/(HEADING_BLUR_S*FPS))**2)
    yaw = np.convolve(np.pad(theta, len(k)//2, mode='edge'), w/w.sum(), 'valid'); yaw = yaw-yaw[0]
    moves = np.hypot(*path.T).max() > PATH_MIN_M or np.degrees(np.abs(yaw)).max() > PATH_MIN_DEG
    return (path, yaw) if moves else None


class LiveRetarget:
    def __init__(self, package, cache_dir):
        """package: the character_library Package of the target character."""
        self.rig_doc, self.rig_package = package_rig(package); self.rig = NativeRig(self.rig_doc, package_humanoid(package))
        self.secondary = secondary_fit.load(package, cache_dir)
        self.reference = style_retarget.rig_reference(package); self.stand = style_retarget.load_stand()
        self.sk = self.convert = None

    def skeleton(self, doc):
        self.sk = sk = check_skeleton(doc); self.convert = SomaToRig(self.rig, doc, self.stand, self.reference)

    def to_soma(self, value):
        """A rig root point (Unity, metres) as a SOMA point list (metres), or a yaw (degrees, positive toward +x) as
        SOMA degrees (positive toward her left)."""
        if np.ndim(value) == 0: return -float(value)
        ret = self.convert.ret
        return (ret.C.T@(np.asarray(value, float)*MIRROR)/ret.scale).tolist()

    def heading(self, npz_bytes):
        """Slot 0's heading per frame in degrees from frame 0, unwrapped, positive to her left: a turn's yaw track negated."""
        xyz, _, _ = read_motion(io.BytesIO(npz_bytes), 0, len(self.sk['names']))
        return np.degrees(_heading(xyz, self.convert.ret.si)).tolist()

    def clip(self, npz_bytes, motion_id, kind='perform', *, model):
        """(meta, keys, tracks) of slot 0 of the npz, named motion_id; kind: of SPREADS; tracks is the
        endfield-generated-tracks/v1 document, None for a perform that stays in place; the clip holds none of a track's travel
        or turn. model: the model the service's health names or None."""
        xyz, rot, contacts = read_motion(io.BytesIO(npz_bytes), 0, len(self.sk['names']))
        ret = self.convert.ret; F = len(xyz); hips = self.rig.hips
        if kind != 'turn':
            with np.load(io.BytesIO(npz_bytes), allow_pickle=False) as data: smooth = data['smooth_root_pos'][0].astype(float)
            need(smooth.shape == (F, 3) and np.isfinite(smooth).all(), 'invalid_smooth_root')
            step = smooth-smooth[0]; step[:, 1] = 0
            root = ret.scale*step@ret.C.T*MIRROR
        moving = path_of(root, _heading(xyz, ret.si)) if kind == 'perform' else None
        Q, T, bake_info = self.convert.bake(xyz, rot, contacts, strip_hips_drift=kind == 'perform' and moving is None)
        stance, spread, shift = SPREADS[kind]
        Q = style_retarget.narrow_stance(self.rig, Q, T, contacts, self.convert.ankle_column, spread, shift)
        Q = style_retarget.upright_neck_guard(self.rig, Q, T)
        style_ik = [stance, 'neck-guard']
        if kind == 'perform':
            Q = style_retarget.free_arms(self.rig, Q, T, FPS, self.convert.twist)
            style_ik.append('arms')
        tracks = None if kind == 'perform' and moving is None else dict(
            schema=TRACKS, id=motion_id, kind=kind, rate_hz=FPS,
            contacts={side: [[first/FPS, last/FPS] for first, last in contact_intervals(contacts[:, self.convert.ankle_column[side]])]
                      for side in 'LR'})
        if kind == 'turn' or moving is not None:
            theta = _heading(xyz, ret.si) if moving is None else moving[1]
            if moving is not None:
                T[:, hips] -= np.insert(moving[0], 1, 0, axis=1)*MIRROR
                tracks['path'] = moving[0].tolist()
            c, s = np.cos(-theta), np.sin(-theta); undo = np.zeros((F, 3, 3)); undo[:, 1, 1] = 1
            undo[:, 0, 0] = undo[:, 2, 2] = c; undo[:, 0, 2] = s; undo[:, 2, 0] = -s
            # The hips' parents are rest-identity, so turning its local transform turns the whole pose about the root's vertical,
            # the axis the host turns the yaw track back about.
            Q[:, hips] = rotation.compose(rotation.from_matrix(undo), Q[:, hips]); T[:, hips] = np.einsum('fij,fj->fi', undo, T[:, hips])
            tracks['yaw'] = (-np.degrees(theta)).tolist()
        q, t = self.rig.unity_pose(Q, T)
        # The arm twist nodes keep their shares of the segment roll; the interpolation drives the other helper bones.
        shared = [j for _, _, nodes, _ in self.convert.twist for j, _ in nodes]
        kept = q[:, shared]
        q, t = secondary_fit.apply(self.secondary, self.rig_doc, q, t)
        q[:, shared] = kept
        toe_nodes = [self.rig.humanoid[bone(side, 'Toes')] for side in 'LR']
        rotations, positions = self.rig.unity_pose(q, t)  # mirror Unity back to the rig solver's coordinates
        target_world = self.rig.fk(rotations, positions, [hips, *toe_nodes])
        pelvis_min_m = float(target_world[:, hips, 1, 3].min())
        pelvis_end = float(target_world[-FPS//2:, hips, 1, 3].mean()/self.rig.rest[hips, 1, 3])
        target_toe_min_cm = float(target_world[:, toe_nodes, 1, 3].min()*100.0)
        excursion = float(np.hypot(*(t[:, hips, [0, 2]]-t[0, hips, [0, 2]]).T).max())
        # Kimodo's ground is y=0.
        toes = [i for i in self.sk['foot_indices'] if self.sk['names'][i].endswith('ToeBase')]
        toe_min = float(xyz[:, toes, 1].min()*100)
        removed = bake_info['removed_travel_m'] if kind == 'perform' else 0.0
        if kind == 'walk':
            path = root[:, [0, 2]]; length = np.hypot(*path[-1])
            need(length > 1e-3, 'walk_without_travel')
            direction = path[-1]/length
            # The host's one-shot travel never decreases and ends at its maximum; the hips keep the real root's difference
            # from travel x direction (back-steps, overshoot, drift across), 0 at the last frame, so the host's sum is the real route.
            travel = np.minimum(np.maximum.accumulate(path@direction), length)
            t[:, hips, [0, 2]] -= travel[:, None]*direction; removed = float(travel[-1])
            tracks.update(travel=travel.tolist(), direction=direction.tolist())
        provenance = dict(kind=KIND, slot=0, model=model, foot_lock=True, rig_package=self.rig_package,
                          coordinate_boundary='SOMA-30 Y-up RH -> calibrated RH -> Unity mirrorX', removed_travel_m=removed,
                          quality=dict(removed_travel_m=removed, toe_min_cm=toe_min, hips_excursion_m=excursion,
                                       pelvis_min_m=pelvis_min_m, pelvis_end=pelvis_end, target_toe_min_cm=target_toe_min_cm,
                                       **skin_quality(self.secondary, self.rig_doc, q, t)),
                          calibration=self.convert.calibration, reference_clip=self.convert.reference_clip,
                          hips='rotation' if ret.hips_from_rotation else 'basis', style_ik=','.join(style_ik))
        meta, keys = encode_clip(self.rig_doc, motion_id, q, t, FPS, provenance)
        return dict(meta, keys=dict(file=motion_id+'.keys')), keys, tracks
