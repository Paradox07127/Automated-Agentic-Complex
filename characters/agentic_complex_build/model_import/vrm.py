"""Read a VRM 1.0 or 0.x file into a Model."""
import numpy as np

from ..motion_import import gltf
from . import images
from .model import GAZE, Bone, Collider, Constraint, Expression, Info, Look, Material, Mesh, Model, Spring, bad_model, check

COMPONENTS = {**{k: v[0] for k, v in gltf.COMPONENTS.items()}, 5125: '<u4'}
# VRM 0.x thumb bones by their VRM 1.0 slot; every other slot has one name in both.
THUMBS = {'ThumbProximal': 'ThumbMetacarpal', 'ThumbIntermediate': 'ThumbProximal'}
# The decoded bytes of all of a file's accessors together.
MAX_DECODED = 2*1024**3
# VRM 0.x expression presets by their VRM 1.0 name.
PRESETS = dict(a='aa', i='ih', u='ou', e='ee', o='oh', blink='blink', blink_l='blinkLeft', blink_r='blinkRight', joy='happy', angry='angry', sorrow='sad', fun='relaxed',
               neutral='neutral', **{n.lower(): n for n in GAZE})


class Accessors:
    """A glTF document's geometry: sparse accessors and unnormalized integers, which gltf.accessor (motion data) refuses."""

    def __init__(self, source):self.doc, self.buffers, self.left = source['json'], source['buffers'], MAX_DECODED

    def view(self, index, offset, dtype, width, count):
        view = self.doc['bufferViews'][index]; item = np.dtype(dtype).itemsize
        stride = view.get('byteStride', item*width); start = view.get('byteOffset', 0)+offset
        data = self.buffers[view['buffer']]
        if count and (stride < item*width or start+stride*(count-1)+item*width > min(len(data), view.get('byteOffset', 0)+view['byteLength'])):
            raise bad_model('accessor')
        return np.ndarray((count, width), dtype, data, start, (stride, item)).copy()

    def read(self, i):
        """(count, width) of accessor i, normalized integers as fractions."""
        a = self.doc['accessors'][i]; dtype, width, count = COMPONENTS[a['componentType']], gltf.WIDTHS[a['type']], a['count']; self.left -= max(count, 0)*width*8
        if count < 0 or count*width*8 > gltf.MAX_BYTES or self.left < 0:raise bad_model('accessor')
        values = self.view(a['bufferView'], a.get('byteOffset', 0), dtype, width, count) if 'bufferView' in a else np.zeros((count, width), dtype)
        if 'sparse' in a:
            s = a['sparse']; at, new = s['indices'], s['values']
            rows = self.view(at['bufferView'], at.get('byteOffset', 0), COMPONENTS[at['componentType']], 1, s['count'])[:, 0]
            if len(rows) and not 0 <= rows.min() <= rows.max() < count:raise bad_model('accessor')
            values[rows] = self.view(new['bufferView'], new.get('byteOffset', 0), dtype, width, s['count'])
        return values/np.iinfo(values.dtype).max if a.get('normalized') else values


def materials(source):
    doc = source['json']; decoded = {}
    def pixels(reference):
        """The pixels of a glTF texture reference, None without one."""
        if not reference:return None
        image = doc['textures'][reference['index']].get('source')
        # Only an extension of glTF names its image, as for WebP.
        if image is None:raise bad_model('image_format', reference['index'])
        if image not in decoded:
            row = doc['images'][image]
            if 'bufferView' not in row:raise bad_model('external_image', row.get('name', image))
            view = doc['bufferViews'][row['bufferView']]; start = view.get('byteOffset', 0)
            decoded[image] = images.decode(source['buffers'][view['buffer']][start:start+view['byteLength']], row.get('name', image))
        return decoded[image]
    legacy = {i: p for i, p in enumerate(doc.get('extensions', {}).get('VRM', {}).get('materialProperties', []))}
    out = []
    # glTF's default material, for a primitive that names none, comes last.
    for i, m in enumerate([*doc.get('materials', []), {}]):
        pbr = m.get('pbrMetallicRoughness', {})
        out.append(Material(m.get('name', f'material{i}'), pixels(pbr.get('baseColorTexture')), np.array(pbr.get('baseColorFactor', (1, 1, 1, 1)), float),
                            'VRMC_materials_mtoon' in m.get('extensions', {}) or legacy.get(i, {}).get('shader') == 'VRM/MToon',
                            pbr.get('metallicFactor', 1), pbr.get('roughnessFactor', 1), pixels(pbr.get('metallicRoughnessTexture')), pixels(m.get('normalTexture')), pixels(m.get('emissiveTexture')),
                            np.clip(np.multiply(m.get('emissiveFactor', (0, 0, 0)), m.get('extensions', {}).get('KHR_materials_emissive_strength', {}).get('emissiveStrength', 1)), 0, 1), m.get('alphaMode', 'OPAQUE').lower(), m.get('alphaCutoff', .5),
                            m.get('extensions', {}).get('VRMC_materials_mtoon', {}).get('renderQueueOffsetNumber', legacy.get(i, {}).get('renderQueue', 0)), m.get('doubleSided', False)))
    return out


def primitive(read, doc, node, q, world, order, turn):
    """The Mesh of primitive q of the mesh at node, in its rest pose; its shape keys are named by their index."""
    a = q['attributes']; name = doc['meshes'][doc['nodes'][node]['mesh']].get('name', f'mesh{node}')
    if q.get('mode', 4) != 4 or 'POSITION' not in a:raise bad_model('primitive', name)
    p, normal = read(a['POSITION']).astype(float), read(a['NORMAL']).astype(float) if 'NORMAL' in a else None; n = len(p)
    normal = np.zeros((n, 3)) if normal is None else normal
    uv = read(a['TEXCOORD_0']).astype(float) if 'TEXCOORD_0' in a else np.zeros((n, 2))
    if 'skin' in doc['nodes'][node]:
        skin = doc['skins'][doc['nodes'][node]['skin']]; joints = np.array(skin['joints'])
        inverse = read(skin['inverseBindMatrices']).astype(float).reshape(-1, 4, 4).transpose(0, 2, 1) if 'inverseBindMatrices' in skin else np.tile(np.eye(4), (len(joints), 1, 1))
        sets = [k for k in range(8) if f'JOINTS_{k}' in a]; local, weights = (np.concatenate([read(a[f'{c}_{k}']) for k in sets], 1) for c in ('JOINTS', 'WEIGHTS'))
        # The game's meshes hold four bones a vertex.
        most = np.argsort(-weights, 1, kind='stable')[:, :4]; local, weights = np.take_along_axis(local, most, 1).astype(int), np.take_along_axis(weights, most, 1).astype(float)
        if n and not 0 <= local.min() <= local.max() < len(joints):raise bad_model('joint', name)
        # A vertex no bone holds follows its first.
        weights = np.maximum(weights, 0); weights[weights.sum(1) <= 0, 0] = 1; weights = weights/weights.sum(1, keepdims=True)
        matrices = np.einsum('vk,vkij->vij', weights, np.array([world[j]@inverse[k] for k, j in enumerate(joints)])[local]); bones = joints[local]
    else:
        # A mesh without a skin follows its own node.
        matrices, bones, weights = np.broadcast_to(world[node], (n, 4, 4)), np.full((n, 4), node), np.tile((1., 0, 0, 0), (n, 1))
    def turned(v):return np.einsum('vij,vj->vi', matrices[:, :3, :3], v)@turn.T
    p = turned(p)+matrices[:, :3, 3]@turn.T; normal = turned(normal)
    material = q.get('material', len(doc.get('materials', []))); of = doc['materials'][material] if 'material' in q else {}
    transform = of.get('pbrMetallicRoughness', {}).get('baseColorTexture', {}).get('extensions', {}).get('KHR_texture_transform')
    if transform:uv = uv*transform.get('scale', (1, 1))+transform.get('offset', (0, 0))
    triangles = (read(q['indices'])[:, 0].astype(int) if 'indices' in q else np.arange(n)).reshape(-1, 3)
    if triangles.size and not 0 <= triangles.min() <= triangles.max() < n:raise bad_model('index', name)
    # A mirroring node turns its triangles over.
    over = np.linalg.det(matrices[triangles[:, 0], :3, :3]) < 0; triangles[over] = triangles[over, ::-1]
    # Primitives may share one vertex buffer.
    used, local = np.unique(triangles, return_inverse=True); triangles = local.reshape(-1, 3); morphs = {}
    for k, target in enumerate(q.get('targets', [])):
        moves = turned(read(target['POSITION']).astype(float))[used] if 'POSITION' in target else np.zeros((len(used), 3))
        at = np.flatnonzero(np.linalg.norm(moves, axis=1) > 1e-6); morphs[str(k)] = at, moves[at]
    p, normal, uv, bones, weights = (v[used] for v in (p, normal, uv, bones, weights))
    # A vertex without a normal takes its triangles'.
    length = np.linalg.norm(normal, axis=1); lost = length < 1e-6; around = np.zeros_like(p); corner = p[triangles]
    for k in range(3):np.add.at(around, triangles[:, k], np.cross(corner[:, 1]-corner[:, 0], corner[:, 2]-corner[:, 0]))
    around[np.linalg.norm(around, axis=1) < 1e-12] = 0, 1, 0; normal[lost] = around[lost]; normal /= np.linalg.norm(normal, axis=1, keepdims=True)
    return Mesh(name, material, p, normal, uv, order[bones], weights, triangles, morphs)


class Scene:
    """A glTF document's bones and meshes; `turn` is the matrix that makes her face +Z.

    order: node -> bone index.  drawn: node -> the indices of its meshes.  world: each node's rest matrix in the file's axes."""

    def __init__(self, source, turn):
        doc = self.doc = source['json']; self.turn = turn; read = Accessors(source).read; parent = gltf.parents(doc); self.world = gltf.world(doc, {}, 1)[0]
        # Parents first.
        sequence = gltf._order(doc['nodes'], parent); self.order = np.empty(len(parent), int); self.order[sequence] = np.arange(len(parent))
        self.bones = [Bone(doc['nodes'][i].get('name', str(i)), int(self.order[parent[i]]) if parent[i] >= 0 else -1, turn@self.world[i][:3, 3]) for i in sequence]
        self.meshes, self.drawn = [], {}
        for i, node in enumerate(doc['nodes']):
            if 'mesh' not in node:continue
            new = [primitive(read, doc, i, q, self.world, self.order, turn) for q in doc['meshes'][node['mesh']]['primitives']]
            self.drawn[i] = range(len(self.meshes), len(self.meshes)+len(new)); self.meshes += new

    def bone(self, node):
        if not 0 <= node < len(self.order):raise bad_model('joint', node)
        return int(self.order[node])

    def binds(self, node, key, weight):
        """A shape key of the mesh at `node` as an Expression's binds."""
        return [(i, str(key), weight) for i in self.drawn.get(node, ()) if str(key) in self.meshes[i].morphs]

    def collider(self, node, start, end, radius):
        m = self.world[node]; a, b = (self.turn@(m@[*p, 1])[:3] for p in (start, end)); return Collider(int(self.order[node]), a, b, radius*float(np.linalg.norm(m[:3, 0])))

    def spring(self, name, nodes, values, colliders):
        """The Spring of the bones `nodes` (Model.bones indices), each below the one before it; values: (stiffness, gravity direction, its
        strength, drag, radius) a bone."""
        chain, rows = nodes[:1], values[:1]
        for b, row in zip(nodes[1:], values[1:]):
            # A file may leave out bones between two joints.
            between = [b]
            while self.bones[between[-1]].parent > chain[-1]:between.append(self.bones[between[-1]].parent)
            if self.bones[between[-1]].parent != chain[-1]:raise bad_model('spring', name)
            chain += between[::-1]; rows += [row]*len(between)
        stiffness, way, power, drag, radius = (np.array(v, float) for v in zip(*rows)); return Spring(name, chain, stiffness, way@self.turn.T*power[:, None], drag, radius, colliders)

    def image(self, source, index):
        """The bytes of image `index`, None when it is no PNG or JPEG of the file's own."""
        row = self.doc['images'][index]
        if 'bufferView' not in row or row.get('mimeType') not in ('image/png', 'image/jpeg'):return None
        view = self.doc['bufferViews'][row['bufferView']]; start = view.get('byteOffset', 0); return bytes(source['buffers'][view['buffer']][start:start+view['byteLength']])


def text(value):return value.strip() or None if isinstance(value, str) else None


def modern(source, vrm):
    """The Model of a VRM 1.0 document whose VRMC_vrm extension is vrm."""
    s = Scene(source, np.eye(3)); doc, meta = s.doc, vrm.get('meta', {}); found = vrm.get('expressions', {}); expressions = {}
    for name, e in {**found.get('custom', {}), **found.get('preset', {})}.items():
        expressions[name] = Expression([b for m in e.get('morphTargetBinds') or [] for b in s.binds(m['node'], m['index'], m.get('weight', 1))],
                                       e.get('overrideBlink', 'none') != 'none', e.get('overrideMouth', 'none') != 'none')
    look = vrm.get('lookAt'); limits = {k: tuple(float((look or {}).get('rangeMap'+n, {}).get(v, 0)) for v in ('inputMaxValue', 'outputScale'))
                                        for k, n in dict(inner='HorizontalInner', outer='HorizontalOuter', down='VerticalDown', up='VerticalUp').items()}
    physics = doc['extensions'].get('VRMC_springBone', {}); colliders, at = [], {}
    for k, c in enumerate(physics.get('colliders', [])):
        shape = c['shape'].get('sphere') or c['shape'].get('capsule')
        if shape:at[k] = len(colliders); start = shape.get('offset', (0, 0, 0)); colliders.append(s.collider(c['node'], start, shape.get('tail', start), shape.get('radius', 0)))
    groups = [[at[k] for k in g['colliders'] if k in at] for g in physics.get('colliderGroups', [])]; springs = []
    for k, spring in enumerate(physics.get('springs', [])):
        if len(joints := spring['joints']) < 2:continue
        springs.append(s.spring(spring.get('name', f'spring{k}'), [int(s.order[j['node']]) for j in joints],
                                [(j.get('stiffness', 1), j.get('gravityDir', (0, -1, 0)), j.get('gravityPower', 0), j.get('dragForce', .5), j.get('hitRadius', 0)) for j in joints],
                                sorted({c for g in spring.get('colliderGroups', []) for c in groups[g]})))
    constraints, left_out = [], []
    for i, node in enumerate(doc['nodes']):
        c = node.get('extensions', {}).get('VRMC_node_constraint', {}).get('constraint', {}); kind = c.get('roll') or c.get('rotation')
        if kind:constraints.append(Constraint(int(s.order[i]), int(s.order[kind['source']]), float(kind.get('weight', 1)), s.world[i][:3, 'XYZ'.index(kind.get('rollAxis', 'X'))]/np.linalg.norm(s.world[i][:3, 0]) if 'roll' in c else None))
        elif c:left_out.append('aim_constraint:'+node.get('name', str(i)))
    left_out += ['texture_expression:'+name for name, e in {**found.get('custom', {}), **found.get('preset', {})}.items() if e.get('textureTransformBinds') or e.get('materialColorBinds')]
    change = meta.get('modification', 'prohibited' if meta else None)
    info = Info(text(meta.get('name')), ', '.join(meta.get('authors') or []) or None, text(meta.get('version')), None, meta, None if change is None else change != 'prohibited',
                s.image(source, meta['thumbnailImage']) if 'thumbnailImage' in meta else None)
    return Model(info, s.bones, {slot: s.bone(b['node']) for slot, b in vrm['humanoid']['humanBones'].items()}, materials(source), s.meshes, expressions,
                 Look(look.get('type') != 'expression', **limits) if look else None, springs, colliders, constraints, left_out)


def legacy(source, vrm):
    """The Model of a VRM 0.x document whose VRM extension is vrm."""
    s = Scene(source, np.diag([-1., 1, -1])); doc, meta, slots = s.doc, vrm.get('meta', {}), {}
    for b in vrm['humanoid']['humanBones']:
        side, name = next(((x, b['bone'][len(x):]) for x in ('left', 'right') if b['bone'].startswith(x)), ('', b['bone'])); slots[side+THUMBS.get(name, name)] = s.bone(b['node'])
    nodes, expressions = {}, {}
    for i, n in enumerate(doc['nodes']):
        if 'mesh' in n:nodes.setdefault(n['mesh'], []).append(i)
    for g in vrm.get('blendShapeMaster', {}).get('blendShapeGroups', []):
        name = PRESETS.get(g.get('presetName', '').lower()) or g.get('name', ''); name = name.lower() if name.lower() == 'surprised' else name
        expressions[name] = Expression([b for m in g.get('binds') or [] for node in nodes.get(m['mesh'], ()) for b in s.binds(node, m['index'], m.get('weight', 100)/100)])
    first = vrm.get('firstPerson', {}); limits = {k: tuple(float(first.get('lookAt'+n, {}).get(v, 0)) for v in ('xRange', 'yRange'))
                                                  for k, n in dict(inner='HorizontalInner', outer='HorizontalOuter', down='VerticalDown', up='VerticalUp').items()}
    physics = vrm.get('secondaryAnimation', {}); colliders, groups, springs = [], [], []
    for g in physics.get('colliderGroups', []):
        groups.append(range(len(colliders), len(colliders)+len(g['colliders'])))
        for c in g['colliders']:
            # Its z runs the other way than the file's other coordinates.
            at = [c['offset'].get(k, 0)*w for k, w in zip('xyz', (1, 1, -1))]; colliders.append(s.collider(g['node'], at, at, c['radius']))
    children = [[] for _ in s.bones]
    for i, bone in enumerate(s.bones):
        if bone.parent >= 0:children[bone.parent].append(i)
    for k, g in enumerate(physics.get('boneGroups', [])):
        way = g.get('gravityDir', {}); row = g.get('stiffiness', 1), [way.get(a, d) for a, d in zip('xyz', (0, -1, 0))], g.get('gravityPower', 0), g.get('dragForce', .4), g.get('hitRadius', .02)
        mine = sorted({c for i in g.get('colliderGroups') or [] for c in groups[i]}); starts = [[int(s.order[n])] for n in g.get('bones', []) if n >= 0]
        while starts:
            chain = starts.pop()
            while children[chain[-1]]:
                first_child, *others = children[chain[-1]]; starts += [[chain[-1], c] for c in others]; chain.append(first_child)
            # The last bone swings too: VRM 0.x takes its tip to be 7 cm on.
            end = s.bones[chain[-1]]; before = s.bones[end.parent].head if end.parent >= 0 else end.head-(0, 1, 0); step = end.head-before; step = step/max(np.linalg.norm(step), 1e-9)
            s.bones.append(Bone(end.name+'_tip', chain[-1], end.head+.07*step)); chain.append(len(s.bones)-1)
            springs.append(s.spring('%s%d' % (g.get('comment') or 'spring', k), chain, [row]*len(chain), mine))
    texture = meta.get('texture', -1); picture = doc['textures'][texture].get('source') if 0 <= texture < len(doc.get('textures', [])) else None
    # Its licences are names; all but the ones that forbid derivatives let others change it.
    license = meta.get('licenseName', ''); may = None if license in ('', 'Other') else not (license.endswith('ND') or license == 'Redistribution_Prohibited')
    info = Info(text(meta.get('title')), text(meta.get('author')), text(meta.get('version')), None, meta, may, s.image(source, picture) if picture is not None else None)
    return Model(info, s.bones, slots, materials(source), s.meshes, expressions, Look(first.get('lookAtTypeName') != 'BlendShape', **limits) if first else None, springs, colliders, left_out=['texture_expression:'+g.get('name', '') for g in vrm.get('blendShapeMaster', {}).get('blendShapeGroups', []) if g.get('materialValues')])


def read(path):
    """The checked Model of a VRM file."""
    source = gltf.read(path); extensions = source['json'].get('extensions', {})
    try:
        if 'VRMC_vrm' in extensions:return check(modern(source, extensions['VRMC_vrm']))
        if 'VRM' in extensions:return check(legacy(source, extensions['VRM']))
    except (KeyError, IndexError, TypeError) as e:raise bad_model('vrm', repr(e)) from e
    raise bad_model('not_vrm')
