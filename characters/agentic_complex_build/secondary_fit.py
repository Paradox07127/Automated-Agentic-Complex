"""Learn from a character's own clips how corrective, twist and finger bones and hanging cloth follow the 22 body bones.

Generated motion drives only the body bones. Corrective and twist bones take a normalised Gaussian kernel average
(Nadaraya-Watson) of their poses in the character's own clip samples, weighted by the distance of the local rotation vectors
(relative to rest) of their driver body bones, so every output is a convex combination of poses the character took; fingers
get the mean relaxed hand pose. A skirt or coat follows the lean of the trunk bone it hangs from and the turns of the thighs,
interpolated between her samples, and comes no nearer to a thigh than in her clips; the cloth solver moves it on from there.
Quaternions are Unity xyzw."""
from concurrent.futures import ThreadPoolExecutor
import itertools
import json
import os
from pathlib import Path
import re
import tempfile
import zipfile

import numpy as np

from character import pack_rows
from . import keys_v2
from .common import need
from .mmd.rig_math import DIGITS, bone, humanoid_ids, pack_humanoid
from .mmd.rotation import as_matrix, as_rotvec, from_rotvec, qconj, qmul
from .motion_graph import GENERATED_KINDS, IMPORTED_KINDS

PELVIS = 'Pelvis'  # rig-profile.json's slot of the anatomical pelvis, which no humanoid bone is
BODY = ('spine', 'chest', 'upperChest', 'neck', 'head') + tuple(
    bone(side, part) for side in 'LR'
    for part in ('Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes'))
CORRECTIVE = re.compile(r'^corrective_|_t[yz]_(plus|minus)$|_bend_jnt$')
TWIST = re.compile(r'Twist|_SP_twist_\d+$')
FINGERS = {side: tuple(bone(side, digit+segment) for digit, segments in DIGITS for segment in segments) for side in 'LR'}
# Clips whose secondary bones are not the character's own animation.
FOREIGN = ('shared-biped-retarget', 'immutable-source-time-window', *sorted(IMPORTED_KINDS), *sorted(GENERATED_KINDS))
RATE = 15.0  # samples per second of a clip
FOLDS = 5
BANDWIDTH = 0.2  # radians: the narrowest kernel; a query farther from every sample widens it
MAX_SAMPLES = 4000  # kept training rows per driver set
MAX_HELD_OUT = 1000  # held-out rows that pick a bone's driver set
FRAME_BLOCK = 128  # frames apply blends at once: the kernel holds (frames, samples) arrays
BLOCKS_AT_ONCE = 8
DRIVERS_AT_ONCE = 4
MIN_VARIANCE = 1e-8
CLOTH = 'interaction', 'actor-cloth.json'
KEYED = 1.0  # degrees off rest: a clip that turns no bone of a team farther leaves its cloth to the game's cloth layers
KNOTS = 800  # samples the cloth of a team is interpolated between
ROUGHNESS = 0.3  # radians: how far apart two of them may be and still differ by chance; 0 would meet each one
NEAREST = 2  # percent of her samples in which cloth may lie nearer to a thigh than it is let: a few clips fold it into her
LIVE_STRIDE = 4  # Live reads every fourth sample: the same poses within a few degrees, in a quarter of the time


def node_names(rig_doc):
    return [n['path'].split('/')[-1] for n in rig_doc['nodes']]


def pack_pelvis(pack_path):
    """The node path of PELVIS in the rig-profile.json that the presentation document at pack_path (a Traversable at the
    package root) lists, None without either."""
    path = pack_rows.find(pack_path.parent, json.loads(pack_path.read_text(encoding='utf-8')), 'interaction', 'rig-profile.json')
    bones = [] if path is None else json.loads(path.read_bytes())['bones']
    return next((b['path'] for b in bones if b['slot'] == PELVIS), None)


def _line(rig_doc, trunk, node):
    """The nodes from the child of `trunk` down to `node`; None when node is not under trunk."""
    out = []
    while node != trunk:
        if node < 0:
            return None
        out.append(node)
        node = rig_doc['nodes'][node]['parent']
    return out[::-1]


def hung_cloth(rig_doc, ids, trunk, teams):
    """The cloth that hangs around her from one bone of her trunk, as node names: [dict(trunk, holder: that bone,
    thighs, tops: the first bone of each chain, bones: the team's others that the cloth solver does not move)], a holder's
    chains before those under them.
    ids: humanoid_ids; trunk: the node of the pelvis or, without one, the hips; teams: actor-cloth.json's."""
    names = node_names(rig_doc)
    spine = {trunk, *(ids[b] for b in ('spine', 'chest', 'upperChest') if b in ids)}
    thighs = [ids[bone(side, 'UpperLeg')] for side in 'LR']
    out = []
    for team in teams:
        members = [names.index(b['bone']) for b in team['bones']] if team['enabled'] else []
        tops = [i for i in members if rig_doc['nodes'][i]['parent'] not in members]
        lines = [_line(rig_doc, trunk, i) for i in (*tops, *thighs)]
        if not tops or None in lines:
            continue
        holders = {next((n for n in reversed(line) if n in ids.values()), trunk) for line in lines[:len(tops)]}
        if len(holders) == 1 and holders <= spine:
            out.append((min(tops), dict(trunk=names[trunk], holder=names[holders.pop()], thighs=[names[i] for i in thighs],
                                        tops=[names[i] for i in tops],
                                        bones=[names[i] for i, b in zip(members, team['bones']) if i not in tops and b['attribute'] != 'Move'])))
    return [team for _, team in sorted(out, key=lambda row: row[0])]


def roles(rig_doc, humanoid=None, pelvis=None):
    """(body bone names, {node name: 'corrective', 'twist' or 'finger'}, {side: its finger joint names}); pelvis:
    pack_pelvis's path, the one rig node at it or ending in '/' and it."""
    names, paths = node_names(rig_doc), [n['path'] for n in rig_doc['nodes']]
    ids = humanoid_ids(humanoid, paths)
    at = [] if pelvis is None else [i for i, p in enumerate(paths) if p == pelvis or p.endswith('/'+pelvis)]
    need(pelvis is None or len(at) == 1, 'pelvis_node_missing_or_ambiguous')
    body = [names[i] for i in at] + [names[ids[b]] for b in BODY if b in ids]
    twists = {names[j] for b, j in ids.items() if 'Twist' in b}
    joints = {side: {names[ids[f]] for f in FINGERS[side] if f in ids} for side in 'LR'}
    kinds = {}
    for n in names:
        if CORRECTIVE.search(n):
            kinds[n] = 'corrective'
        elif TWIST.search(n) or n in twists:
            kinds[n] = 'twist'
        elif n in joints['L'] or n in joints['R']:
            kinds[n] = 'finger'
    return body, kinds, {side: {n for n in joints[side] if kinds[n] == 'finger'} for side in 'LR'}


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


def qmean(q):
    """Sign-aligned, normalised mean over axis 0."""
    m = q[0]
    for _ in range(3):
        aligned = np.where(np.sum(q*m, -1, keepdims=True) < 0, -q, q)
        m = aligned.mean(0)
        m = m/np.linalg.norm(m, axis=-1, keepdims=True)
    return m


def sample_clip(root, clip, rest, times, nodes):
    """Local TRS (F, len(nodes), 10) of the clip at times in [0, length]; unanimated channels keep rest."""
    raw = (root/clip['keys']['file']).read_bytes()
    curves = clip.get('curves')
    if raw[:8] == keys_v2.MAGIC2:
        # A table in the clip's own JSON describes the keys of every node.
        only = set(nodes) if curves is None else None
        curves = keys_v2.curve_table(raw, clip.get('curve_wrap', []), only) if curves is None else curves
        raw = keys_v2.decode(raw, only)
    need(isinstance(curves, list), 'missing_clip_curves')
    need(raw[:8] == keys_v2.MAGIC1, 'unknown_key_payload')
    keys = np.frombuffer(raw, keys_v2.KEY, offset=8)
    column = {n: k for k, n in enumerate(nodes)}
    pose = np.repeat(rest[None, nodes], len(times), 0)
    base = {'position': 0, 'rotation': 3, 'scale': 7}
    used = [c for c in curves if c['node'] in column]
    if used:
        starts, counts = [(c['offset']-8)//28 for c in used], [c['count'] for c in used]
        wraps = [c['pre_wrap'] for c in used], [c['post_wrap'] for c in used]
        pose[:, [column[c['node']] for c in used], [base[c['attribute']]+c['component'] for c in used]] = \
            keys_v2.sample(keys, starts, counts, wraps, times).T
    pose[..., 3:7] /= np.linalg.norm(pose[..., 3:7], axis=-1, keepdims=True)
    return pose


def dataset(root):
    """Samples of the character's own clips at the body, corrective, twist, finger and hung_cloth nodes; root: the package
    root, a Traversable."""
    read = lambda path: json.loads((root/path).read_text(encoding='utf-8'))
    manifest = read('actor/manifest.json')
    rig_doc = read(manifest['rig']['file'])
    humanoid, pelvis = pack_humanoid(root/'presentation.json'), pack_pelvis(root/'presentation.json')
    body, kinds, fingers = roles(rig_doc, humanoid, pelvis)
    names = node_names(rig_doc)
    ids = humanoid_ids(humanoid, [n['path'] for n in rig_doc['nodes']])
    teams = pack_rows.find(root, read('presentation.json'), *CLOTH)
    cloth = [] if teams is None else hung_cloth(rig_doc, ids, ids['hips'] if pelvis is None else names.index(body[0]),
                                                json.loads(teams.read_text(encoding='utf-8'))['teams'])
    # A team's bones and all between the trunk and its holder, its tops and the thighs.
    on_cloth = {i for team in cloth for n in (team['holder'], *team['thighs'], *team['tops'], *team['bones'])
                for i in _line(rig_doc, names.index(team['trunk']), names.index(n))}
    rest = np.array([n['position']+n['rotation']+n['scale'] for n in rig_doc['nodes']], float)
    nodes = [i for i, n in enumerate(names) if n in body or n in kinds or i in on_cloth]
    poses = []
    for entry in manifest['clips']:
        clip = read(entry['file'])
        # An installed package's clip keeps only curve_provenance.kind; a time window keeps its source_time_range.
        if clip.get('source_time_range') or clip.get('curve_provenance', {}).get('kind') in FOREIGN:
            continue
        times = np.linspace(0, clip['length'], max(2, int(round(clip['length']*RATE))+1))
        try:
            poses.append(sample_clip(root, clip, rest, times, nodes))
        except ValueError:  # a clip of weighted tangents or without curves trains nothing
            continue
    need(len(poses) >= FOLDS, 'too_few_clips')
    return dict(rig=rig_doc, body=body, kinds=kinds, fingers=fingers, cloth=cloth, names=[names[i] for i in nodes], rest=rest[nodes],
                pose=np.concatenate(poses), groups=np.repeat(np.arange(len(poses)), [len(p) for p in poses]))


def drivers(rig_doc, name, body, children):
    """The first two body-bone (names in body) ancestors, skipping non-body bones; with children, also the first one's
    body-bone children, whose roll the forearm and calf twist bones follow."""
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


def _turn(pose, rest):
    """The local rotation relative to rest, in the bone's own frame, as a quaternion with w >= 0."""
    d = qmul(qconj(rest[..., 3:7]), pose[..., 3:7])
    return np.where(d[..., 3:] < 0, -d, d)


def _spaced(rows, most):
    """At most `most` of rows, evenly spaced."""
    return rows if len(rows) <= most else rows[np.linspace(0, len(rows)-1, most).round().astype(int)]


def weights(x, query, low, high):
    """(normalised Gaussian kernel weights (queries, samples) of the samples x (S, D) at the queries (F, D) clamped to the
    box [low, high], each clamped query's squared distance to its nearest sample); the bandwidth is BANDWIDTH or, wider,
    that distance."""
    query = np.clip(query, low, high)
    # In place: Windows takes longer to hand out arrays of this size than NumPy to fill them.
    w = query@x.T
    w *= -2
    w += (query*query).sum(1)[:, None]
    w += (x*x).sum(1)
    np.maximum(w, 0, out=w)
    near = w.min(1, keepdims=True)
    w -= near
    w /= -2*np.maximum(BANDWIDTH**2, near)
    np.exp(w, out=w)
    w /= w.sum(1, keepdims=True)
    return w, near[:, 0]


def _blend(w, t, r):
    """(positions (F, B, 3), unit turns (F, B, 4)): the w-weighted means of the samples' t (S, B, 3) and r (S, B, 4)."""
    # Each sample on the hemisphere of the query's heaviest one: turns near a half turn otherwise cancel.
    ref, out = r[w.argmax(1)], np.empty((len(w),)+r.shape[1:])
    for b in range(r.shape[1]):
        side = ref[:, b]@r[:, b].T
        out[:, b] = np.copysign(w, side, out=side)@r[:, b]
    return (w@t.reshape(len(t), -1)).reshape(len(w), -1, 3), out/np.linalg.norm(out, axis=-1, keepdims=True)


def _against(rig_doc, trunk, q, node):
    """The turn (F, 4) of node's frame against trunk's since rest, in trunk's; q: the local rotations (F, 4) of a node."""
    now, rest = np.array([[0., 0, 0, 1]]), np.array([0., 0, 0, 1])
    for i in _line(rig_doc, trunk, node):
        now, rest = qmul(now, q(i)), qmul(rest, np.array(rig_doc['nodes'][i]['rotation'], float))
    return qmul(now, qconj(rest)), rest


def _hang(rig_doc, index, team, q):
    """(what the team follows (F, 9): the rotation vectors of its thighs and its holder against the trunk; the turn (F, 4)
    its tops are counted from, half its holder's: a skirt's waist lies between the two)."""
    trunk = index[team['trunk']]
    turns = [_against(rig_doc, trunk, q, index[n])[0] for n in (*team['thighs'], team['holder'])]
    lean = np.where(turns[2][:, 3:] < 0, -turns[2], turns[2])
    half = lean+[0, 0, 0, 1]
    # The trunk itself holds a skirt that hangs from the pelvis: no lean, for any number of frames.
    x = np.concatenate([as_rotvec(np.broadcast_to(r, turns[0].shape)) for r in turns], -1)
    return x, np.broadcast_to(half/np.linalg.norm(half, axis=-1, keepdims=True), turns[0].shape)


def _around(rig_doc, index, team):
    """dict(chains: [(columns of r, how much each of _hang's nine numbers counts for them)], a chain's bones together; out
    (K, 3): the way out from between the thighs to each top at rest; down (3,)), in the trunk's frame. A chain follows its
    holder and the thigh on its side in full, the other thigh the less the nearer its top lies to its own: a clip that
    raises both legs so also tells how the cloth over one leg gives way when that one is raised alone."""
    trunk = index[team['trunk']]

    def place(name):
        at, turn = np.zeros(3), np.array([0., 0, 0, 1])
        for i in _line(rig_doc, trunk, index[name]):
            node = rig_doc['nodes'][i]
            at, turn = at+as_matrix(turn)@np.array(node['position'], float), qmul(turn, np.array(node['rotation'], float))
        return at
    stands = np.array([0., 0, 0, 1])
    for i in _line(rig_doc, -1, trunk):
        stands = qmul(stands, np.array(rig_doc['nodes'][i]['rotation'], float))
    down = as_matrix(qconj(stands))@[0., -1, 0]
    left, right = (place(n) for n in team['thighs'])
    across, tops = (right-left)/((right-left)@(right-left)), np.array([place(n) for n in team['tops']])
    chains = []
    for k, (top, side) in enumerate(zip(team['tops'], 2*(tops-left)@across-1)):  # side: -1 at the left thigh, 1 at the right
        bones = [k]+[len(tops)+b for b, n in enumerate(team['bones']) if _line(rig_doc, index[top], index[n]) is not None]
        chains.append((bones, [float(max(1-max(side, 0), 0))]*3+[float(max(1+min(side, 0), 0))]*3+[1.]*3))
    out = tops-(left+right)/2
    out -= (out@down)[:, None]*down
    return dict(chains=chains, out=(out/np.linalg.norm(out, axis=1, keepdims=True)).tolist(), down=down.tolist())


def _swung(q, down, out):
    """How far (F, K) the turns q (F, K or 1, 4) swing what hangs `down` to the side of each of `out` (K, 3), radians in
    [-pi/2, pi/2]: none for a leg raised at right angles to it."""
    return np.arcsin(np.clip((as_matrix(q)@np.array(down)*np.array(out)).sum(-1), -1, 1))


def _apart(a, b):
    return np.sqrt(np.maximum((a*a).sum(1)[:, None]+(b*b).sum(1)[None]-2*a@b.T, 0))


def fit_cloth(data):
    """hung_cloth's teams with _around's fields and, from the samples of the clips that key the team: x (S, 9), low and high,
    what it follows; near (K, 2), at most 0: how much less than each thigh a top is let to swing its way out; pull (S+1, B, 4):
    the turn of its tops against _hang's and of its bones from rest is, at a query, the sum of the samples' rows times minus
    their distance and the last row (kriging with a linear variogram). Between two samples that turns the cloth evenly from one
    to the other: her clips may stand and sit and hold nothing between. Without the teams that fewer than FOLDS clips key."""
    pose, groups, names, rest, rig_doc = data['pose'], data['groups'], data['names'], data['rest'], data['rig']
    index = {n: i for i, n in enumerate(node_names(rig_doc))}
    column = {index[n]: k for k, n in enumerate(names)}
    out = []
    for team in data['cloth']:
        k = [column[index[n]] for n in (*team['tops'], *team['bones'])]
        off = np.degrees(np.linalg.norm(as_rotvec(_turn(pose[:, k], rest[k])), axis=-1)).max(1)
        keyed = [g for g in np.unique(groups) if off[groups == g].max() > KEYED]
        if len(keyed) < FOLDS:
            continue
        rows = _spaced(np.flatnonzero(np.isin(groups, keyed)), KNOTS)
        q = lambda i: pose[rows, column[i], 3:7]
        x, half = _hang(rig_doc, index, team, q)
        tops = [qmul(qconj(half), _against(rig_doc, index[team['trunk']], q, index[n])[0]) for n in team['tops']]
        r = np.concatenate([np.stack(tops, 1), _turn(pose[rows][:, k[len(tops):]], rest[k[len(tops):]])], 1)
        around = _around(rig_doc, index, team)
        swung = lambda turn: _swung(turn, around['down'], around['out'])
        least = [np.percentile(swung(qmul(half[:, None], r[:, :len(tops)]))-swung(from_rotvec(leg)[:, None]), NEAREST, axis=0)
                 for leg in (x[:, :3], x[:, 3:6])]
        r = np.where((r*qmean(r)).sum(-1, keepdims=True) < 0, -r, r)
        pull = np.zeros((len(x)+1,)+r.shape[1:], np.float32)
        for bones, counts in around['chains']:
            system = np.ones((len(x)+1, len(x)+1))
            system[:-1, :-1] = ROUGHNESS*np.eye(len(x))-_apart(x*counts, x*counts)
            system[-1, -1] = 0
            known = np.concatenate([r[:, bones].reshape(len(x), -1), np.zeros((1, 4*len(bones)))])
            pull[:, bones] = np.linalg.solve(system, known).reshape(len(x)+1, len(bones), 4)
        x = x.astype(np.float32)
        out.append(dict(team, **around, x=x, low=x.min(0), high=x.max(0), near=np.minimum(np.stack(least, 1), 0).astype(np.float32), pull=pull))
    return out


def hang(model, rig_doc, q):
    """Sets the hanging cloth in the Unity local q (F, N, 4), whose body bones are set, in place."""
    index = {n: i for i, n in enumerate(node_names(rig_doc))}
    for team in model['cloth']:
        x, half = _hang(rig_doc, index, team, lambda i: q[:, i])
        legs = [from_rotvec(leg)[:, None] for leg in (x[:, :3], x[:, 3:6])]
        x, turn = np.clip(x, team['low'], team['high']), np.empty((len(q),)+team['pull'].shape[1:])
        for bones, counts in team['chains']:
            pull = team['pull'][:, bones].reshape(len(team['pull']), -1)
            turn[:, bones] = (pull[-1]-_apart(x*counts, team['x']*counts)@pull[:-1]).reshape(len(q), len(bones), 4)
        turn /= np.linalg.norm(turn, axis=-1, keepdims=True)
        # A leg that swings out farther than in any clip of hers takes the cloth over it along.
        down, out = np.array(team['down']), np.array(team['out'])
        top = qmul(half[:, None], turn[:, :len(out)])
        short = np.max([np.maximum(team['near'][:, s]-(_swung(top, down, out)-_swung(leg, down, out)), 0)
                        * [counts[3*s] for _, counts in team['chains']] for s, leg in enumerate(legs)], 0)
        top = qmul(from_rotvec(short[..., None]*np.cross(down, out)), top)
        rest = lambda nodes: np.array([rig_doc['nodes'][i]['rotation'] for i in nodes], float).reshape(-1, 4)
        tops, bones = [index[n] for n in team['tops']], [index[n] for n in team['bones']]
        for up in {rig_doc['nodes'][i]['parent'] for i in tops}:
            at = [k for k, i in enumerate(tops) if rig_doc['nodes'][i]['parent'] == up]
            here = [tops[k] for k in at]
            over, over_rest = _against(rig_doc, index[team['trunk']], lambda i: q[:, i], up)
            q[:, here] = qmul(qconj(qmul(over, over_rest))[:, None],
                              qmul(top[:, at], qmul(over_rest, rest(here))))
        q[:, bones] = qmul(rest(bones), turn[:, len(tops):])


def _soften(turn):
    """Each inner frame of the unit turns (F, B, 4), in place, the mean with its neighbours: near half a turn of a limb the
    kernel's heaviest sample changes from one frame to the next, and that spreads the jump."""
    mid = turn[1:-1]
    near = lambda r: np.where((r*mid).sum(-1, keepdims=True) < 0, -r, r)
    turn[1:-1] = near(turn[:-2])+2*mid+near(turn[2:])
    turn /= np.linalg.norm(turn, axis=-1, keepdims=True)


def fit_data(data):
    """The model of dataset's samples: per driver set, its bones' poses in at most MAX_SAMPLES evenly spaced samples and the
    drivers' rotation vectors there. Each bone takes the driver set, with or without children, of the least error on
    held-out clips relative to each output's variance."""
    pose, groups, names, rest = data['pose'], data['groups'], data['names'], data['rest']
    column = {n: k for k, n in enumerate(names)}
    # One that no body bone carries has nothing to follow and rests.
    bones = [n for n in names if data['kinds'].get(n) in ('corrective', 'twist') and drivers(data['rig'], n, data['body'], True)]

    def inputs(driver, rows):
        return np.concatenate([as_rotvec(_turn(pose[rows, column[d]], rest[column[d]])) for d in driver], 1)
    choices = {n: list(dict.fromkeys(tuple(drivers(data['rig'], n, data['body'], c)) for c in (True, False))) for n in bones}
    clips = len(np.unique(groups))
    # Whole clips go to one fold.
    fold = (np.random.default_rng(0).permutation(clips) % FOLDS)[groups]
    train, test = _spaced(np.flatnonzero(fold != 0), MAX_SAMPLES), _spaced(np.flatnonzero(fold == 0), MAX_HELD_OUT)
    def scores(driver):
        users = [n for n, c in choices.items() if len(c) > 1 and driver in c]
        k = [column[n] for n in users]
        x = inputs(driver, train)
        t, r = _blend(weights(x, inputs(driver, test), x.min(0), x.max(0))[0], pose[train][:, k, :3],
                      _turn(pose[train][:, k], rest[k]))
        outputs = lambda p: np.concatenate([p[..., :3], as_rotvec(_turn(p, rest[k]))], -1)
        got, spread = np.concatenate([t, as_rotvec(r)], -1), outputs(pose[:, k]).var(0)
        return zip([(n, driver) for n in users], (((got-outputs(pose[test][:, k]))**2).mean(0)/np.maximum(spread, MIN_VARIANCE)).sum(-1))
    with ThreadPoolExecutor(DRIVERS_AT_ONCE) as pool:
        score = dict(itertools.chain.from_iterable(pool.map(scores, dict.fromkeys(d for c in choices.values() if len(c) > 1 for d in c))))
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
    fingers = {n: qmean(pose[:, [k], 3:7])[0].tolist() for side in 'LR' for k, n in enumerate(names) if n in data['fingers'][side]}
    return dict(envelope=envelope, groups=sets, cloth=fit_cloth(data), fingers=dict(default=fingers))


def apply(model, rig_doc, q, t, progress=lambda fraction: None):
    """Unity local q (F, N, 4), t (F, N, 3) with body bones set: returns new q, t with corrective and twist bones and
    hanging cloth interpolated from the body and fingers in the default hand pose."""
    q, t = np.array(q, float), np.array(t, float)
    names = node_names(rig_doc)
    index = {n: i for i, n in enumerate(names)}
    q0 = np.array([n['rotation'] for n in rig_doc['nodes']], float)
    for done, group in enumerate(model['groups']):
        progress(done/len(model['groups']))
        low, high = np.asarray(group['low'], float), np.asarray(group['high'], float)
        # Each driver's rotation has two rotation vectors near the samples: the principal one and the one a whole turn away.
        principal = np.stack([as_rotvec(qmul(qconj(q0[index[d]]), q[:, index[d]])) for d in group['drivers']], 1)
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
        x, samples_t, samples_r, least, most = (np.asarray(group[name], np.float32) for name in ('x', 't', 'r', 'low', 'high'))
        position, turn = np.zeros((len(q), len(group['bones']), 3)), np.zeros((len(q), len(group['bones']), 4))

        def kernel(frames, swap):
            """Kernel weights at the frames with the drivers in swap taking their other candidate, and the clamped
            query's squared distance to its nearest sample."""
            pick = first[frames] ^ swap
            query = np.take_along_axis(candidate[frames], pick[..., None, None], 2)[:, :, 0].reshape(len(frames), -1)
            return *weights(x, query.astype(np.float32), least, most), penalty[frames][:, swap].sum(1)
        def fill(s):
            block = np.arange(s, min(s+FRAME_BLOCK, len(q)))
            w, near, _ = kernel(block, np.zeros(len(group['drivers']), bool))
            # A combination of candidates mixes in by exp(-its penalties - its nearest sample's extra squared distance on the
            # kernel's widened scale); a driver's other candidate counts where that can exceed exp(-25).
            ambiguous = penalty[block] <= (25+near/(2*BANDWIDTH**2))[:, None]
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
                nearest = near.copy()
                for rows, _, d, _ in mixed:
                    np.minimum.at(nearest, rows, d)
                scale = 2*np.maximum(BANDWIDTH**2, nearest)
                share = np.exp(-(near-nearest)/scale)
                w = w*share[:, None]
                for rows, wc, d, p in mixed:
                    m = np.exp(-p-(d-nearest[rows])/scale[rows])
                    w[rows] += m[:, None]*wc
                    share[rows] += m
                w /= share[:, None]
            position[block], turn[block] = _blend(w, samples_t, samples_r)
        with ThreadPoolExecutor(BLOCKS_AT_ONCE) as pool:
            list(pool.map(fill, range(0, len(q), FRAME_BLOCK)))
        _soften(turn)
        position[1:-1] = (position[:-2]+2*position[1:-1]+position[2:])/4
        for b, name in enumerate(group['bones']):
            j = index[name]
            t[:, j] = position[:, b]
            q[:, j] = qmul(np.broadcast_to(q0[j], (len(q), 4)), turn[:, b])
    for name, value in model['fingers']['default'].items():
        q[:, index[name]] = value
    hang(model, rig_doc, q)
    return q, t


class Live:
    """apply for one pose at a time, without the fingers."""

    def __init__(self, model, rig_doc):
        index = {n: i for i, n in enumerate(node_names(rig_doc))}
        self.q0 = np.array([n['rotation'] for n in rig_doc['nodes']], float)
        groups = [dict(g, drivers=[index[d] for d in g['drivers']], bones=[index[b] for b in g['bones']]) for g in model['groups']]
        self.nodes = sorted({b for g in groups for b in g['bones']})
        self.rig_doc = rig_doc
        self.model = dict(cloth=model['cloth'])
        self.cloth = [index[n] for team in model['cloth'] for n in (*team['tops'], *team['bones'])]
        if not groups:
            return
        # Groups side by side, filled up to the most samples and drivers of any: a driver too many is all zeros, a sample too many `none`.
        samples = [len(g['x'][::LIVE_STRIDE]) for g in groups]
        most, drivers = max(samples), max(len(g['drivers']) for g in groups)
        self.drivers = np.zeros((len(groups), drivers), int)
        self.low, self.high = np.zeros((2, len(groups), drivers, 3))
        self.x = np.zeros((len(groups), most, 3*drivers), np.float32)
        self.none = np.arange(most) >= np.array(samples)[:, None]
        # Their bones in one row, each with its group.
        self.bones = [b for g in groups for b in g['bones']]
        self.group = [k for k, g in enumerate(groups) for _ in g['bones']]
        self.t, self.r = np.zeros((len(self.bones), most, 3), np.float32), np.zeros((len(self.bones), most, 4), np.float32)
        for k, (g, n) in enumerate(zip(groups, samples)):
            d, rows = len(g['drivers']), [row for row, group in enumerate(self.group) if group == k]
            self.drivers[k, :d] = g['drivers']
            self.low[k, :d], self.high[k, :d] = g['low'].reshape(d, 3), g['high'].reshape(d, 3)
            self.x[k, :n, :3*d] = g['x'][::LIVE_STRIDE]
            self.t[rows, :n] = np.moveaxis(g['t'][::LIVE_STRIDE].reshape(n, -1, 3), 1, 0)
            self.r[rows, :n] = np.moveaxis(g['r'][::LIVE_STRIDE], 1, 0)
        self.square = np.vecdot(self.x, self.x)

    def __call__(self, q, t):
        """Unity local q (N, 4) and t (N, 3) with the body bones set; the helper bones and the hanging cloth are set in place."""
        if self.nodes:
            self._help(q, t)
        hang(self.model, self.rig_doc, q[None])

    def _help(self, q, t):
        principal = as_rotvec(qmul(qconj(self.q0[self.drivers]), q[self.drivers]))
        angle = np.linalg.norm(principal, axis=-1, keepdims=True)
        around = principal - 2*np.pi*principal/np.maximum(angle, 1e-12)
        off = lambda v: np.square(v - np.clip(v, self.low, self.high)).sum(-1, keepdims=True)
        query = np.clip(np.where(off(around) < off(principal), around, principal), self.low, self.high).reshape(len(self.x), -1).astype(np.float32)
        d2 = np.maximum(self.square + np.vecdot(query, query)[:, None] - 2*np.matvec(self.x, query), 0)
        d2[self.none] = np.inf
        near = d2.min(1, keepdims=True)
        w = np.exp((near - d2)/(2*np.maximum(BANDWIDTH**2, near)))
        w[w <= 1e-4] = 0  # of the nearest sample's, 1
        w = (w/w.sum(1, keepdims=True))[self.group]
        t[self.bones] = np.vecmat(w, self.t)
        nearest = self.r[np.arange(len(self.bones)), d2.argmin(1)[self.group]]
        turn = np.vecmat(np.copysign(w, np.matvec(self.r, nearest)), self.r)
        q[self.bones] = qmul(self.q0[self.bones], turn/np.linalg.norm(turn, axis=-1, keepdims=True))


def follow(model, rig_doc, q, t, own, progress=lambda fraction: None):
    """apply for a pose with fingers and the twist bones `own` of its own, which stay."""
    groups = [g for g in model['groups'] if not own.issuperset(g['bones'])]
    moved = [n for g in groups for n in g['bones'] if n not in own]
    moved += [n for team in model['cloth'] for n in (*team['tops'], *team['bones'])]
    if not moved:
        return q, t
    got_q, got_t = apply(dict(model, groups=groups), rig_doc, q, t, progress)
    index = [node_names(rig_doc).index(n) for n in moved]
    q, t = q.copy(), t.copy()
    q[:, index], t[:, index] = got_q[:, index], got_t[:, index]
    return q, t


ARRAYS = dict(groups=('x', 'low', 'high', 't', 'r'), cloth=('x', 'low', 'high', 'near', 'pull'))


def save(model, path):
    """Write the model to path through a temporary file; fixed entry times keep the bytes of the same model the same."""
    arrays, structure = {}, dict(model, **{part: [] for part in ARRAYS})
    for part, kept in ARRAYS.items():
        for k, group in enumerate(model[part]):
            structure[part].append({name: value for name, value in group.items() if name not in kept})
            arrays.update({'%s%d_%s' % (part, k, name): group[name] for name in kept})
    arrays['structure'] = np.array(json.dumps(structure, allow_nan=False))
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=path.name+'.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'wb') as stream, zipfile.ZipFile(stream, 'w') as archive:
            for name, array in arrays.items():
                with archive.open(zipfile.ZipInfo(name+'.npy', (1980, 1, 1, 0, 0, 0)), 'w') as entry:
                    np.lib.format.write_array(entry, np.asarray(array), allow_pickle=False)
        os.replace(temporary, path)
    except BaseException:
        os.unlink(temporary)
        raise


def cache_stem(package):
    """The name of package's cache files. The installed file's stem and time tell a replaced build of the same version apart; what
    the user adds to her package holds no clip the fit reads."""
    return f'{package.id}@{package.version}+{package.path.stem}+{package.path.stat().st_mtime_ns // 1_000_000}'


def load(package, cache_dir):
    """package's model, cached in cache_dir; fitting a new one removes the character's other caches."""
    cache = Path(cache_dir)
    path = cache/(cache_stem(package)+'.secondary-v5.npz')
    if not path.exists():
        cache.mkdir(parents=True, exist_ok=True)
        save(fit_data(dataset(package.root)), path)
        for old in cache.glob(package.id+'@*'):
            if old != path and old.suffix != '.tmp':  # another process may be writing its own
                old.unlink(missing_ok=True)
    with np.load(path, allow_pickle=False) as data:
        model = json.loads(str(data['structure']))
        for part, kept in ARRAYS.items():
            model[part] = [dict(group, **{name: data['%s%d_%s' % (part, k, name)] for name in kept})
                           for k, group in enumerate(model[part])]
    return model
