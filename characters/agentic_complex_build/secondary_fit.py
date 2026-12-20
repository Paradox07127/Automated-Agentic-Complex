"""Learn from a character's own clips how corrective, twist and finger bones follow the 22 body bones.

Generated motion drives only the body bones. Corrective and twist bones take a normalised Gaussian kernel average
(Nadaraya-Watson) of their poses in the character's own clip samples, weighted by the distance of the local rotation
vectors (relative to rest) of their driver body bones, so every output is a convex combination of poses the character
took; fingers get the mean relaxed hand pose, plus k-means hand poses as an upper bound in the report. Training poses
are the Unity local TRS of the clips' curves, sampled densely (RATE) with ActorCurves.swift's evaluation; the clips'
oracle samples check that evaluation.

    python3 -m agentic_complex_build.secondary_fit --package <package> --out model.npz --report report.json
"""
import argparse
import json
import os
from pathlib import Path
import re
import tempfile
import zipfile

import numpy as np

from character import pack_rows
from character_library import Package
from resource_store import digest
from . import keys_v2
from .common import need
from .mmd.rig_math import DIGITS, TWIST_SHARES, bone, humanoid_ids, pack_humanoid
from .mmd.skeleton import qconj, qmat, qmul
from .motion_graph import GENERATED_KINDS, IMPORTED_KINDS

SCHEMA = 'endfield-secondary-fit-v2'
# The body bones: the anatomical pelvis, rig-profile.json's PELVIS slot (no humanoid bone is it; the hips carry the
# motion), then these humanoid bones.
PELVIS = 'Pelvis'
BODY =('spine', 'chest', 'upperChest', 'neck', 'head') + tuple(
    bone(side, part) for side in 'LR'
    for part in ('Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes'))
CORRECTIVE = re.compile(r'^corrective_|_t[yz]_(plus|minus)$|_bend_jnt$')
FINGERS = {side: tuple(bone(side, digit+segment) for digit, segments in DIGITS for segment in segments) for side in 'LR'}
# Clips whose secondary bones are not the character's own animation: retargets from another rig, time windows
# that repeat a source clip already in the set, the user's imports and generated motions, and mocap_retarget.CLIP_KIND.
FOREIGN = ('shared-biped-retarget', 'immutable-source-time-window', 'mocap-retargeted-v3', *sorted(IMPORTED_KINDS), *sorted(GENERATED_KINDS))
RATE = 15.0
FOLDS = 5
BANDWIDTH = 0.2  # radians: the narrowest kernel; a query farther from every sample widens it to that distance
MAX_SAMPLES = 4000  # kept training rows per driver set
MAX_HELD_OUT = 1000  # held-out rows that pick a bone's driver set
FRAME_BLOCK = 256  # frames apply blends at once: the kernel holds (frames, samples, bones) arrays
MIN_VARIANCE = 1e-8
CLUSTERS = 4
# Share rule baseline (segment, its child, roll source, twist nodes (extras.twist names), cumulative roll share per node).
# 'self': the segment's own roll, which its twist children inherit in full; 'child': the child's roll relative to the
# segment. UpperArm and LowerArm are rig_math's TWIST_SHARES; UpperLeg and LowerLeg copy their shares.
ARM, FOREARM = TWIST_SHARES
TWIST_RULES = (ARM[:2]+('self',)+ARM[2:], FOREARM[:2]+('child',)+FOREARM[2:],
               ('UpperLeg', 'LowerLeg', 'self', ('UpperLegTwist', 'UpperLegTwist1'), ARM[3]),
               ('LowerLeg', 'Foot', 'child', ('LowerLegTwist', 'LowerLegTwist1'), FOREARM[3]))


def node_names(rig_doc):
    return [n['path'].split('/')[-1] for n in rig_doc['nodes']]


def rig_humanoid(rig_doc, humanoid=None):
    """humanoid_ids of the rig by its humanoid.json document; without one, humanoid_map_missing."""
    return humanoid_ids(humanoid, [n['path'] for n in rig_doc['nodes']])


def pack_pelvis(pack_path):
    """The path the rig-profile.json that the presentation document at pack_path (a Traversable at the package root) lists in
    interaction.data gives its PELVIS slot, None without either."""
    path = pack_rows.find(pack_path.parent, json.loads(pack_path.read_text(encoding='utf-8')), 'interaction', 'rig-profile.json')
    if path is None:
        return None
    blob = path.read_bytes()
    return next((b['path'] for b in json.loads(blob)['bones'] if b['slot'] == PELVIS), None)


def roles(rig_doc, humanoid=None, pelvis=None):
    """(body bone names, {node name: 'corrective', 'twist' or 'finger'}, {side: its finger joint names}). Corrective
    and twist bones named so go by name; BODY, FINGERS and extras.twist nodes by rig_humanoid; pelvis: pack_pelvis's
    path, the one rig node at it or ending in '/' and it, None for no pelvis body bone."""
    names = node_names(rig_doc); ids = rig_humanoid(rig_doc, humanoid)
    at = [] if pelvis is None else [i for i, n in enumerate(rig_doc['nodes']) if n['path'] == pelvis or n['path'].endswith('/'+pelvis)]
    need(pelvis is None or len(at) == 1, 'pelvis_node_missing_or_ambiguous')
    body = [names[i] for i in at] + [names[ids[b]] for b in BODY if b in ids]
    twists = {names[j] for b, j in ids.items() if 'Twist' in b}
    joints = {side: {names[ids[f]] for f in FINGERS[side] if f in ids} for side in 'LR'}
    kinds = {}
    for n in names:
        if CORRECTIVE.search(n):
            kinds[n] = 'corrective'
        elif 'Twist' in n or n in twists:
            kinds[n] = 'twist'
        elif n in joints['L'] or n in joints['R']:
            kinds[n] = 'finger'
    return body, kinds, {side: {n for n in joints[side] if kinds[n] == 'finger'} for side in 'LR'}


# Quaternions are Unity xyzw.
def qlog(q):
    """Rotation vector, angle in [0, pi]."""
    q = np.where(q[..., 3:] < 0, -q, q)
    s = np.linalg.norm(q[..., :3], axis=-1, keepdims=True)
    angle = 2*np.arctan2(s, q[..., 3:])
    return q[..., :3]*np.where(s > 1e-12, angle/np.maximum(s, 1e-12), 2.)


def unwrap(v):
    """Rotation vectors (F, ..., 3), each frame's moved by whole turns about its own axis to lie nearest the frame
    before's: the same rotations, continuous along axis 0 where a turn passes a half turn."""
    v = np.array(v, float)
    for f in range(1, len(v)):
        angle, before = np.linalg.norm(v[f], axis=-1, keepdims=True), np.linalg.norm(v[f-1], axis=-1, keepdims=True)
        axis = np.where(angle > 1e-9, v[f]/np.maximum(angle, 1e-12), v[f-1]/np.maximum(before, 1e-12))
        turns = np.round((np.sum(v[f-1]*axis, -1, keepdims=True)-angle)/(2*np.pi))
        v[f] = axis*(angle+2*np.pi*turns)
    return v


def qexp(v):
    angle = np.linalg.norm(v, axis=-1, keepdims=True)
    k = np.where(angle > 1e-12, np.sin(angle/2)/np.maximum(angle, 1e-12), .5)
    return np.concatenate([v*k, np.cos(angle/2)], -1)


def angle_between_deg(a, b):
    """Angle between rotations, degrees."""
    d = np.abs(np.sum(a*b, -1))/(np.linalg.norm(a, axis=-1)*np.linalg.norm(b, axis=-1))
    return np.degrees(2*np.arccos(np.clip(d, 0, 1)))


def qmean(q):
    """Sign-aligned, normalised mean over axis 0."""
    m = q[0]
    for _ in range(3):
        aligned = np.where(np.sum(q*m, -1, keepdims=True) < 0, -q, q)
        m = aligned.mean(0)
        m = m/np.linalg.norm(m, axis=-1, keepdims=True)
    return m


def roll(d, axis):
    """Signed angle of d's twist about the unit axis (swing-twist decomposition)."""
    p = np.sum(d[..., :3]*axis, -1)
    a = 2*np.arctan2(p, d[..., 3])
    return (a+np.pi) % (2*np.pi)-np.pi


# Package reading: root is the package root, a Traversable; a clip's files are entry names from it.
def _clips(root, manifest):
    for entry in manifest['clips']:
        yield entry['name'], json.loads((root/entry['file']).read_text(encoding='utf-8'))


def _oracle(root, clip):
    data = (root/clip['oracle']['file']).read_bytes()
    need(data[:8] == b'EFPOSE01', 'not_an_efpose01_oracle')
    for s in clip['samples']:
        need(s['stride'] == 40 and s['offset']+40*s['node_count'] <= len(data), 'oracle_sample_out_of_range')
        yield s['time'], np.frombuffer(data, '<f4', s['node_count']*10, s['offset']).reshape(-1, 10).astype(float)


def _segment(t0, v0, out, t1, v1, inn, time):
    """ActorCurveMath.segment for unweighted keys."""
    dt = t1-t0
    x = (time-t0)/np.where(dt > 0, dt, 1)
    m0, m1 = np.where(np.isfinite(out), out, 0)*dt, np.where(np.isfinite(inn), inn, 0)*dt
    a, b = 2*v0-2*v1+m0+m1, -3*v0+3*v1-2*m0-m1
    v = ((a*x+b)*x+m0)*x+v0
    v = np.where((out == np.inf) | (inn == np.inf), v0, v)
    return np.where((out == -np.inf) | (inn == -np.inf), v1, v)


def _wrap(time, first, last, pre, post):
    span = last-first
    if span <= 0:
        return time
    out = time.copy()
    for side, mode in [(time < first, pre), (time > last, post)]:
        if mode == 2:
            out = np.where(side, first+np.mod(time-first, span), out)
        elif mode == 4:
            v = np.mod(time-first, 2*span)
            out = np.where(side, first+np.where(v <= span, v, 2*span-v), out)
    return out


def evaluate_curve(keys, pre, post, time):
    """ActorClip.evaluate of one curve's keys at the times."""
    t, v = keys['t'].astype(float), keys['v'].astype(float)
    if len(keys) == 1:
        return np.full(len(time), v[0])
    need(np.all(keys['m'] == 0), 'weighted_tangents')
    time = _wrap(time, t[0], t[-1], pre, post)
    i = np.clip(np.searchsorted(t, time, 'right')-1, 0, len(t)-2)
    value = _segment(t[i], v[i], keys['o'][i].astype(float), t[i+1], v[i+1], keys['i'][i+1].astype(float), time)
    return np.where(time < t[0], v[0], np.where(time >= t[-1], v[-1], value))


def evaluate_curves(keys, curves, time):
    """evaluate_curve of every curve (its count keys at its offset in the EFKEY001 keys) at the times at once: (curves, times)."""
    start = np.array([(c['offset']-8)//28 for c in curves])
    count = np.array([c['count'] for c in curves])
    first = np.concatenate([[0], np.cumsum(count)[:-1]])
    k = keys[np.repeat(start-first, count)+np.arange(count.sum())]
    t, v = k['t'].astype(float), k['v'].astype(float)
    need(np.all(k['m'][np.repeat(count > 1, count)] == 0), 'weighted_tangents')
    lo, hi = t[first][:, None], t[first+count-1][:, None]
    pre, post = (np.array([c[w] for c in curves])[:, None] for w in ('pre_wrap', 'post_wrap'))
    # _wrap per curve; a curve with no span keeps the times.
    span = hi-lo
    each = np.broadcast_to(time, (len(curves), len(time)))
    wrapped = each.copy()
    for side, mode in [(each < lo, pre), (each > hi, post)]:
        side &= span > 0
        cycle = np.where(span > 0, span, 1)
        wrapped = np.where(side & (mode == 2), lo+np.mod(each-lo, cycle), wrapped)
        bounce = np.mod(each-lo, 2*cycle)
        wrapped = np.where(side & (mode == 4), lo+np.where(bounce <= cycle, bounce, 2*cycle-bounce), wrapped)
    # searchsorted(t of the curve, time, 'right') of every curve at once: complex numbers order by real (the curve), then imag.
    curve = np.arange(len(curves), dtype=float)
    rank = np.searchsorted(np.repeat(curve, count)+1j*t, curve[:, None]+1j*wrapped, 'right')-first[:, None]
    i = first[:, None]+np.clip(rank-1, 0, np.maximum(count-2, 0)[:, None])
    j = np.minimum(i+1, len(t)-1)
    out = _segment(t[i], v[i], k['o'][i].astype(float), t[j], v[j], k['i'][j].astype(float), wrapped)
    out = np.where(wrapped < lo, v[first][:, None], np.where(wrapped >= hi, v[first+count-1][:, None], out))
    return np.where(count[:, None] == 1, v[first][:, None], out)


def sample_clip(root, clip, rest, times, nodes):
    """Local TRS (F, len(nodes), 10) of the clip at times in [0, length]; unanimated channels keep rest."""
    raw = (root/clip['keys']['file']).read_bytes()
    curves = clip.get('curves')
    if raw[:8] == keys_v2.MAGIC2:
        if curves is None:
            curves = keys_v2.curve_table(raw, clip.get('curve_wrap', []))
        raw = keys_v2.decode(raw)
    need(isinstance(curves, list), 'missing_clip_curves')
    need(raw[:8] == keys_v2.MAGIC1, 'unknown_key_payload')
    keys = np.frombuffer(raw, keys_v2.KEY, offset=8)
    column = {n: k for k, n in enumerate(nodes)}
    pose = np.repeat(rest[None, nodes], len(times), 0)
    base = {'position': 0, 'rotation': 3, 'scale': 7}
    used = [c for c in curves if c['node'] in column]
    if used:
        pose[:, [column[c['node']] for c in used], [base[c['attribute']]+c['component'] for c in used]] = \
            evaluate_curves(keys, used, np.asarray(times, float)).T
    pose[..., 3:7] /= np.linalg.norm(pose[..., 3:7], axis=-1, keepdims=True)
    return pose


def dataset(root, rate=RATE):
    """Dense samples of the character's own clips at the body, corrective, twist and finger nodes; root: the package root."""
    manifest = json.loads((root/'actor'/'manifest.json').read_text(encoding='utf-8'))
    rig_doc = json.loads((root/manifest['rig']['file']).read_text(encoding='utf-8'))
    humanoid = pack_humanoid(root/'presentation.json')
    body, kinds, fingers = roles(rig_doc, humanoid, pack_pelvis(root/'presentation.json'))
    names = node_names(rig_doc)
    rest = np.array([n['position']+n['rotation']+n['scale'] for n in rig_doc['nodes']], float)
    nodes = [i for i, n in enumerate(names) if n in body or n in kinds]
    poses, groups, clip_names = [], [], []
    skipped, check = {}, dict(position=0., rotation_deg=0., samples=0)
    for name, clip in _clips(root, manifest):
        # An installed package's clip keeps only curve_provenance.kind; a time window keeps its source_time_range.
        source = FOREIGN[1] if clip.get('source_time_range') else clip.get('curve_provenance', {}).get('kind')
        if source in FOREIGN:
            skipped.setdefault(source, []).append(name)
            continue
        times = np.linspace(0, clip['length'], max(2, int(round(clip['length']*rate))+1))
        # Runtime packages can omit the validation samples. The fit is still based on the production keys.
        oracle_file = (clip.get('oracle') or {}).get('file')
        oracle = list(_oracle(root, clip)) if oracle_file and (root/oracle_file).is_file() else []
        try:
            pose = sample_clip(root, clip, rest, np.concatenate([times, [t for t, _ in oracle]]), nodes)
        except ValueError as error:
            skipped.setdefault(str(error), []).append(name)
            continue
        for (_, truth), got in zip(oracle, pose[len(times):]):
            check['position'] = max(check['position'], float(np.abs(truth[nodes, :3]-got[:, :3]).max()))
            check['rotation_deg'] = max(check['rotation_deg'], float(angle_between_deg(truth[nodes, 3:7], got[:, 3:7]).max()))
            check['samples'] += 1
        poses.append(pose[:len(times)])
        groups += [len(clip_names)]*len(times)
        clip_names.append(name)
    need(len(clip_names) >= FOLDS, 'too_few_clips')
    sub = dict(nodes=[dict(rig_doc['nodes'][i], index=k) for k, i in enumerate(nodes)])
    return dict(rig=rig_doc, humanoid=humanoid, body=body, kinds=kinds, fingers=fingers, sub_rig=sub,
                names=[names[i] for i in nodes], pose=np.concatenate(poses),
                groups=np.array(groups), clip_names=clip_names, skipped=skipped, oracle_check=check, rate=rate)


# Model.
def drivers(rig_doc, name, body, children=True):
    """The first two body-bone (names in body) ancestors (parent, then the parent's parent), skipping non-body bones;
    with children, also the first one's body-bone children, whose roll the forearm and calf twist bones follow."""
    names = node_names(rig_doc)
    out, i = [], rig_doc['nodes'][names.index(name)]['parent']
    while i >= 0 and len(out) < 2:
        if names[i] in body:
            out.append(names[i])
        i = rig_doc['nodes'][i]['parent']
    if children and out:
        first = names.index(out[0])
        out += [names[k] for k, n in enumerate(rig_doc['nodes']) if n['parent'] == first and names[k] in body]
    return out


def fold_of(groups, folds=FOLDS):
    """Fold of each sample; whole clips go to one fold."""
    unique = np.unique(groups)
    order = np.random.default_rng(0).permutation(len(unique))
    return (order % folds)[np.searchsorted(unique, groups)]


def _delta(pose, rest):
    """Rotation vector of the local rotation relative to rest, in the bone's own frame."""
    return qlog(qmul(qconj(rest[3:7]), pose[..., 3:7]))


def _turn(pose, rest):
    """The local rotation relative to rest, in the bone's own frame, as a quaternion with w >= 0."""
    d = qmul(qconj(rest[..., 3:7]), pose[..., 3:7])
    return np.where(d[..., 3:] < 0, -d, d)


def _spaced(rows, most):
    """At most `most` of rows, evenly spaced."""
    return rows if len(rows) <= most else rows[np.linspace(0, len(rows)-1, most).round().astype(int)]


def weights(x, query, low, high):
    """Normalised Gaussian kernel weights (queries, samples) of the samples x (S, D) at the queries (F, D) clamped to the
    box [low, high]; the bandwidth is BANDWIDTH or, wider, the query's distance to its nearest sample."""
    query = np.clip(query, low, high)
    d2 = np.maximum((query*query).sum(1)[:, None]+(x*x).sum(1)[None]-2*query@x.T, 0)
    near = d2.min(1, keepdims=True)
    w = np.exp(-(d2-near)/(2*np.maximum(BANDWIDTH**2, near)))
    return w/w.sum(1, keepdims=True)


def _blend(w, t, r):
    """(positions (F, B, 3), unit turns (F, B, 4)): the w-weighted means of the samples' t (S, B, 3) and r (S, B, 4)."""
    # Each sample on the hemisphere of the query's heaviest one: turns near a half turn otherwise cancel.
    ref, out = r[w.argmax(1)], np.empty((len(w),)+r.shape[1:])
    for b in range(r.shape[1]):
        out[:, b] = (w*np.where(ref[:, b]@r[:, b].T < 0, -1., 1.))@r[:, b]
    return (w@t.reshape(len(t), -1)).reshape(len(w), -1, 3), out/np.linalg.norm(out, axis=-1, keepdims=True)


def _kmeans(x, k, rng, restarts=8, iterations=100):
    best = None
    for _ in range(restarts):
        centre = x[[rng.integers(len(x))]]
        while len(centre) < k:
            d = ((x[:, None]-centre[None])**2).sum(-1).min(1)
            centre = np.concatenate([centre, x[[rng.choice(len(x), p=d/d.sum())]]])
        for _ in range(iterations):
            label = ((x[:, None]-centre[None])**2).sum(-1).argmin(1)
            new = np.array([x[label == c].mean(0) if np.any(label == c) else centre[c] for c in range(k)])
            if np.allclose(new, centre):
                break
            centre = new
        inertia = ((x-centre[label])**2).sum()
        if best is None or inertia < best[0]:
            best = (inertia, label)
    return best[1]


def fit_fingers(names, pose, fingers):
    """fingers: roles' finger joint names per side."""
    out = dict(default={})
    for side in 'LR':
        cols = [k for k, n in enumerate(names) if n in fingers[side]]
        if cols:
            out['default'].update({names[k]: m.tolist() for k, m in zip(cols, qmean(pose[:, cols, 3:7]))})
    return out


def finger_clusters(names, pose, fingers):
    """{side: k-means hand poses with their shares}, the report's upper bound for the fingers."""
    out = {}
    rng = np.random.default_rng(0)
    for side in 'LR':
        cols = [k for k, n in enumerate(names) if n in fingers[side]]
        if not cols:
            continue
        q = pose[:, cols, 3:7]
        mean = qmean(q)
        q = np.where(np.sum(q*mean, -1, keepdims=True) < 0, -q, q)
        label = _kmeans(q.reshape(len(q), -1), min(CLUSTERS, len(q)), rng)
        out[side] = [dict(share=float(np.mean(label == c)),
                          pose={names[k]: m.tolist() for k, m in zip(cols, qmean(q[label == c]))})
                     for c in range(label.max()+1)]
    return out


def fit_data(data, mask=None, children=None):
    """The model of the samples in mask: per driver set, its bones' poses in at most MAX_SAMPLES evenly spaced samples
    and the drivers' rotation vectors there. children None picks, per bone, the driver set with or without children by
    the error on held-out fold 0 relative to each output's variance."""
    mask = np.ones(len(data['pose']), bool) if mask is None else mask
    pose, groups, names = data['pose'][mask], data['groups'][mask], data['names']
    rest = np.array([n['position']+n['rotation']+n['scale'] for n in data['sub_rig']['nodes']], float)
    column = {n: k for k, n in enumerate(names)}
    bones = [n for n in names if data['kinds'].get(n) in ('corrective', 'twist')]

    def inputs(driver, rows):
        return np.concatenate([_delta(pose[rows, column[d]], rest[column[d]]) for d in driver], 1)
    choices = {n: list(dict.fromkeys(tuple(drivers(data['rig'], n, data['body'], c))
                                     for c in ([True, False] if children is None else [children]))) for n in bones}
    chosen = {n: c[0] for n, c in choices.items()}
    if any(len(c) > 1 for c in choices.values()):
        fold = fold_of(groups)
        train, test = _spaced(np.flatnonzero(fold != 0), MAX_SAMPLES), _spaced(np.flatnonzero(fold == 0), MAX_HELD_OUT)
        score = {}
        for driver in dict.fromkeys(d for c in choices.values() if len(c) > 1 for d in c):
            users = [n for n, c in choices.items() if len(c) > 1 and driver in c]
            k = [column[n] for n in users]
            x = inputs(driver, train)
            t, r = _blend(weights(x, inputs(driver, test), x.min(0), x.max(0)), pose[train][:, k, :3],
                          _turn(pose[train][:, k], rest[k]))
            truth = pose[test][:, k]
            got = np.concatenate([t, qlog(r)], -1)
            want = np.concatenate([truth[..., :3], qlog(_turn(truth, rest[k]))], -1)
            spread = np.concatenate([pose[:, k, :3], qlog(_turn(pose[:, k], rest[k]))], -1).var(0)
            for n, e in zip(users, (((got-want)**2).mean(0)/np.maximum(spread, MIN_VARIANCE)).sum(-1)):
                score[n, driver] = e
        chosen = {n: min(c, key=lambda d: score.get((n, d), 0.)) for n, c in choices.items()}
    rows = _spaced(np.arange(len(pose)), MAX_SAMPLES)
    sets = []
    for driver in dict.fromkeys(chosen.values()):
        members = [n for n in bones if chosen[n] == driver]
        k = [column[n] for n in members]
        x = inputs(driver, rows).astype(np.float32)
        sets.append(dict(drivers=list(driver), bones=members, x=x, low=x.min(0), high=x.max(0),
                         t=pose[rows][:, k, :3].astype(np.float32), r=_turn(pose[rows][:, k], rest[k]).astype(np.float32)))
    # How far each bone's position strays from rest in the character's own clips, metres.
    envelope = {n: float(np.linalg.norm(pose[:, column[n], :3]-rest[column[n], :3], axis=-1).max()) for n in bones}
    return dict(schema=SCHEMA, rate=data['rate'], clips=len(np.unique(groups)), samples=int(mask.sum()),
                bandwidth=BANDWIDTH, kinds={n: data['kinds'][n] for n in bones}, envelope=envelope, groups=sets,
                fingers=fit_fingers(names, pose, data['fingers']))


def fit(root):
    return fit_data(dataset(root))


def apply(model, rig_doc, q, t):
    """Unity local q (F, N, 4), t (F, N, 3) with body bones set: returns new q, t with corrective and twist bones
    interpolated from the body and fingers in the default hand pose."""
    q, t = np.array(q, float), np.array(t, float)
    names = node_names(rig_doc)
    index = {n: i for i, n in enumerate(names)}
    q0 = np.array([n['rotation'] for n in rig_doc['nodes']], float)
    for group in model['groups']:
        low, high = np.asarray(group['low'], float), np.asarray(group['high'], float)
        # Each driver's rotation has two rotation vectors near the samples: the principal one and the one a whole turn
        # the other way about the same axis.
        principal = np.stack([qlog(qmul(qconj(q0[index[d]]), q[:, index[d]])) for d in group['drivers']], 1)
        angle = np.linalg.norm(principal, axis=-1, keepdims=True)
        axis = np.where(angle > 1e-12, principal/np.maximum(angle, 1e-12), [1., 0, 0])
        candidate = np.stack([principal, principal-2*np.pi*axis], 2)
        # Squared distance of each candidate outside the samples' box (F, drivers, 2).
        box = low.reshape(-1, 3)[:, None], high.reshape(-1, 3)[:, None]
        outside = ((candidate-np.clip(candidate, *box))**2).sum(-1)
        first = outside.argmin(-1)
        # The other candidate's extra distance outside on the kernel's scale, widened as the nearer one lies outside.
        nearer = np.take_along_axis(outside, first[..., None], 2)[..., 0]
        penalty = (outside.max(-1)-nearer)/(2*np.maximum(BANDWIDTH**2, nearer))
        x, samples_t, samples_r = (np.asarray(group[name], float) for name in ('x', 't', 'r'))
        position, turn = np.zeros((len(q), len(group['bones']), 3)), np.zeros((len(q), len(group['bones']), 4))

        def kernel(frames, swap):
            """Kernel weights at the frames with the drivers in swap taking their other candidate, and the clamped
            query's squared distance to its nearest sample."""
            pick = first[frames] ^ swap
            query = np.take_along_axis(candidate[frames], pick[..., None, None], 2)[:, :, 0].reshape(len(frames), -1)
            clamped = np.clip(query, low, high)
            near = np.maximum((clamped*clamped).sum(1)[:, None]+(x*x).sum(1)[None]-2*clamped@x.T, 0).min(1)
            return weights(x, query, low, high), near, penalty[frames][:, swap].sum(1)
        for s in range(0, len(q), FRAME_BLOCK):
            block = np.arange(s, min(s+FRAME_BLOCK, len(q)))
            w, near, _ = kernel(block, np.zeros(len(group['drivers']), bool))
            # A combination of candidates mixes in by exp(-its penalties - its nearest sample's extra squared distance
            # on the kernel's widened scale); a driver's other candidate counts where that can exceed exp(-25).
            ambiguous = penalty[block] <= (25+near/(2*BANDWIDTH**2))[:, None]
            # Every combination of other candidates over the drivers some frame keeps.
            combos = set()
            for row in np.unique(ambiguous, axis=0):
                subsets = [()]
                for k in np.flatnonzero(row):
                    subsets += [c+(k,) for c in subsets]
                combos.update(subsets)
            mixed = []
            for combo in sorted(combos-{()}):
                swap = np.zeros(len(group['drivers']), bool)
                swap[list(combo)] = True
                rows = np.flatnonzero(np.all(ambiguous[:, swap], 1))
                mixed.append((rows,)+kernel(block[rows], swap))
            if mixed:
                least = near.copy()
                for rows, _, d, _ in mixed:
                    np.minimum.at(least, rows, d)
                scale = 2*np.maximum(BANDWIDTH**2, least)
                share = np.exp(-(near-least)/scale)
                w = w*share[:, None]
                for rows, wc, d, p in mixed:
                    m = np.exp(-p-(d-least[rows])/scale[rows])
                    w[rows] += m[:, None]*wc
                    share[rows] += m
                w /= share[:, None]
            position[block], turn[block] = _blend(w, samples_t, samples_r)
        for b, name in enumerate(group['bones']):
            if name in index:
                j = index[name]
                t[:, j] = position[:, b]
                q[:, j] = qmul(np.broadcast_to(q0[j], (len(q), 4)), turn[:, b])
    for name, value in model['fingers']['default'].items():
        if name in index:
            q[:, index[name]] = value
    return q, t


GROUP_ARRAYS = ('x', 'low', 'high', 't', 'r')


def save(model, path):
    """Write the model to path through a temporary file: each group's arrays as .npy entries of an npz and the rest
    as its JSON 'structure' entry. Fixed entry times keep the bytes of the same model the same."""
    arrays, structure = {}, dict(model, groups=[])
    for k, group in enumerate(model['groups']):
        structure['groups'].append(dict(drivers=group['drivers'], bones=group['bones']))
        arrays.update({'g%d_%s' % (k, name): group[name] for name in GROUP_ARRAYS})
    arrays['structure'] = np.array(json.dumps(structure, allow_nan=False))
    path = Path(path)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=path.name+'.', suffix='.tmp')
    with os.fdopen(fd, 'wb') as stream, zipfile.ZipFile(stream, 'w') as archive:
        for name, array in arrays.items():
            with archive.open(zipfile.ZipInfo(name+'.npy', (1980, 1, 1, 0, 0, 0)), 'w') as entry:
                np.lib.format.write_array(entry, np.asarray(array), allow_pickle=False)
    os.replace(temporary, path)


def read(path):
    with np.load(path, allow_pickle=False) as data:
        model = json.loads(str(data['structure']))
        model['groups'] = [dict(group, **{name: data['g%d_%s' % (k, name)] for name in GROUP_ARRAYS})
                           for k, group in enumerate(model['groups'])]
    return model


def cache_stem(package):
    """The name of package's cache files: its key_text with the overlay revision after a +, then the installed file's stem,
    which tells a replaced build of the same version apart."""
    return package.key_text.replace('#', '+')+'+'+package.path.stem


def load(package, cache_dir):
    """(model, sha256 of its file) of package, cached in cache_dir; fitting a new one removes the character's other
    secondary caches."""
    cache = Path(cache_dir)
    path = cache/(cache_stem(package)+'.secondary-v2.npz')
    if not path.exists():
        cache.mkdir(parents=True, exist_ok=True)
        save(fit(package.root), path)
        for old in cache.glob(package.id+'@*.secondary-v2.npz'):
            if old != path:
                old.unlink(missing_ok=True)
    return read(path), digest(path)


# Evaluation.
def twist_rules(rig_doc, humanoid=None):
    """{twist node: (roll source node, roll axis in the source's parent frame, axis in the node's parent frame,
    the node's share of the roll)} for the share rule baseline."""
    names = node_names(rig_doc)
    index = rig_humanoid(rig_doc, humanoid)
    nodes = rig_doc['nodes']
    world_r, world_p = [None]*len(nodes), [None]*len(nodes)
    for i, n in enumerate(nodes):
        r, p = qmat(np.array(n['rotation'], float))*np.array(n['scale'], float), np.array(n['position'], float)
        par = n['parent']
        world_r[i], world_p[i] = (r, p) if par < 0 else (world_r[par] @ r, world_r[par] @ p+world_p[par])
    frame = [r/np.linalg.norm(r, axis=0) for r in world_r]
    out = {}
    for side in 'LR':
        for seg, end, source, twists, shares in TWIST_RULES:
            s, e = index.get(bone(side, seg)), index.get(bone(side, end))
            if s is None or e is None:
                continue
            axis = world_p[e]-world_p[s]
            axis /= np.linalg.norm(axis)
            src = s if source == 'self' else e
            u = frame[nodes[src]['parent']].T @ axis
            previous = 1. if source == 'self' else 0.
            for twist, share in zip(twists, shares):
                j = index.get(bone(side, twist))
                if j is None:
                    continue
                out[names[j]] = (names[src], u, frame[nodes[j]['parent']].T @ axis, share-previous)
                previous = share
    return out


def _stats(values):
    values = np.concatenate([np.ravel(v) for v in values]) if values else np.zeros(0)
    if not len(values):
        return None
    return dict(median=float(np.median(values)), p95=float(np.percentile(values, 95)))


def evaluate(data):
    """Errors on the clips of fold 0, held out from the fit, of the model and its baselines, per bone class; 'model'
    pools the model's errors over the corrective and twist bones."""
    names, pose, groups = data['names'], data['pose'], data['groups']
    sub = data['sub_rig']
    rest = np.array([n['position']+n['rotation']+n['scale'] for n in sub['nodes']], float)
    column = {n: k for k, n in enumerate(names)}
    body = [column[n] for n in names if n in data['body']]
    rules = twist_rules(data['rig'], data['humanoid'])
    # Bones that never leave rest score zero for every method; leave them out of the pooled numbers.
    moving = [k for k, n in enumerate(names) if data['kinds'].get(n) in ('corrective', 'twist') and (
        np.concatenate([pose[:, k, :3], _delta(pose[:, k], rest[k])], 1).var(0) > MIN_VARIANCE).any()]
    errors = {}

    def add(cls, method, name, position, rotation):
        entry = errors.setdefault(cls, {}).setdefault(method, {}).setdefault(name, ([], []))
        entry[0].append(position)
        entry[1].append(rotation)

    test = fold_of(groups) == 0
    truth = pose[test]
    q_in = np.repeat(rest[None, :, 3:7], test.sum(), 0)
    t_in = np.repeat(rest[None, :, :3], test.sum(), 0)
    q_in[:, body], t_in[:, body] = truth[:, body, 3:7], truth[:, body, :3]
    predicted = {}
    for method, children in [('model', None), ('model_with_children', True), ('model_ancestors_only', False)]:
        model = fit_data(data, ~test, children)
        predicted[method] = apply(model, sub, q_in, t_in)
    for k in moving:
        name = names[k]
        cls = data['kinds'][name]
        pos = lambda p: 1000*np.linalg.norm(p-truth[:, k, :3], axis=-1)
        for method, (q, t) in predicted.items():
            add(cls, method, name, pos(t[:, k]), angle_between_deg(q[:, k], truth[:, k, 3:7]))
        add(cls, 'rest', name, pos(rest[k, :3]), angle_between_deg(rest[k, 3:7], truth[:, k, 3:7]))
        if name in rules:
            src, u, axis, share = rules[name]
            s = column[src]
            tau = roll(qmul(truth[:, s, 3:7], qconj(rest[s, 3:7])), u)
            rule = qmul(qexp(axis*(share*tau)[:, None]), np.broadcast_to(rest[k, 3:7], (len(tau), 4)))
            add(cls, 'share_rule', name, pos(rest[k, :3]), angle_between_deg(rule, truth[:, k, 3:7]))
    for side, clusters in finger_clusters(names, pose[~test], data['fingers']).items():
        fingers = list(clusters[0]['pose'])
        cols = [column[n] for n in fingers]
        real = truth[:, cols, 3:7]
        default = np.array([model['fingers']['default'][n] for n in fingers])
        centre = np.array([[c['pose'][n] for n in fingers] for c in clusters])
        near = np.stack([angle_between_deg(c[None], real) for c in centre])
        best = near.mean(2).argmin(0)
        for name, err in [('default', angle_between_deg(default[None], real)), ('rest', angle_between_deg(rest[cols, 3:7][None], real)),
                          ('nearest_cluster', near[best, np.arange(len(best))])]:
            add('finger', name, side, None, err)
    helpers = [b for cls in ('corrective', 'twist') for b in errors.get(cls, {}).get('model', {}).values()]
    report = dict(held_out_fold=0, held_out_samples=int(test.sum()), classes={}, per_bone={},
                  model=dict(position_mm=_stats([p for b in helpers for p in b[0]]),
                             rotation_deg=_stats([r for b in helpers for r in b[1]])))
    for cls, methods in errors.items():
        report['classes'][cls] = {m: dict(position_mm=_stats([p for v in b.values() for p in v[0] if p is not None]),
                                          rotation_deg=_stats([r for v in b.values() for r in v[1]]))
                                  for m, b in methods.items()}
        for m, b in methods.items():
            for name, (p, r) in b.items():
                report['per_bone'].setdefault(name, {})[m] = dict(
                    position_mm=_stats([x for x in p if x is not None]), rotation_deg=_stats(r))
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--package', required=True)
    parser.add_argument('--out', required=True)
    parser.add_argument('--report', required=True)
    args = parser.parse_args(argv)
    package = Package(args.package)
    data = dataset(package.root)
    model = fit_data(data)
    model['character'] = package.id
    report = dict(evaluate(data), character=model['character'], rate=data['rate'], clips=len(data['clip_names']),
                  samples=len(data['pose']), skipped={k: dict(count=len(v), clips=v) for k, v in data['skipped'].items()},
                  dense_vs_oracle_max_abs=data['oracle_check'])
    for path in (args.out, args.report):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    save(model, args.out)
    Path(args.report).write_text(json.dumps(report, indent=1, allow_nan=False)+'\n', encoding='utf-8')


if __name__ == '__main__':
    main()
