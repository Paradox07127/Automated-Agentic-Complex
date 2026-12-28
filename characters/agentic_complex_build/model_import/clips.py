"""The base's clips in the model's proportions: the same turns, moves by the ratio of the legs, feet as high above the ground."""
from concurrent.futures import ThreadPoolExecutor
from itertools import batched

import numpy as np

from .. import keys_v2
from ..mmd.rotation import as_matrix, from_matrix
from .skeleton import SIDES

LEG = 'UpperLeg', 'LowerLeg', 'Foot'
# A foot this high (m, the base's) no longer keeps its height above the ground; between the two it keeps a share.
NEAR, FAR = .1, .3


def frames(header):
    """The header counts them only for the curves that have one key a frame; others may run on to its length."""
    return max(header[2], int(np.ceil(header[4]*header[3]-1e-3))+1)


def moments(header):
    """The times of frames(): float32, as the player compares them with its keys; one past the length is at the length."""
    n = frames(header); out = (np.arange(n)/header[3]).astype('<f4')
    if n > header[2]:out[-1] = min(out[-1], header[4])
    return out.astype(float)


def held(wrap):
    """The pair `wrap` with the modes that hold the end keys as 0: two wraps alike sample alike."""
    return tuple(m if m in (2, 4) else 0 for m in wrap)


def poses_at(header, rows, payload, values, times, wrap, rest, index, original):
    """Chain poses in node order: position, quaternion, scale, then the model's position if present."""
    keys = keys_v2.key_array(header, rows, payload, values)
    counts = rows['count']; samples = keys_v2.sample(keys, np.cumsum(counts)-counts, counts, wrap, times)
    pose = np.repeat(rest[:, None], len(times), 1)
    channel = np.array([0, 3, 7])[rows['attribute']]+rows['component']; channel[original:] += 10
    pose[index[rows['node']], :, channel] = samples
    return pose


def sampled(raw, times, nodes, wanted, wrap=(0, 0)):
    """node -> its local (n, 4, 4) matrices at times; and the nodes with a rotation curve."""
    header, table, data, values, _ = keys_v2.unpacked(raw)
    chain = list(wanted); index = np.full(len(nodes), -1); index[chain] = np.arange(len(chain))
    use = index[table['node']] >= 0; rows = table[use]
    rest = np.array([nodes[i]['position']+nodes[i]['rotation']+nodes[i]['scale'] for i in chain], float)
    pose = poses_at(header, rows, data, values[use], times, wrap, rest, index, len(rows))
    return matrices(pose, chain), set(rows['node'][rows['attribute'] == 1].tolist())


def matrices(pose, chain):
    m = np.empty((*pose.shape[:2], 4, 4))
    m[..., :3, :3] = as_matrix(pose[..., 3:7])*pose[..., None, 7:10]
    m[..., :3, 3] = pose[..., :3]; m[..., 3, :] = [0, 0, 0, 1]
    return dict(zip(chain, m))


def posed(local, nodes):
    out = {}
    for i in sorted(local):out[i] = out[nodes[i]['parent']]@local[i] if nodes[i]['parent'] in out else local[i]
    return out


def dot(a, b):return (a*b).sum(-1, keepdims=True)


def unit(m):return m[:, :3, :3]/np.linalg.norm(m[:, :3, :3], axis=1, keepdims=True)


def square(along, normal):
    out = normal-along*dot(along, normal); length = np.linalg.norm(out, axis=1)
    flat = length <= 1e-6
    if flat.any():
        axis = along[flat]; out[flat] = np.cross(axis, np.eye(3)[abs(axis).argmin(1)])
        length[flat] = np.linalg.norm(out[flat], axis=1)
    return out/length[:, None]


def frame(along, normal):
    along = along/np.linalg.norm(along, axis=1, keepdims=True); normal = square(along, normal)
    return np.stack([along, normal, np.cross(along, normal)], 2)


def reached(hip, knee, ankle, target, hinge):
    """The turns of thigh and calf in rig space that bring the ankle to `target`, or as near as the leg reaches, the knee in its plane.
    hinge: the knee's axis, for a leg too straight to show one."""
    thigh, calf = knee-hip, ankle-knee; a, b = np.linalg.norm(thigh, axis=1, keepdims=True), np.linalg.norm(calf, axis=1, keepdims=True)
    bend = np.cross(thigh, calf)/(a*b); normal = bend+hinge*np.maximum(0, .05-np.linalg.norm(bend, axis=1, keepdims=True))
    way = target-hip; far = np.linalg.norm(way, axis=1, keepdims=True); way = np.where(far > 1e-6, way, thigh); way /= np.linalg.norm(way, axis=1, keepdims=True)
    far = np.clip(far, np.maximum(abs(a-b)*1.001, 1e-3*(a+b)), np.maximum(.999*(a+b), np.linalg.norm(ankle-hip, axis=1, keepdims=True)))
    normal = square(way, normal)
    along = (a*a+far*far-b*b)/(2*far); aside = np.sqrt(np.maximum(a*a-along*along, 0)); new = way*along+np.cross(way, normal)*aside
    still = (np.linalg.norm(target-ankle, axis=1) < 1e-6)[:, None, None]
    return tuple(np.where(still, np.eye(3), frame(to, normal)@frame(bone, normal).transpose(0, 2, 1)) for to, bone in ((new, thigh), (way*far-new, calf)))


def grounded(poses, chain, fit, base_soles, soles, legs):
    """The six leg turns over a batch of frames. The rigs share local rotations and scales, only positions change."""
    pose = np.concatenate(poses, 1)
    first = np.cumsum([0]+[p.shape[1] for p in poses[:-1]])
    local = matrices(pose, chain); old = posed(local, fit.nodes)
    local = {i: m.copy() for i, m in local.items()}
    for m, p in zip(local.values(), pose):m[:, :3, 3] = p[:, 10:]
    new, out = posed(local, fit.rest), []
    rest = fit.old, fit.stood
    def soled(pose, points):return np.array([(pose[i]@[*p, 1])[..., :3] for i, p in points])
    hips = fit.slots['hips']; hinge = new[hips][:, :3, :3]@fit.old[hips][:3, :3].T@[1., 0, 0]
    for side, leg in enumerate(legs):
        # How far heel and toes lag behind the base's, each from its place at rest, for hers may stand wider; the lower one is on the ground.
        a, b = (soled(p, base_soles[2*side:2*side+2]) for p in (old, rest[0])); c, d = (soled(p, soles[2*side:2*side+2]) for p in (new, rest[1]))
        wanted = a[:, :, 1].min(0); lift = fit.scale*wanted-c[:, :, 1].min(0)
        lag = fit.scale*(a-b[:, None])-(c-d[:, None]); toes = np.clip((a[0, :, 1]-a[1, :, 1])/.04+.5, 0, 1)[:, None]; along = lag[0]*(1-toes)+lag[1]*toes
        share = np.clip((FAR-wanted)/(FAR-NEAR), 0, 1); share = share*share*(3-2*share)
        hip, knee, ankle = (new[i][:, :3, 3] for i in leg)
        thigh, calf = reached(hip, knee, ankle, ankle+share[:, None]*np.stack([along[:, 0], lift, along[:, 2]], 1), hinge); turns = [unit(new[i]) for i in leg]
        above = fit.nodes[leg[0]]['parent']; done = {above: unit(new[above]), leg[0]: thigh@turns[0], leg[1]: calf@turns[1], leg[2]: turns[2]}
        def turned(i):
            if i not in done:done[i] = turned(fit.nodes[i]['parent'])@unit(local[i])
            return done[i]
        for i in leg:
            q = from_matrix(turned(fit.nodes[i]['parent']).transpose(0, 2, 1)@done[i])
            # Continuity fixes every sign after the first except at an exact half turn, where both signs matter.
            ties = np.flatnonzero((q[1:]*q[:-1]).sum(1) == 0)
            at = np.concatenate([first, ties, ties+1])
            near = from_matrix(unit(local[i][at]))
            q[at] *= np.where(dot(q[at], near) < 0, -1, 1)
            out.append(q)
    return np.array(out)


def written(header, rows, data, times, legs):
    """Append all four components of each leg, even where the clip held one at rest."""
    _, _, count, rate, length, _, _, *weights = header
    if times is not None:
        nodes, q = legs; n = len(times)
        keys_v2.need(np.isfinite(q).all(), 'unsupported_model:clip_not_finite')
        # The player blends components: choose one sign from frame to frame within this clip.
        signs = np.where((q[:, 1:]*q[:, :-1]).sum(2) < 0, -1., 1.)
        q[:, 1:] *= np.cumprod(signs, 1)[..., None]
        # Past the frames the header counts, which its other curves of a key a frame keep, the keys go by their times.
        kind = keys_v2.CONST if n == 1 else keys_v2.UNIFORM if count in (0, n) and times[-1] == np.float32((n-1)/rate) else keys_v2.EXPLICIT
        if kind == keys_v2.UNIFORM:count = n
        turns = q.transpose(0, 2, 1).reshape(-1, n)
        if kind == keys_v2.EXPLICIT:turns = np.concatenate([np.broadcast_to(times, turns.shape), turns], 1)
        added = np.zeros(len(turns), keys_v2.ENTRY_DTYPE)
        added['node'], added['attribute'], added['component'] = np.repeat(nodes, 4), 1, np.arange(len(turns)) % 4
        added['kind'], added['count'], added['offset'] = kind, n, len(data)+np.arange(len(turns))*turns.shape[1]*4
        rows = np.concatenate([rows, added]); data += turns.astype('<f4').tobytes()
    return keys_v2.pack(count, rate, length, rows.tobytes(), data, weights), len(rows)


def winding(header, table, payload, values, wrap, nodes, root, last, hand):
    """Whether a clip turns the forearm's last twist bone the other way round than the hand: a third of the hand's turn, 60 degrees at most, is to lie between them."""
    lines = []
    for i in (last, hand):
        lines.append([])
        while i != root:lines[-1].insert(0, i); i = nodes[i]['parent']
    chain = sorted({i for line in lines for i in line}); index = np.full(len(nodes), -1); index[chain] = np.arange(len(chain)); use = index[table['node']] >= 0; rows = table[use]
    if last not in rows['node']:return False
    rest = np.array([nodes[i]['position']+nodes[i]['rotation']+nodes[i]['scale'] for i in chain], float); axis = np.array(nodes[hand]['position'])/np.linalg.norm(nodes[hand]['position'])
    local = matrices(poses_at(header, rows, payload, values[use], moments(header), wrap, rest, index, len(rows)), chain); turns = []
    for line in lines:
        turn, still = np.eye(3), np.eye(3)
        for i in line:turn = turn@unit(local[i]); still = still@as_matrix(np.array(nodes[i]['rotation'], float))
        q = from_matrix(turn@still.T); turns.append(2*np.arctan2(q[..., :3]@axis, q[..., 3]))
    return bool((np.cos(turns[0]-turns[1]) < 0).any())


def moved_batch(entries, fit, keep, base_soles, soles):
    """Yield (entry, keys, curve count), solving the legs of a few thousand frames at a time."""
    chain = set()
    for i, _ in base_soles+soles:
        while i > 0:chain.add(i); i = fit.nodes[i]['parent']
    chain = sorted(chain); index = np.full(len(keep), -1); index[chain] = np.arange(len(chain))
    legs = [[fit.slots[s+b] for b in LEG] for s in SIDES]; bones = [i for leg in legs for i in leg]
    leg = np.zeros_like(keep); leg[bones] = True
    old, new = (np.array([n['position'] for n in rig], float) for rig in (fit.nodes, fit.rest))
    rest = np.array([fit.nodes[i]['position']+fit.nodes[i]['rotation']+fit.nodes[i]['scale']+fit.rest[i]['position'] for i in chain], float)

    # Overlap the solver with sampling the next batch.
    def finish(batch):
        if not batch:return
        pending, result = batch
        turns = result.result()
        at = 0
        for entry, header, rows, data, times in pending:
            q = turns[:, at:at+len(times)]; at += len(times)
            yield entry, *written(header, rows, data, times, (bones, q))

    def unpacked():
        for group in batched(entries, 12):
            for (entry, _, wrap), parts in zip(group, pool.map(keys_v2.unpacked, (raw for _, raw, _ in group))):
                yield entry, wrap, parts

    with ThreadPoolExecutor(4) as pool:
        poses, pending, total, previous = [], [], 0, None
        for entry, wrap, (header, table, payload, values, ends) in unpacked():
            nodes = table['node']; rotation = (table['attribute'] == 1) & leg[nodes]
            solve = set(bones) <= set(nodes[rotation].tolist())
            keep_row = keep[nodes]
            for _, _, _, (root, *twists), hand in fit.twists:
                if winding(header, table, payload, values, wrap, fit.nodes, root, twists[-1], hand):keep_row &= ~np.isin(nodes, twists)
            if solve:keep_row &= ~rotation
            # Rescale the position keys and stored tangents in place, rounding to float32 before sampling.
            pos = keep_row & (table['attribute'] == 0); data = bytearray(payload)
            n = table['count'][pos]; size = (ends[pos]-values[pos])//4
            curve = np.repeat(np.arange(len(n)), size); k = np.arange(len(curve))-(np.cumsum(size)-size)[curve]
            at = values[pos][curve]//2+2*k
            floats = keys_v2.floats(data)
            v = floats[at].astype(float); i, c = nodes[pos][curve], table['component'][pos][curve]
            floats[at] = np.where(k < n[curve], new[i, c]+fit.scale*(v-old[i, c]), fit.scale*v)
            if solve:
                # Both sets of positions read the same timestamps, with the second taking values from the edited payload.
                selected = index[nodes] >= 0; moved_pos = selected & pos
                rows = np.concatenate([table[selected], table[moved_pos]])
                starts = np.concatenate([values[selected], values[moved_pos]+len(payload)])
                times = moments(header)
                poses.append(poses_at(header, rows, payload+data, starts, times, wrap, rest, index, selected.sum()))
                total += len(times)
            # Copy contiguous runs of kept curves together.
            rows = table[keep_row]; lengths = ends[keep_row]-rows['offset']
            edges = np.flatnonzero(np.diff(keep_row, prepend=False, append=False))
            offsets = np.append(table['offset'], len(data))
            packed = b''.join(data[a:b] for a, b in offsets[edges].reshape(-1, 2).tolist())
            rows['offset'] = np.cumsum(lengths)-lengths
            if not solve:
                yield entry, *written(header, rows, packed, None, None)
                continue
            pending.append((entry, header, rows, packed, times))
            if total >= 3072:
                current = pending, pool.submit(grounded, poses, chain, fit, base_soles, soles, legs)
                yield from finish(previous)
                poses, pending, total, previous = [], [], 0, current
        yield from finish(previous)
        if poses:yield from finish((pending, pool.submit(grounded, poses, chain, fit, base_soles, soles, legs)))


def moved(raw, fit, keep, base_soles, soles, wrap=(0, 0)):
    """The EFKEY002 keys of the kept nodes in fit's proportions, and the number of curves."""
    return next(moved_batch([(None, raw, wrap)], fit, keep, base_soles, soles))[1:]
