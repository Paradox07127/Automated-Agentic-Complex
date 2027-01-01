"""What a package's clips do with her body, measured when the package or one of its clips is made: which stay in the half-body view
(fits_bust of motion-metadata.json) and how far each walk's stops carry her (directional-locomotion.json)."""
import json

import numpy as np

from .mmd.rig_math import humanoid_ids
from .mmd.rotation import as_matrix
from .secondary_fit import sample_clip

METADATA, WALKS = 'interaction/motion-metadata.json', 'interaction/directional-locomotion.json'


class Body:
    """The rig and the clips of the package at root, a Traversable."""
    def __init__(self, root):
        self.root = root; manifest = self.read('actor/manifest.json'); self.files = {c['name']: c['file'] for c in manifest['clips']}
        self.nodes = self.read(manifest['rig']['file'])['nodes']; self.rest = np.array([n['position']+n['rotation']+n['scale'] for n in self.nodes], float)
        bones = humanoid_ids(self.read('animation/humanoid.json'), [n['path'] for n in self.nodes])
        self.hips, self.head, *self.feet = ((bones[b], (0, 0, 0)) for b in ('hips', 'head', 'leftFoot', 'rightFoot'))

    def read(self, name):return json.loads((self.root/name).read_bytes())

    def points(self, clip, times, points, top=-1):
        """(times, points, 3): the points [(node, node-local point)] in the space of the node top, -1 the world; clip None: at rest."""
        chains = [[] for _ in points]
        for chain, (i, _) in zip(chains, points):
            while i != top:chain.append(i); i = self.nodes[i]['parent']
        used = sorted({i for chain in chains for i in chain}); pose = self.rest[None, used]
        if clip is not None:
            doc = self.read(self.files[clip]); times = np.minimum(times, doc['length'])
            if window := doc.get('source_time_range'):times = np.minimum(window[0]+times, window[1]); doc = self.read(self.files[doc['source_clip_name']])
            pose = sample_clip(self.root, doc, self.rest, times, used)
        local = {i: (pose[:, k, :3], as_matrix(pose[:, k, 3:7])*pose[:, k, None, 7:]) for k, i in enumerate(used)}; out = []
        for chain, (_, p) in zip(chains, points):
            at = np.tile(np.array(p, float), (len(pose), 1))
            for i in chain:move, turn = local[i]; at = move+np.einsum('fij,fj->fi', turn, at)
            out.append(at)
        return np.stack(out, 1)


def lasts(mask, count):return np.convolve(mask, np.ones(count)).max() >= count


def fits_bust(body, clip, row, added=False):
    """Whether the clip of the motion-metadata row keeps her standing at her place on the desktop: the half-body camera follows her head.
    added: a clip the user adds, sampled as densely however long it is, and whose head may not stay low either."""
    stances, root = {row['stance_start'], row['stance_end']}, row.get('root_motion')
    if stances & {'air', 'sit', 'lie', 'floor'}:return False
    # A turn on the spot stays.
    if 'move' in stances and not (root and max(map(abs, root['yaw'])) > 1 and max(map(abs, root['x']+root['z'])) <= .01):return False
    (standing, height), = body.points(None, None, [body.hips, body.head])[..., 1]
    seconds = body.read(body.files[clip])['length']; steps = int(np.clip(np.ceil(seconds*8), 4, None if added else 64))
    hip, head, *feet = body.points(clip, seconds*np.arange(steps+1)/steps, [body.hips, body.head, *body.feet]).transpose(1, 0, 2); middle = sum(feet)/2
    def far(at):return np.hypot(at[:, 0], at[:, 2])/height
    # A bow or a reach with one leg does not move the whole body.
    away = (far(hip-hip[0]) > .4) & (far(middle-middle[0]) > .3) | (far(hip) > .55) & (far(middle) > .45)
    # A small bounce can lift both feet for one sample; a single low sample passes too.
    foot = np.minimum(*feet)[:, 1]/height; raised = hip[:, 1] > standing+height*.07
    return not (away.any() or lasts(raised & (foot > .18), 2) or (raised & (foot > .32)).any() or lasts(hip[:, 1] < standing*.55, 3) or added and lasts(head[:, 1] < height*.6, 3))


def bust_marks(root):
    """{clip: fits_bust} of the package at root."""
    body = Body(root); clips = body.read(METADATA)['clips']
    # A walk carries her, though its clip may stand on the spot.
    roles = body.read('interaction/locomotion.json')['clips']; walks = {p['clip'] for p in body.read(WALKS)['profiles']} | {c for r, c in roles.items() if r.startswith('walk')}
    return {c: bool(c not in walks and fits_bust(body, c, clips[c])) for c in body.files}


def stops(body, document, anew=False):
    """The directional-locomotion.json document with each profile's `steps`, the phases of its feet's steps, and only the stops its loop
    enters, each with its `travel` in metres at `rate_hz`; anew: also of those that have it."""
    profile = body.read('interaction/rig-profile.json'); node = {n.get('source_id'): i for i, n in enumerate(body.nodes)}; up, ground = profile['frame']['up'], profile['frame']['ground']
    skins = [profile['legs'][side][skin] for side in 'LR' for skin in ('heel_skin', 'toe_skin')]
    points = [(node[b['source_transform_id']], b['position']) for skin in skins for b in skin]; weights = np.zeros((4, len(points))); k = 0
    for sole, skin in zip(weights, skins):sole[k:k+len(skin)] = [b['weight'] for b in skin]; k += len(skin)

    def soles(clip, times):
        """(times, L and R, heel and toe tip, 3) and their heights above the ground."""
        at = np.einsum('sp,tpk->tsk', weights, body.points(clip, times, points, top=0)).reshape(-1, 2, 2, 3); return at, at@up-ground

    def travel(stop, direction, rate):
        """At each frame, the support foot's lower sole point's step back along direction, summed: the support is the foot it begins on until the
        other heel first comes within 10 mm of the ground, then that foot; a step changes by at most 8 mm from the one before at 60 Hz."""
        at, high = soles(stop['clip'], np.arange(round(stop['length']*rate)+1)/rate); most, out = .008*(60/rate)**2, [0.]
        first = stop.get('foot') or max('LR', key=lambda side: max((b for a, b in stop['contacts'].get(side, ()) if a <= 0), default=-1))
        support = 'LR'.index(first); down = np.flatnonzero(high[:, 1-support, 0] <= .01); switch = down[0] if len(down) else len(at)
        for i in range(1, len(at)):
            foot = support if i < switch else 1-support; j = int(high[i, foot, 0] > high[i, foot, 1])
            step = max(0., float((at[i-1, foot, j]-at[i, foot, j])@direction)); out.append(step if i < 2 else min(max(step, out[-1]-most), out[-1]+most))
        return np.cumsum(out).round(7).tolist()

    def lift(clip, phase, stop):
        """How high the loop has, as the stop begins, the feet the stop has planted on its first frame: the foot lock holds them there."""
        low = soles(clip, np.array([phase]))[1][0].min(1); return max([0., *(low[k] for k, side in enumerate('LR') if any(a <= 0 <= b for a, b in stop['contacts'].get(side, ())))])

    def measured(p):
        if 'gait' in p:return p  # its root motion is the game's, and its stops are where the game has them
        one = not p.get('stops'); rows = [dict(p['stop'], phase=p['stop_phase'])] if one and p.get('stop') else p.get('stops', [])
        lifts = [lift(p['clip'], s['phase'], s) for s in rows]
        rows = [s if 'travel' in s and not anew else dict(s, rate_hz=p['rate_hz'], travel=travel(s, p['direction'], p['rate_hz'])) for s in rows]
        # Another stop would hold a swinging foot in the air.
        rows = [s for s, h in zip(rows, lifts) if h <= max(.02, min(lifts)) and s['travel'][-1] > 0]
        out = dict(p, steps=p.get('steps', [s['phase'] for s in p.get('stops', [])]))
        if not one:out['stops'] = rows
        elif rows:out['stop'] = {k: v for k, v in rows[0].items() if k != 'phase'}
        else:out.pop('stop', None)
        return out
    return dict(document, profiles=[measured(p) for p in document['profiles']])
