"""A model's rigid bodies and joints as the document the player solves them from."""
import dataclasses

import numpy as np

from ..mmd.rotation import from_matrix
from . import cloth
from .cloth import seats
from .skeleton import RIG

FILE = 'interaction/mmd-physics.json'
# The turns the bodies need beside them, of a model that has actor-cloth.json for where they rest.
TURNS = 'interaction/mmd-cloth.json'


# What the user takes a swinging bone for, by its kind: hair, what is worn, or what hangs on that. The other kinds are no hold.
GRIPS = {**dict.fromkeys(('Hair', 'Ear', 'Tail'), 'hair'), **dict.fromkeys(('Coat', 'Sleeve', 'Cloth'), 'worn'), **dict.fromkeys(('Acc', 'Ribbon', 'Belt'), 'hung')}


def grip(model, fit, bone):
    """One of GRIPS' for a bone by the first name that tells, its own or of one it hangs on; None for no hold."""
    while bone in fit.own:
        if kind := next((kind for kind, words in cloth.KINDS if words.search(model.bones[bone].name)), None):return GRIPS.get(kind)
        bone = model.bones[bone].parent


def frame(axes, place):
    """A turn and a place in rig axes; axes: a matrix's columns, of any length."""
    axes = axes/np.linalg.norm(axes, axis=0)*np.sign(np.linalg.det(axes)); return dict(p=np.asarray(place).tolist(), q=from_matrix(axes).tolist())


def plain(row, *without):return {k: v.tolist() if isinstance(v, np.ndarray) else v for k, v in row.items() if k not in ('place', 'axes', *without)}


def write(work, model, fit):
    """Write mmd-physics.json and the cloth beside it into the package copy `work`. A model on the base's own skeleton gets two: the bodies move it in a
    dance, the base's cloth, and springs for what the base has not, in all else. Lengths are in the file's unit, places in rig axes in the bind pose."""
    unit = model.rigid.unit; carriers = fit.carriers(); bodies, appends = [], []
    def placed(row):return frame(RIG@row['axes'], (row['place']@RIG-fit.origin)/unit)
    for row in model.rigid.bodies:
        bone = row['bone']; out = dict(plain(row, 'bone'), **placed(row), node=int(carriers[bone]) if bone >= 0 else fit.slots['hips'], writes=row['mode'] != 0 and bone in fit.own)
        if out['writes'] and (held := grip(model, fit, bone)):out['grip'] = held
        # Nothing carries it, so it has no place to touch another at.
        if bone < 0 and not row['mode']:out['mask'] = 0
        bodies.append(out)
    # The bars of a seat, which stop all of her while she sits on it. A capsule lies along its y.
    for bar, clips in seats(work, fit):
        long = bar.end-bar.start; side = long/np.linalg.norm(long); up = np.array([0., 0, 1]); lies = np.column_stack((np.cross(side, up), side, up))
        bodies.append(dict(frame(lies, (bar.start+bar.end)/2/unit), node=bar.node, clips=clips, mode=0, writes=False, shape=2, size=[bar.radii[0]/unit, float(np.linalg.norm(long))/unit, 0], mass=0, friction=.5, restitution=0, linearDamping=0, angularDamping=0))
    moved = {row['bone'] for row, out in zip(model.rigid.bodies, bodies) if out['writes']}; swung = moved | {b for b in fit.copies if b in fit.own}; left = sorted(model.constraints, key=lambda c: c.bone)
    while ready := [c for c in left if c.source in swung]:
        left = [c for c in left if c.source not in swung]
        for c in ready:
            if c.bone in moved or c.bone not in fit.own:continue
            source = fit.own[c.source]; swung.add(c.bone)
            appends.append(dict(node=fit.own[c.bone], source=source, above=fit.rest[source]['parent'], share=c.weight, turns=c.turns, moves=c.moves))
    nodes = [dict(node=n, **frame(m[:3, :3], m[:3, 3]/unit)) for n, m in enumerate(fit.bind)]
    joints = [dict(plain(row), **placed(row)) for row in model.rigid.joints]
    copies = [dict(node=fit.own[b], source=n, **(dict(beside=fit.blends[b][0], share=fit.blends[b][1]) if b in fit.blends else {})) for b, n in sorted(fit.copies.items()) if b in fit.own]
    work.write(FILE, dict(schema='mmd-physics/v1', unit=unit, nodes=nodes, bodies=bodies, joints=joints, appends=appends, **(dict(copies=copies, own=len(fit.nodes)) if copies else {})))
    work.pack['interaction']['data'].append(dict(file=FILE)); turned = dataclasses.replace(model, springs=[], constraints=[c for c in left if c.bone not in moved])
    cloth.write(work, turned, fit, TURNS if copies else cloth.FILE)
    # The report has the turns' losses once.
    if copies:cloth.write(work, dataclasses.replace(turned, springs=model.springs, left_out=[]), fit)
