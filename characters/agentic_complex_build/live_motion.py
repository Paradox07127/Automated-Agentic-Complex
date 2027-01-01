"""Retarget one generated SOMA-30 npz at runtime into an in-place metal-actor-clip-v1 document and its EFKEY001 keys."""
import io

import numpy as np
from .common import need
from .import_generated import AIR_M, BODY_M, KIND, FPS, STAND_M, SomaToRig, check_skeleton, held, hover, read_motion, stances
from .import_vmd import encode_clip, package_rig
from . import secondary_fit, style_retarget
from .mmd import rotation
from .mmd.native_rig import NativeRig, package_humanoid
from .mmd.rig_math import bone, contact_intervals

TRACKS = 'endfield-generated-tracks/v1'
MIRROR = np.array([-1., 1, 1])
# kind: (its name, the ankle spread over hip width, the most a foot moves for it in metres). The authored turn clips' medians
# are 1.41-1.45.
SPREADS = dict(turn=('turn-stance', 1.45, .10), walk=('walk-stance', 1.40, .08))
PATH_MIN_M, PATH_MIN_DEG = 0.05, 5.0  # a perform whose feet go and turn no farther than this stays in place
STILL_SPEED = 0.15  # m/s
STILL_DEG, STILL_S = 10.0, 0.5  # where a standing foot turns farther than this, each part of its stand that does not and lasts this long is a contact
LET_GO = 3  # frames between two such parts, for the player to see the foot free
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


def footing(xyz, rot, hips, soles, stand):
    """Of the left and the right foot: the ankles (F, 2, 3) of xyz, still while they stand as SomaToRig.bake holds them, the headings (F, 2) in
    radians, positive to her left, about Kimodo +Y, and which of them (2,) she stands on at the end, none in the air or over her hips.
    hips: that joint, soles: their ankle and toe joints, stand: the heights of these as she stands. A foot's sideways axis tells its
    heading: its toes point down or back as she kneels or lifts it behind her."""
    high = hover(xyz, soles.ravel(), stand.ravel()); feet = xyz[:, soles]; feet[..., 1] -= high[:, None, None]
    off = np.stack([held(feet[:, k, 0], feet[:, k, 1], np.zeros(len(xyz)), runs, ()) for k, runs in enumerate(stances(feet, stand))], 1)
    height = (feet[-1, ..., 1]-stand).min(1); side = rot[:, soles[:, 0]][..., 0]
    down = min(height.min(), xyz[-1, :, 1].min()-high[-1]-BODY_M) <= AIR_M
    return xyz[:, soles[:, 0]]+off, np.arctan2(-side[..., 2], side[..., 0]), down & (height <= height.min()+STAND_M) & (xyz[-1, soles[:, 0], 1] < xyz[-1, hips, 1])


def path_of(root, theta, ankles, facing, stands):
    """(path, yaw) of a motion that goes somewhere, None for one whose feet stay in place. root (F, 3): the smoothed root's
    travel from frame 0 in the rig root, metres; theta: _heading's; ankles (F, 2, 2): x and z of the ankles there; facing, stands:
    footing's. path (F, 2): that travel's x and z; yaw (F,): theta without the pelvis's sway, 0 at frame 0. Both end where the feet
    she then stands on have gone and turned to: what her hips are off them by is her pose. In the air they end where her hips do."""
    gone = ankles-ankles[0]; turned = theta[:, None]+(facing-facing[0]-theta[:, None]+np.pi) % (2*np.pi)-np.pi
    if np.hypot(*np.moveaxis(gone, -1, 0)).max() <= PATH_MIN_M and np.degrees(abs(turned)).max() <= PATH_MIN_DEG: return None
    path = root[:, [0, 2]]
    k = np.arange(-round(3*HEADING_BLUR_S*FPS), round(3*HEADING_BLUR_S*FPS)+1); w = np.exp(-.5*(k/(HEADING_BLUR_S*FPS))**2)
    yaw = np.convolve(np.pad(theta, len(k)//2, mode='edge'), w/w.sum(), 'valid'); yaw = yaw-yaw[0]
    if not stands.any(): return path, yaw
    share = style_retarget.smoothstep(np.linspace(0, 1, len(yaw)))
    end = turned[-1, stands].mean(); c, s = np.cos(end), np.sin(end)
    place = (ankles[-1]-ankles[0]@[[c, s], [-s, c]])[stands].mean(0)
    return path+share[:, None]*(place-path[-1]), yaw+share*(end-yaw[-1])


def still_feet(rig, Q, T, stances):
    """A track's contacts, seconds: when a foot stands and neither moves nor turns, which the player holds in place and heading."""
    def unturned(yaw, first, last):
        begin = first
        while begin <= last:
            turned = np.flatnonzero(abs(yaw[begin:last+1]-yaw[begin]) > np.radians(STILL_DEG)); end = begin+int(turned[0])-1 if len(turned) else last
            if (begin, end) == (first, last) or end-begin >= STILL_S*FPS: yield [begin/FPS, end/FPS]; begin = end+LET_GO
            else: begin += 1
    out = {}
    for side, runs in zip('LR', stances):
        nodes = [rig.humanoid[bone(side, n)] for n in ('Foot', 'Toes')]
        world = rig.fk(Q, T, nodes)[:, nodes]; across = world[:, 0, :3, :3]@rig.restR[nodes[0]].T[:, 0]; yaw = np.unwrap(np.arctan2(-across[:, 2], across[:, 0]))
        step = np.linalg.norm(np.diff(world[..., :3, 3], axis=0), axis=-1).max(1)*FPS
        stands = np.zeros(len(Q), bool)
        for first, last in runs: stands[first:last+1] = True
        still = stands & (np.maximum(np.r_[step[:1], step], np.r_[step, step[-1:]]) < STILL_SPEED)
        out[side] = [part for first, last in contact_intervals(still) for part in unturned(yaw, first, last)]
    return out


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
        xyz, _ = read_motion(io.BytesIO(npz_bytes), 0, len(self.sk['names']))
        return np.degrees(_heading(xyz, self.convert.ret.si)).tolist()

    def clip(self, npz_bytes, motion_id, kind='perform', *, model):
        """(meta, keys, tracks) of slot 0 of the npz, named motion_id; kind: perform or of SPREADS; tracks is the
        endfield-generated-tracks/v1 document, None for a perform that stays in place; the clip holds none of a track's travel
        or turn. model: the model the service's health names or None."""
        xyz, rot = read_motion(io.BytesIO(npz_bytes), 0, len(self.sk['names']))
        ret = self.convert.ret; F = len(xyz); hips = self.rig.hips
        if kind != 'turn':
            with np.load(io.BytesIO(npz_bytes), allow_pickle=False) as data: smooth = data['smooth_root_pos'][0].astype(float)
            need(smooth.shape == (F, 3) and np.isfinite(smooth).all(), 'invalid_smooth_root')
            step = smooth-smooth[0]; step[:, 1] = 0
            root = ret.scale*step@ret.C.T*MIRROR
        moving, idle = None, ((), ())
        if kind == 'perform':
            ankles, facing, stands = footing(xyz, rot, self.convert.hips, self.convert.soles, self.convert.soles_y)
            ankles = (ankles-xyz[0, self.convert.hips])@(ret.scale*ret.C.T)*MIRROR
            moving = path_of(root, _heading(xyz, ret.si), ankles[..., [0, 2]], facing, stands)
        if kind == 'perform' and self.reference:
            end = moving and rotation.as_matrix(rotation.from_rotvec([0, moving[1][-1], 0]))
            idle = [(ankle, end@ankle+np.insert(moving[0][-1], 1, 0)*MIRROR if moving else ankle) for ankle in np.array(self.reference['ankles'])]
        Q, T, bake_info = self.convert.bake(xyz, rot, strip_hips_drift=kind == 'perform' and moving is None, idle=idle)
        style_ik = ['neck-guard']
        if kind != 'perform':
            stance, spread, shift = SPREADS[kind]
            Q = style_retarget.narrow_stance(self.rig, Q, T, bake_info['stances'], spread, shift)
            style_ik.insert(0, stance)
        Q = style_retarget.upright_neck_guard(self.rig, Q, T)
        if kind == 'perform':
            Q = style_retarget.free_arms(self.rig, Q, T, FPS, self.convert.twist)
            style_ik.append('arms')
        tracks = None if kind == 'perform' and moving is None else dict(
            schema=TRACKS, id=motion_id, kind=kind, rate_hz=FPS,
            contacts=still_feet(self.rig, Q, T, bake_info['stances']))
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
