"""What a package's clips do with her body, measured when the package or one of its clips is made: which stay in the half-body view
(fits_bust of motion-metadata.json)."""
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


def fits_bust(body, clip, row):
    """Whether the clip of the motion-metadata row keeps her standing at her place on the desktop: the half-body camera follows her head."""
    stances, root = {row['stance_start'], row['stance_end']}, row.get('root_motion')
    if stances & {'air', 'sit', 'lie', 'floor'}:return False
    # A turn on the spot stays.
    if 'move' in stances and not (root and max(map(abs, root['yaw'])) > 1 and max(map(abs, root['x']+root['z'])) <= .01):return False
    (standing, height), = body.points(None, None, [body.hips, body.head])[..., 1]
    seconds = body.read(body.files[clip])['length']; steps = int(np.clip(np.ceil(seconds*8), 4, 64))
    hip, *feet = body.points(clip, seconds*np.arange(steps+1)/steps, [body.hips, *body.feet]).transpose(1, 0, 2); middle = sum(feet)/2
    def far(at):return np.hypot(at[:, 0], at[:, 2])/height
    # A bow or a reach with one leg does not move the whole body.
    away = (far(hip-hip[0]) > .4) & (far(middle-middle[0]) > .3) | (far(hip) > .55) & (far(middle) > .45)
    # A small bounce can lift both feet for one sample; a single low sample passes too.
    foot = np.minimum(*feet)[:, 1]/height; raised = hip[:, 1] > standing+height*.07
    return not (away.any() or lasts(raised & (foot > .18), 2) or (raised & (foot > .32)).any() or lasts(hip[:, 1] < standing*.55, 3))


def bust_marks(root):
    """{clip: fits_bust} of the package at root."""
    body = Body(root); clips = body.read(METADATA)['clips']
    # A walk carries her, though its clip may stand on the spot.
    roles = body.read('interaction/locomotion.json')['clips']; walks = {p['clip'] for p in body.read(WALKS)['profiles']} | {c for r, c in roles.items() if r.startswith('walk')}
    return {c: bool(c not in walks and fits_bust(body, c, clips[c])) for c in body.files}
