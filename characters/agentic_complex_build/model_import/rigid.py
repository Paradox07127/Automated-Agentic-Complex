"""A model's rigid bodies and joints as the document the player solves them from."""
import dataclasses

import numpy as np

from ..mmd.rotation import from_matrix
from .cloth import seats
from .skeleton import RIG

FILE = 'interaction/mmd-physics.json'


def frame(axes, place):
    """A turn and a place in rig axes; axes: a matrix's columns, of any length."""
    axes = axes/np.linalg.norm(axes, axis=0)*np.sign(np.linalg.det(axes)); return dict(p=np.asarray(place).tolist(), q=from_matrix(axes).tolist())


def plain(row, *without):return {k: v.tolist() if isinstance(v, np.ndarray) else v for k, v in row.items() if k not in ('place', 'axes', *without)}


def write(work, model, fit):
    """Write mmd-physics.json into the package copy `work`; returns the model as cloth.write() takes it: without springs, and without the
    constraints whose sources the bodies move. Lengths are in the file's unit, places in rig axes in the bind pose."""
    unit = model.rigid.unit; carriers = fit.carriers(); bodies, appends, rest = [], [], []
    def placed(row):return frame(RIG@row['axes'], (row['place']@RIG-fit.origin)/unit)
    for row in model.rigid.bodies:
        bone = row['bone']; out = dict(plain(row, 'bone'), **placed(row), node=int(carriers[bone]) if bone >= 0 else fit.slots['hips'], writes=row['mode'] != 0 and bone in fit.own)
        # Nothing carries it, so it has no place to touch another at.
        if bone < 0 and not row['mode']:out['mask'] = 0
        bodies.append(out)
    # The bars of a seat, which stop all of her while she sits on it. A capsule lies along its y.
    for bar, clips in seats(work, fit):
        long = bar.end-bar.start; side = long/np.linalg.norm(long); up = np.array([0., 0, 1]); lies = np.column_stack((np.cross(side, up), side, up))
        bodies.append(dict(frame(lies, (bar.start+bar.end)/2/unit), node=bar.node, clips=clips, mode=0, writes=False, shape=2, size=[bar.radii[0]/unit, float(np.linalg.norm(long))/unit, 0], mass=0, friction=.5, restitution=0, linearDamping=0, angularDamping=0))
    moved = {row['bone'] for row, out in zip(model.rigid.bodies, bodies) if out['writes']}; swung = set(moved); left = sorted(model.constraints, key=lambda c: c.bone)
    while ready := [c for c in left if c.source in swung]:
        left = [c for c in left if c.source not in swung]
        for c in ready:
            if c.bone in moved or c.bone not in fit.own:continue
            source = fit.own[c.source]; swung.add(c.bone)
            appends.append(dict(node=fit.own[c.bone], source=source, above=fit.rest[source]['parent'], share=c.weight, turns=True, moves=c.moves))
    nodes = [dict(node=n, **frame(m[:3, :3], m[:3, 3]/unit)) for n, m in enumerate(fit.bind)]
    joints = [dict(plain(row), **placed(row)) for row in model.rigid.joints]
    work.write(FILE, dict(schema='mmd-physics/v1', unit=unit, nodes=nodes, bodies=bodies, joints=joints, appends=appends))
    work.pack['interaction']['data'].append(dict(file=FILE))
    return dataclasses.replace(model, springs=[], constraints=[c for c in left if c.bone not in moved])
