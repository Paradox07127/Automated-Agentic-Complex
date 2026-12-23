"""The base character's clips in the model's proportions: the same turns, each move by the ratio of the legs, and the feet as high
above the ground and as far along it as the base's are: a longer foot that turns as the base's does would push its toes into the ground,
and a leg whose thigh and calf share its length otherwise would drag the foot it stands on."""
import numpy as np

from .. import keys_v2
from ..motion_import.gltf import _quat_matrix
from . import skeleton
from .skeleton import SIDES, quaternions

LEG = 'UpperLeg', 'LowerLeg', 'Foot'
# A foot this high (m, the base's) no longer keeps its height above the ground; between the two it keeps a share.
NEAR, FAR = .1, .3


def curves(raw):
    """(header fields, curve table, payload) of EFKEY002 keys."""
    header = keys_v2.HEADER.unpack_from(raw); start, count = keys_v2.HEADER.size, header[5]
    if header[0] != keys_v2.MAGIC2:raise ValueError('clip_not_efkey002')
    body = raw[start+keys_v2.ENTRY.size*count:]
    return header, np.frombuffer(raw, keys_v2.ENTRY_DTYPE, count, start), body if header[1] == keys_v2.RAW else keys_v2._lzfse_decode(body, header[6])


def frames(header):
    """The frames that span the clip; the header counts them only for the curves that have one key a frame, and others may run on to its length."""
    return max(header[2], int(np.ceil(header[4]*header[3]-1e-3))+1)


def moments(header):
    """The times of frames(): float32, as the player compares them with its keys, and one that runs on past the frames the header counts
    at the clip's length, where the player stops."""
    n = frames(header); out = (np.arange(n)/header[3]).astype('<f4')
    if n > header[2]:out[-1] = min(out[-1], header[4])
    return out.astype(float)


def wrapped(times, first, last, wrap):
    """The player's wrap_time: `times` before the keys first..last by the pre wrap of the pair `wrap`, after them by the post; 2 loops,
    4 goes back and forth, and every other mode leaves them, which holds the end keys."""
    span, out = last-first, times
    if span <= 0:return times
    for side, mode in ((times < first, wrap[0]), (times > last, wrap[1])):
        if mode == 2:out = np.where(side, first+np.mod(times-first, span), out)
        elif mode == 4:bounce = np.mod(times-first, 2*span); out = np.where(side, first+np.where(bounce <= span, bounce, 2*span-bounce), out)
    return out


def held(wrap):
    """The pair `wrap` with the modes that hold the end keys as 0: two wraps alike sample alike."""
    return tuple(m if m in (2, 4) else 0 for m in wrap)


def sampled(raw, times, nodes, wanted, wrap=(0, 0)):
    """node -> its local (n, 4, 4) matrices at `times`, for the nodes `wanted` of the rig `nodes`, every curve past its keys by the
    clip's curve_wrap `wrap`; and the nodes whose rotation the clip has a curve of."""
    table = curves(raw)[1]; keys = np.frombuffer(keys_v2.decode(raw), keys_v2.KEY, offset=8); at = np.cumsum(table['count'])-table['count']; turned = set()
    pose = {i: [np.tile(np.array(nodes[i][a], float), (len(times), 1)) for a in keys_v2.ATTRIBUTES] for i in wanted}
    for row, first in zip(table, at):
        if (i := int(row['node'])) not in pose:continue
        k = keys[first:first+row['count']]; t, v = k['t'].astype(float), k['v'].astype(float)
        if len(k) > 1:
            when = wrapped(times, t[0], t[-1], wrap)
            j = np.clip(np.searchsorted(t, when, 'right')-1, 0, len(t)-2); step = t[j+1]-t[j]; x = np.clip((when-t[j])/step, 0, 1); rise = v[j+1]-v[j]
            out, inn = k['o'][j].astype(float), k['i'][j+1].astype(float); up, down = (out == np.inf)|(inn == np.inf), (out == -np.inf)|(inn == -np.inf)
            # Hermite, its ends' slopes less the straight line's; a clip's curves are straight between most keys.
            smooth = v[j]+rise*x+x*(1-x)*((1-x)*(np.where(up|down, 0, out)*step-rise)-x*(np.where(up|down, 0, inn)*step-rise))
            # An infinite slope steps, as the player's ActorCurveMath: +inf holds the segment's first key, -inf its last.
            v = np.where(up|down, np.where(when >= t[-1], v[-1], np.where(when < t[0], v[0], np.where(up, v[j], v[j+1]))), smooth)
        pose[i][row['attribute']][:, row['component']] = v
        if row['attribute'] == 1:turned.add(i)
    out = {}
    for i, (position, rotation, scale) in pose.items():
        m = np.tile(np.eye(4), (len(times), 1, 1)); m[:, :3, :3] = _quat_matrix(rotation/np.linalg.norm(rotation, axis=1, keepdims=True))*scale[:, None]; m[:, :3, 3] = position; out[i] = m
    return out, turned


def posed(local, nodes):
    """node -> its (n, 4, 4) matrices in rig space, from local ones that hold every ancestor but node 0's, which rig space leaves out."""
    out = {}
    for i in sorted(local):out[i] = out[nodes[i]['parent']]@local[i] if nodes[i]['parent'] in out else local[i]
    return out


def dot(a, b):return (a*b).sum(-1, keepdims=True)


def unit(m):return m[:, :3, :3]/np.linalg.norm(m[:, :3, :3], axis=1, keepdims=True)


def square(along, normal):
    """The unit part of `normal` square to the unit `along`; where it has none, another direction square to it."""
    out = normal-along*dot(along, normal); other = np.cross(along, np.eye(3)[abs(along).argmin(1)]); out = np.where(np.linalg.norm(out, axis=1, keepdims=True) > 1e-6, out, other)
    return out/np.linalg.norm(out, axis=1, keepdims=True)


def frame(along, normal):
    """(n, 3, 3) rotations whose first axis is `along` and whose second is `normal` square to it."""
    along = along/np.linalg.norm(along, axis=1, keepdims=True); normal = square(along, normal)
    return np.stack([along, normal, np.cross(along, normal)], 2)


def reached(hip, knee, ankle, target, hinge):
    """The (n, 3, 3) turns of thigh and calf in rig space that bring the ankle to `target`, or as near as the leg reaches, the knee
    in its plane; none where it is there. hinge: the knee's axis, for a leg too straight to show one."""
    thigh, calf = knee-hip, ankle-knee; a, b = np.linalg.norm(thigh, axis=1, keepdims=True), np.linalg.norm(calf, axis=1, keepdims=True)
    bend = np.cross(thigh, calf)/(a*b); normal = bend+hinge*np.maximum(0, .05-np.linalg.norm(bend, axis=1, keepdims=True))
    way = target-hip; far = np.linalg.norm(way, axis=1, keepdims=True); way = np.where(far > 1e-6, way, thigh); way /= np.linalg.norm(way, axis=1, keepdims=True)
    # A leg the clip stretches further than this stays as far stretched.
    far = np.clip(far, np.maximum(abs(a-b)*1.001, 1e-3*(a+b)), np.maximum(.999*(a+b), np.linalg.norm(ankle-hip, axis=1, keepdims=True)))
    normal = square(way, normal)
    along = (a*a+far*far-b*b)/(2*far); aside = np.sqrt(np.maximum(a*a-along*along, 0)); new = way*along+np.cross(way, normal)*aside
    still = (np.linalg.norm(target-ankle, axis=1) < 1e-6)[:, None, None]
    return tuple(np.where(still, np.eye(3), frame(to, normal)@frame(bone, normal).transpose(0, 2, 1)) for to, bone in ((new, thigh), (way*far-new, calf)))


def grounded(raw, moved, fit, base_soles, soles, wrap):
    """node -> (n, 4) local rotations of the leg bones that move the soles of the clip `moved` as those of `raw`, the base's own, move times
    the scale, and keep them as high; {} for a clip that does not pose both legs. Soles: four (node, node-local point), left heel and toe tip, then right."""
    header = curves(raw)[0]; times = moments(header); chain = set()
    for i, _ in base_soles+soles:
        while i > 0:chain.add(i); i = fit.nodes[i]['parent']
    before, turned = sampled(raw, times, fit.nodes, chain, wrap); local, _ = sampled(moved, times, fit.rest, chain, wrap); legs = [[fit.slots[s+b] for b in LEG] for s in SIDES]
    if not all(i in turned for leg in legs for i in leg):return {}
    old, new, out = posed(before, fit.nodes), posed(local, fit.rest), {}
    rest = [skeleton.world(n) for n in (fit.nodes, fit.rest)]
    def low(pose, points):return np.min([(pose[i]@[*p, 1])[:, 1] for i, p in points], 0)
    def soled(pose, points):return np.array([(pose[i]@[*p, 1])[..., :3] for i, p in points])
    for side, leg in enumerate(legs):
        wanted = low(old, base_soles[2*side:2*side+2]); lift = fit.scale*wanted-low(new, soles[2*side:2*side+2])
        # How far heel and toes lag behind the base's, each from its place at rest, for hers may stand wider; the lower one is on the ground.
        a, b = (soled(p, base_soles[2*side:2*side+2]) for p in (old, rest[0])); c, d = (soled(p, soles[2*side:2*side+2]) for p in (new, rest[1]))
        lag = fit.scale*(a-b[:, None])-(c-d[:, None]); toes = np.clip((a[0, :, 1]-a[1, :, 1])/.04+.5, 0, 1)[:, None]; along = lag[0]*(1-toes)+lag[1]*toes
        share = np.clip((FAR-wanted)/(FAR-NEAR), 0, 1); share = share*share*(3-2*share)
        hip, knee, ankle = (new[i][:, :3, 3] for i in leg)
        # The hips' own left-right axis, as the clip turns it.
        hinge = new[fit.slots['hips']][:, :3, :3]@fit.old[fit.slots['hips']][:3, :3].T@[1., 0, 0]
        thigh, calf = reached(hip, knee, ankle, ankle+share[:, None]*np.stack([along[:, 0], lift, along[:, 2]], 1), hinge); turns = [m[:, :3, :3]/np.linalg.norm(m[:, :3, :3], axis=1, keepdims=True) for m in (new[i] for i in leg)]
        above = new[fit.nodes[leg[0]]['parent']][:, :3, :3]; done = {fit.nodes[leg[0]]['parent']: above/np.linalg.norm(above, axis=1, keepdims=True), leg[0]: thigh@turns[0], leg[1]: calf@turns[1], leg[2]: turns[2]}
        def turned(i):
            """Node i's rotation in rig space with the new thigh and calf: a bone between leg bones keeps its own turn under them."""
            if i not in done:done[i] = turned(fit.nodes[i]['parent'])@unit(local[i])
            return done[i]
        for i in leg:
            q = quaternions(turned(fit.nodes[i]['parent']).transpose(0, 2, 1)@done[i]); near = quaternions(unit(local[i]))
            q *= np.where(dot(q, near) < 0, -1, 1)
            # One sign from frame to frame: the player blends the components.
            out[i] = q*np.cumprod(np.concatenate([[1.], np.where((q[1:]*q[:-1]).sum(1) < 0, -1., 1.)]))[:, None]
    return out


def written(header, rows, pieces):
    payload = b''.join(pieces); rows = rows.copy(); rows['offset'] = np.cumsum([0]+[len(p) for p in pieces])[:-1]
    magic, _, frames, rate, length, _, _, *weights = header; codec = keys_v2.LZFSE if keys_v2.lzfse_available() and payload else keys_v2.RAW
    stored = keys_v2._lzfse(keys_v2._LIB.compression_encode_buffer, payload, len(payload)+len(payload)//4+65536) if codec == keys_v2.LZFSE else payload
    keys_v2._need(stored or not payload, 'LZFSE compression failed')
    return keys_v2.HEADER.pack(magic, codec, frames, rate, length, len(rows), len(payload), *weights)+rows.tobytes()+stored


def moved(raw, fit, keep, base_soles, soles, wrap=(0, 0)):
    """(the EFKEY002 keys `raw` with the curves of the nodes `keep` alone, in fit's proportions and with the feet on the ground, its curves
    past their keys by the clip's curve_wrap `wrap`; the number of its curves). Rotation curves of the other bones keep their bytes."""
    header, table, data = curves(raw); rows, pieces = table[keep[table['node']]].copy(), []; ends = np.append(table['offset'][1:], len(data))[keep[table['node']]]
    for row, end in zip(rows, ends):
        piece = data[row['offset']:end]; n = int(row['count'])
        if row['attribute'] == 0:
            i, c = int(row['node']), int(row['component']); tangents = n-1 if row['kind'] > keys_v2.EXPLICIT else 0; lead = len(piece)-4*(n+tangents)
            values = np.frombuffer(piece, '<f4', offset=lead).astype(float)
            values[:n] = fit.rest[i]['position'][c]+fit.scale*(values[:n]-fit.nodes[i]['position'][c]); values[n:] *= fit.scale
            piece = piece[:lead]+values.astype('<f4').tobytes()
        pieces.append(piece)
    result = written(header, rows, pieces); legs = grounded(raw, result, fit, base_soles, soles, wrap)
    if not legs:return result, len(rows)
    # All four components of a leg bone, for a clip leaves out one that keeps its rest value.
    other = [k for k, row in enumerate(rows) if row['attribute'] != 1 or int(row['node']) not in legs]; n = frames(header)
    keys_v2._need(all(np.isfinite(q).all() for q in legs.values()), 'unsupported_model:clip_not_finite')
    # Past the frames the header counts, which its other curves of a key a frame keep, the keys go by their times.
    times = moments(header); kind = keys_v2.CONST if n == 1 else keys_v2.UNIFORM if header[2] in (0, n) and times[-1] == np.float32((n-1)/header[3]) else keys_v2.EXPLICIT; at = times.astype('<f4').tobytes() if kind == keys_v2.EXPLICIT else b''
    added = np.array([(i, 1, c, kind, b'', len(q), 0) for i, q in legs.items() for c in range(4)], keys_v2.ENTRY_DTYPE)
    rows, pieces = np.concatenate([rows[other], added]), [pieces[k] for k in other]+[at+q[:, c].astype('<f4').tobytes() for q in legs.values() for c in range(4)]
    if kind == keys_v2.UNIFORM:header = (*header[:2], n, *header[3:])
    return written(header, rows, pieces), len(rows)
