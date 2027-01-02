"""A character package of a simple body and what the test hangs on it. Metres, z up, arms along x, her left at x > 0."""
import json
from pathlib import Path
import numpy as np

CHARACTER = json.loads((Path(__file__).resolve().parents[2]/'agentic_complex_build/garments/rules.json').read_text(encoding='utf-8'))['characters'][0]

CENTRE = {'hips': ('', (0, 0, -.5)), 'spine': ('hips', (0, 0, -.3)), 'neck': ('spine', (0, 0, .08))}
SIDE = {'Shoulder': ('spine', (.02, 0, 0)), 'UpperArm': ('Shoulder', (.1, 0, 0)), 'LowerArm': ('UpperArm', (.35, 0, 0)), 'Hand': ('LowerArm', (.6, 0, 0)),
        'MiddleProximal': ('Hand', (.68, 0, 0)), 'MiddleIntermediate': ('MiddleProximal', (.71, 0, 0)), 'MiddleDistal': ('MiddleIntermediate', (.73, 0, 0)),
        'UpperLeg': ('hips', (.1, 0, -.55)), 'LowerLeg': ('UpperLeg', (.1, 0, -.95)), 'Foot': ('LowerLeg', (.1, 0, -1.35)), 'Toes': ('Foot', (.1, -.1, -1.4))}
BONES = {**{slot: (parent, np.array(at)) for slot, (parent, at) in CENTRE.items()},
         **{side+slot: (parent if parent in CENTRE else side+parent, at*np.array([sign, 1, 1])) for side, sign in (('left', 1), ('right', -1)) for slot, (parent, at) in SIDE.items()}}


def tube(start, end, radius, step=.02, around=16, cap=False):
    """(points, faces) of a tube along x; radius is a number or a function of x."""
    at = np.linspace(start, end, max(2, round((end-start)/step)+1)); turn = np.arange(around)*2*np.pi/around
    points = np.array([[x, r*np.cos(a), r*np.sin(a)] for x in at for r in [radius(x) if callable(radius) else radius] for a in turn]); rows = len(at)
    faces = [f for i in range(rows-1) for j in range(around) for a, b in [(i*around+j, i*around+(j+1) % around)] for f in ((a, b, a+around), (b, b+around, a+around))]
    if cap:faces += [((rows-1)*around+j, (rows-1)*around+(j+1) % around, len(points)) for j in range(around)]; points = np.concatenate([points, [[end, 0, 0]]])
    return points, np.array(faces)


def flat(xs, ys, z, step=.01):
    """A sheet over two stretches, its height a function of the place."""
    x, y = (np.linspace(*side, round((side[1]-side[0])/step)+1) for side in (xs, ys)); a, b = (k.ravel() for k in np.meshgrid(x, y, indexing='ij')); n = len(y)
    corner = np.array([i*n+j for i in range(len(x)-1) for j in range(n-1)]); faces = np.concatenate([np.stack([corner, corner+n, corner+1], 1), np.stack([corner+1, corner+n, corner+n+1], 1)])
    return np.stack([a, b, np.broadcast_to(z(a, b), a.shape)], 1), faces


def upright(mesh, x=0):
    """A tube along x turned to stand at x, its start at the height of 0 and the rest below."""
    points, faces = mesh; return np.stack([points[:, 2]+x, points[:, 1], -points[:, 0]], 1), faces


def box(centre, size):
    points = np.array([[x, y, z] for x in (-.5, .5) for y in (-.5, .5) for z in (-.5, .5)])*size+centre
    return points, np.array([(0, 1, 3), (0, 3, 2), (4, 6, 7), (4, 7, 5), (0, 4, 5), (0, 5, 1), (2, 3, 7), (2, 7, 6), (0, 2, 6), (0, 6, 4), (1, 5, 7), (1, 7, 3)])


def joined(*meshes):
    base = np.cumsum([0]+[len(p) for p, _ in meshes]); return np.concatenate([p for p, _ in meshes]), np.concatenate([f+b for (_, f), b in zip(meshes, base)])


def both(mesh):
    """A mesh of her left side and its mirror on the right."""
    return joined(mesh, (mesh[0]*[-1, 1, 1], mesh[1][:, ::-1]))


def body(gap=lambda middle:False, trunk=True):
    """Skin: arms that narrow to one finger, legs and a trunk, without the faces whose middle gap names."""
    arm = tube(.02, .74, lambda x:.04 if x < .6 else max(.01, .04-(x-.6)*.4), .01, cap=True); leg = upright(tube(.52, 1.42, .06, cap=True), .1)
    points, faces = joined(both(arm), both(leg), *([upright(tube(-.1, .6, .1, cap=True))] if trunk else []))
    return points, faces[[not gap(points[f].mean(0)) for f in faces]]


def bone_at(points):
    """The number of the bone each point is nearest to, along the line to the bone that follows."""
    away = []
    for slot, (_, at) in BONES.items():
        to = next((end for parent, end in BONES.values() if parent == slot), at+[1e-6, 0, 0]) if slot not in ('hips', 'spine') else BONES['spine' if slot == 'hips' else 'neck'][1]
        t = np.clip((points-at)@(to-at)/((to-at)@(to-at)), 0, 1); away.append(np.linalg.norm(points-at-t[:, None]*(to-at), axis=1))
    return np.argmin(away, 0)


# The axes of a model with a look of its own: y up.
PLAIN = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]])


def write(root, meshes, twist=None, plain=False):
    """meshes: {mesh: (material, levels)}, a level is (points, faces). In place of the bone twist the first mesh has one that hangs on it.
    plain: a model with a look of its own, whose palettes name only the bones each mesh needs, by the rig's ids."""
    save = lambda file, values, kind:((root/file).parent.mkdir(parents=True, exist_ok=True), np.asarray(values, kind).tofile(root/file), file)[2]
    paths, bones = {}, []
    for slot, (parent, at) in BONES.items():
        paths[slot] = (paths[parent] if parent else 'Root')+'/'+slot; bind = np.eye(4); bind[:3, 3] = -at; bones.append({'path': paths[slot], 'bindpose_row_major': bind.ravel().tolist()})
    draws, lower, used = [], [], {}
    for mesh, (material, levels) in meshes.items():
        for level, (points, faces) in enumerate(levels, 1):
            stem = f'source/{mesh}_{level}'; joints, weights = np.zeros((2, len(points), 4)); joints[:, 0] = bone_at(points); weights[:, 0] = 1
            if plain:used[mesh], joints[:, 0] = np.unique(joints[:, 0].astype(int), return_inverse=True); points = points@PLAIN.T
            entry = {'mesh': mesh, 'attributes': [{'source_channel': c, 'file': save(f'{stem}_{c}.f32', v, k)} for c, v, k in ((0, points, '<f4'), (12, weights, '<f4'), (13, joints, '<u4'))]}
            indices = save(f'{stem}_i.u16', faces, '<u2')
            if level == 1:draws.append({**entry, 'material': material, 'indices': {'file': indices}, 'index_component_bytes': 2})
            else:lower.append({**entry, 'level': level, 'indices': [{'file': indices}]})
    turned = [{**bone, 'path': bone['path']+'/Twist'} if twist and bone['path'] == paths[twist] else bone for bone in bones]
    documents = {'character.json': {'id': CHARACTER}, 'source/manifest.json': {'draws': draws, 'lower_meshes': lower},
                 'animation/palette-contract.json': {'meshes': [{'mesh': mesh, 'bones': bones if k else turned} for k, mesh in enumerate(meshes)]},
                 'animation/humanoid.json': {'bones': {slot: 'model/'+path for slot, path in paths.items()}}}
    if plain:
        def bone(k):bind = np.array(bones[k]['bindpose_row_major']).reshape(4, 4); bind[:3, 3] = PLAIN@bind[:3, 3]; return {'source_transform_id': str(k), 'bindpose_row_major': bind.ravel().tolist()}
        documents.update({'plain/programs.json': {}, 'actor/rig.json': {'nodes': [{'source_id': str(k), 'path': 'rig/'+b['path']} for k, b in enumerate(bones)]},
                          'animation/palette-contract.json': {'meshes': [{'mesh': mesh, 'bones': [bone(k) for k in used[mesh]]} for mesh in meshes]}})
    for file, document in documents.items():(root/file).parent.mkdir(parents=True, exist_ok=True); (root/file).write_text(json.dumps(document), encoding='utf-8')
