"""Retarget one generated SOMA-30 npz at runtime into an in-place metal-actor-clip-v1 document and its EFKEY001 keys."""
import io

import numpy as np
from character import pack_rows
from character_library import read_json
from .common import need
from .import_generated import KIND, FPS, SomaToRig, check_skeleton, contact_intervals, read_motion
from .import_vmd import encode_clip, package_rig
from . import secondary_fit, style_retarget
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import bone

TRACKS = 'endfield-generated-tracks/v1'
SEATED = ('window_loop', 'sit_enter', 'sit_loop', 'sit_exit')
KINDS = ('perform', 'walk', 'turn', 'lean')+SEATED
STANCES = dict(window_loop=('sit', 'sit'), sit_loop=('sit', 'sit'), sit_enter=('stand', 'sit'), sit_exit=('sit', 'stand'))
MIRROR = np.array([-1., 1, 1])
# kind: (its name, the ankle spread over hip width, the most a foot moves for it in metres). The authored turn clips' medians
# are 1.41-1.45.
SPREADS = dict(turn=('turn-stance', 1.45, .10), walk=('walk-stance', 1.40, .08), perform=('stand-stance', 1.55, .06),
               lean=('stand-stance', 1.55, .06))
PATH_MIN_M, PATH_MIN_DEG = 0.05, 5.0  # a perform that goes and turns no farther than this stays in place
HEADING_BLUR_S = 0.15  # s, sigma: a path's heading follows her turns and leaves the pelvis its sway
LEAN_REACH_M = 0.02  # the most a lean's grip may lie beyond the rig arm's reach
WINDOW_SEATED_FRACTION = 0.8  # of the frames with both thighs WINDOW_THIGH_DOWN_DEG or more from straight down
WINDOW_THIGH_DOWN_DEG = 50.0


def skin_quality(model, rig_doc, q, t, loop):
    """skin_offset_ratio: the largest distance of a secondary bone's local position t (F, N, 3) from rest over 1.5 times its
    farthest in the character's own clips plus 1 cm; skin_step_deg: the largest turn of a node's local rotation q (F, N, 4)
    between frames, for a loop also from last to first; skin_node: the node worst on either, its step over 60 degrees."""
    if loop: q = np.concatenate([q, q[:1]])
    names = secondary_fit.node_names(rig_doc)
    rest = np.array([n['position'] for n in rig_doc['nodes']], float)
    ratio = np.zeros(len(names))
    for name, reach in model['envelope'].items():
        j = names.index(name)
        ratio[j] = np.linalg.norm(t[:, j]-rest[j], axis=-1).max()/(reach*1.5+.01)
    step = np.degrees(2*np.arccos(np.clip(np.abs(np.sum(q[1:]*q[:-1], -1)), 0, 1))).max(0, initial=0.)
    return dict(skin_offset_ratio=float(ratio.max()), skin_step_deg=float(step.max()),
                skin_node=names[int(np.argmax(np.maximum(ratio, step/60)))])


def seat_offset(package):
    """Unity rig root offset from the pelvis to the seat centre, averaged over the authored seat loop; None without seat anchors
    of that loop, an affordance seat use or rig-profile.json."""
    files = set(pack_rows.names(read_json(package.resolve(package.native_entry['presentation'])), 'interaction'))
    if 'interaction/seat-anchors.json' not in files or 'interaction/affordance-uses.json' not in files: return None
    interaction = package.root/'interaction'; anchors = read_json(interaction/'seat-anchors.json')
    loop = next((u['loop'] for u in read_json(interaction/'affordance-uses.json')['uses'] if u['surface'] == 'seat'), None)
    if loop is None: return None
    samples = next((c['samples'] for c in anchors['clips'] if c['name'] == loop), None)
    if not samples or not (interaction/'rig-profile.json').is_file(): return None
    offset = np.mean([np.subtract(s['seat_centre'], s['pelvis']) for s in samples], 0)
    frame = read_json(interaction/'rig-profile.json')['frame']
    # The anchors' axes are the profile's left/up/forward rows in Unity rig coordinates.
    return np.array([frame['left'], frame['up'], frame['forward']], float).T@offset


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
        self.reference = style_retarget.load_reference(package, cache_dir); self.stand = style_retarget.load_stand()
        self.seat_offset = seat_offset(package)
        self.sk = self.convert = None

    def skeleton(self, doc):
        self.sk = sk = check_skeleton(doc); self.convert = SomaToRig(self.rig, doc, self.stand, self.reference)
        # The character's stand pose on the rig (Q, T), each (1, N, 4/3), from the stand reference's grounded to y=0; None without a
        # matching reference.
        self.stand_pose = None
        if style_retarget.same_skeleton(self.stand, sk):
            neutral = np.asarray(sk['neutral_joints'], float); joints = neutral.copy()
            rots = np.asarray([self.stand['rotations'][n] for n in sk['names']], float)
            for k, p in enumerate(sk['parents'][1:], 1): joints[k] = joints[p]+rots[p]@(neutral[k]-neutral[p])
            joints[:, 1] -= joints[sk['foot_indices'], 1].min()
            self.stand_pose = self.convert.ret.frames(joints[None], rots[None], joints[0])[:2]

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

    def lean_grip(self, Q, T, geometry):
        """(Q with geometry's hand side arm solved toward its grip, the largest overshoot of the arm's reach in metres).
        Q, T: (F, N, 4/3) RH local. The pull is 0 up to 0.5 s and full from 1 s, when the request's hand constraints
        begin; the hand keeps its world rotation and the elbow its bend direction."""
        rig = self.rig; side = 'L' if geometry['hand'] == 'left' else 'R'
        chain = [rig.humanoid[bone(side, n)] for n in ('UpperArm', 'LowerArm', 'Hand')]
        twists = [entry for entry in self.convert.twist if entry[1] in chain[1:]]
        goal = np.asarray(geometry['grip'], float)*MIRROR; weight = np.clip((np.arange(len(Q))/FPS-.5)/.5, 0, 1)
        frames = np.flatnonzero(weight); before, Q = Q[frames], Q.copy(); world = rig.fk(before, T[frames], chain)
        s, e, h = (world[:, j, :3, 3] for j in chain)
        overshoot = rig.solve_limb_frames(Q, T, chain, h+weight[frames, None]*(goal-h), endR=rig.rotations(world[:, chain[2]]),
                                          hints=e-(s+h)/2, frames=frames)
        after = Q[frames]; style_retarget.respread_twists(before, after, rig, twists); Q[frames] = after
        return Q, float(overshoot)

    def clip(self, npz_bytes, motion_id, kind='perform', geometry=None, *, model):
        """(meta, keys, tracks) of slot 0 of the npz, named motion_id; tracks is the endfield-generated-tracks/v1 document, None
        for a perform that stays in place; the clip holds none of a track's travel or turn. geometry: the host's request geometry in
        rig root coordinates; model: the model the service's health names or None."""
        need(kind in KINDS, 'unknown_motion_kind')
        need(kind not in SEATED or self.seat_offset is not None, 'no_seat_anchors')
        xyz, rot, contacts = read_motion(io.BytesIO(npz_bytes), 0, len(self.sk['names']))
        ret = self.convert.ret; F = len(xyz); hips = self.rig.hips
        if kind in ('perform', 'walk'):
            with np.load(io.BytesIO(npz_bytes), allow_pickle=False) as data: smooth = data['smooth_root_pos'][0].astype(float)
            need(smooth.shape == (F, 3) and np.isfinite(smooth).all(), 'invalid_smooth_root')
            step = smooth-smooth[0]; step[:, 1] = 0
            root = ret.scale*step@ret.C.T*MIRROR
        moving = path_of(root, _heading(xyz, ret.si)) if kind == 'perform' else None
        Q, T, bake_info = self.convert.bake(xyz, rot, contacts, foot_lock=True, strip_hips_drift=kind == 'perform' and moving is None,
                                                  ground=kind not in SEATED)
        style_ik = []
        if kind in SEATED:
            Q = style_retarget.knee_swivel(self.rig, Q, T, style_retarget.SIT_KNEE)
            style_ik.append('seated-knees')
        if kind in SPREADS:
            name, spread, shift = SPREADS[kind]
            Q = style_retarget.narrow_stance(self.rig, Q, T, contacts, self.convert.ankle_column, spread, shift)
            style_ik.append(name)
        Q = style_retarget.upright_neck_guard(self.rig, Q, T)
        style_ik.append('neck-guard')
        if kind == 'perform' and self.stand_pose is not None:
            Q = style_retarget.anime_shape(self.rig, Q, T, self.stand_pose, FPS, self.convert.twist)
            style_ik.append('anime-shape')
        lean_overshoot = None
        if kind == 'lean' and geometry is not None and {'hand', 'grip'} <= set(geometry):
            Q, lean_overshoot = self.lean_grip(Q, T, geometry)
            style_ik.append('lean-grip')
            need(lean_overshoot <= LEAN_REACH_M, 'lean_grip_out_of_reach')
        stance = STANCES.get(kind, ('stand', 'stand'))
        tracks = None if kind == 'perform' and moving is None else dict(
            schema=TRACKS, id=motion_id, kind=kind, rate_hz=FPS, loop=kind in ('window_loop', 'sit_loop'),
            stance_start=stance[0], stance_end=stance[1],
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
        thigh_nodes = [self.rig.humanoid[bone(side, joint)] for side in 'LR' for joint in ('UpperLeg', 'LowerLeg')]
        toe_nodes = [self.rig.humanoid[bone(side, 'Toes')] for side in 'LR']
        rotations, positions = self.rig.unity_pose(q, t)  # mirror Unity back to the rig solver's coordinates
        target_world = self.rig.fk(rotations, positions, [hips, *thigh_nodes, *toe_nodes])
        pelvis_min_m = float(target_world[:, hips, 1, 3].min())
        pelvis_end = float(target_world[-FPS//2:, hips, 1, 3].mean()/self.rig.rest[hips, 1, 3])
        target_toe_min_cm = float(target_world[:, toe_nodes, 1, 3].min()*100.0)
        window_seated = None
        if kind in ('window_loop', 'sit_loop') and geometry is not None:
            joints = target_world[:, thigh_nodes][..., :3, 3]; thighs = joints[:, 1::2]-joints[:, ::2]
            down = np.linalg.norm(thighs, axis=2)*np.cos(np.deg2rad(WINDOW_THIGH_DOWN_DEG))
            window_seated = float(np.mean(np.all(-thighs[:, :, 1] < down, axis=1)))
            need(window_seated >= WINDOW_SEATED_FRACTION, 'generated_window_pose_did_not_stay_seated')
        seat = None
        if kind in ('sit_loop', 'sit_exit') and geometry is not None and 'seat' in geometry:
            # The hips' parents are rest-identity, so moving its local position moves the whole pose in the rig root.
            seat = np.asarray(geometry['seat'], float); t[:, hips] += seat-t[0, hips]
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
        elif kind in SEATED:
            # Approximation: the seat centre keeps the authored seat loop's offset from the pelvis instead of a skinned measure.
            pelvis = t[:, hips]
            tracks.update(seat_centre=(pelvis+self.seat_offset).tolist(), pelvis=pelvis[:, 1].tolist())
        provenance = dict(kind=KIND, slot=0, model=model, foot_lock=True, rig_package=self.rig_package,
                          coordinate_boundary='SOMA-30 Y-up RH -> calibrated RH -> Unity mirrorX', removed_travel_m=removed,
                          quality=dict(removed_travel_m=removed, toe_min_cm=toe_min, hips_excursion_m=excursion,
                                       pelvis_min_m=pelvis_min_m, pelvis_end=pelvis_end, target_toe_min_cm=target_toe_min_cm,
                                       **skin_quality(self.secondary, self.rig_doc, q, t, loop=kind in ('window_loop', 'sit_loop'))),
                          calibration=self.convert.calibration, reference_clip=self.convert.reference_clip,
                          hips='rotation' if ret.hips_from_rotation else 'basis', style_ik=','.join(style_ik),
                          seat_anchor=None if seat is None else seat.tolist(), lean_ik_overshoot_m=lean_overshoot)
        if window_seated is not None:
            provenance['quality']['window_seated_fraction'] = window_seated
        meta, keys = encode_clip(self.rig_doc, motion_id, q, t, FPS, provenance)
        return dict(meta, keys=dict(file=motion_id+'.keys')), keys, tracks
