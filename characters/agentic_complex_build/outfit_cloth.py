"""The bones a mod's compute shader makes, such as the panels of a skirt, as chains that swing in the character's own cloth document."""
from dataclasses import dataclass
from types import SimpleNamespace

import numpy as np

from .model_import import cloth
from .model_import.skeleton import matrix, world

FILE = cloth.FILE
LEGS = {'leftUpperLeg': 'leftLowerLeg', 'rightUpperLeg': 'rightLowerLeg'}
# A panel hangs: its tip lies this much lower than its hinge, of the length between them.
HANGS = .5
TEAM = dict(restore=(.1, .1), radius=(.005, .005), damping=.1, way=(0., -1., 0.), gravity=5., limit=None)


@dataclass
class Panel:
    """body: the body bone it hangs from. hinge, tip: places in the mesh's own axes. beside: the made bones it shares vertices with."""
    body: int
    hinge: np.ndarray
    tip: np.ndarray
    beside: set


def panels(meshes, made):
    """Made bone -> its Panel, from the (positions, bone ids, weights) of the mod's meshes; {} unless each of them is one."""
    out = {}; points, ids, weights = (np.concatenate(c) for c in zip(*meshes)); mine = np.isin(ids, list(made)); total = (weights*mine).sum(1)
    for g in sorted(made):
        share = np.where(ids == g, weights, 0).sum(1); at = np.flatnonzero(share)
        if not len(at):continue
        body = np.bincount(ids[at][~mine[at]], weights[at][~mine[at]]); seam = share[at]*(1-total[at])
        if not body.sum() or not seam.sum() > 1e-6:return {}
        hinge = seam@points[at]/seam.sum(); down = share[at]@points[at]/share[at].sum()-hinge; far = (points[at]-hinge)@down; end = far >= np.percentile(far, 90)
        others = np.unique(ids[at][mine[at] & (weights[at] > 0)])
        out[g] = Panel(int(body.argmax()), hinge, share[at][end]@points[at][end]/share[at][end].sum(), {int(o) for o in others}-{g})
    return out


def teams(found):
    """The panels that share vertices, together."""
    left, out = sorted(found), []
    while left:
        group = [left.pop(0)]
        for g in group:
            near = [o for o in left if o in found[g].beside or g in found[o].beside]; group += near; left = [o for o in left if o not in near]
        out.append(sorted(group))
    return out


def hang(found, name, rig, slots, binds, document):
    """Add the chain of each of `found` to the rig and the cloth document, all named after `name`; returns made bone -> the palette
    record of its chain's hinge, or {} when one does not hang. slots: humanoid slot ->
    node index. binds: node index -> its bind matrix, from the mesh's axes; the bodies of `found` are node indices."""
    nodes = rig['nodes']; bind = [*world(nodes)]
    # The rig rests as its meshes are bound.
    placed = {g: (p.body, *((bind[p.body]@binds[p.body]@np.append(x, 1))[:3] for x in (p.hinge, p.tip))) for g, p in found.items()}
    if not placed or any(tip[1] > hinge[1]-HANGS*np.linalg.norm(tip-hinge) for _, hinge, tip in placed.values()):return {}
    def node(parent, label, place):
        i = len(nodes); nodes.append(dict(index=i, parent=parent, path=nodes[parent]['path']+f'/{name}_{label}', source_id=f'outfit:{name}/{label}', gltf_node_index=i,
                                          position=(np.linalg.inv(bind[parent])@np.append(place, 1))[:3].tolist(), rotation=[0., 0., 0., 1.], scale=[1., 1., 1.]))
        bind.append(bind[parent]@matrix(np.eye(3), nodes[i]['position'])); return i
    trees, out = {}, {}
    for g, (body, hinge, tip) in placed.items():
        t = trees[g] = cloth.Tree(node(body, g, hinge), None, 'hips'); t.bones.append(node(t.top, f'{g}_tip', tip)); path = nodes[t.top]['path']
        out[g] = dict(bindpose_row_major=(np.linalg.inv(bind[t.top])@bind[body]@binds[body]).ravel().tolist(), path=path[path.index('Root/'):], source_transform_id=nodes[t.top]['source_id'])
    at = {s: bind[slots[s]][:3, 3] for s in LEGS}; at['hips'] = sum(at.values())/2
    fit = SimpleNamespace(rest=nodes, slots=slots, own=range(len(nodes)), bind=bind, at=at); lifts = []
    for k, team in enumerate(teams(found)):
        group = [trees[g] for g in sorted(team, key=lambda g: -bind[trees[g].top][0, 3])]; lifts += cloth.lifted(fit, group); shapes = []
        for thigh, shin in LEGS.items():
            # As the mod was made the panels just touch the thigh, so they go wherever it does.
            leg = cloth.Shape(slots[thigh], bind[slots[thigh]][:3, 3], bind[slots[shin]][:3, 3], (0, 0)); near = -leg.depth(np.array([placed[g][2] for g in team])).max()-TEAM['radius'][0]
            leg.radii = near, near; shapes.append(len(document['colliders'])); document['colliders'].append(dict(leg.document(fit), name=f'outfit:{name}/{thigh}_{k}'))
        document['teams'].append(dict(cloth.record(f'{name}_Skirt_{k}', group, 'Skirt', 'SequentialNonLoopMesh' if len(group) > 1 else None, TEAM, shapes, fit), rootRotation=1.))
    ribbons, rebinds, _ = cloth.drivers(SimpleNamespace(constraints=[], humanoid={}), fit, {}, lifts)
    document.setdefault('ribbonDrivers', []).extend(ribbons); document.setdefault('attachmentRebinds', []).extend(rebinds)
    return out
