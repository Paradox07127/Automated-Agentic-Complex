"""A glTF document's geometry, materials and bones as a Model's."""
import weakref

import numpy as np

from ..motion_import import gltf
from . import images
from .model import Bone, Collider, Material, Mesh, Spring, bad_model

COMPONENTS = {**{k: v[0] for k, v in gltf.COMPONENTS.items()}, 5125: '<u4'}
# The decoded bytes of all of a file's accessors together.
MAX_DECODED = 2*1024**3
# The component types an index may have.
UNSIGNED = 5121, 5123, 5125
# The vertices whose matrices are blended at a time.
BATCH = 65536
# glTF's wrap mode of a texture that repeats, the only one a character's textures have.
REPEAT = 10497


def title(row, fallback):
    """The name of a row of a document, `fallback` where the file gives none that is text."""
    name = row.get('name'); return name if isinstance(name, str) else fallback


def row(rows, i):
    """Row i of a list, i a number from the file."""
    if type(i) is not int or not 0 <= i < len(rows):raise bad_model('index', i)
    return rows[i]


def sizes(*numbers):
    """ValueError unless each is a count or an offset."""
    if any(type(n) is not int or n < 0 for n in numbers):raise bad_model('accessor')


def linked(source):
    """ValueError unless every number by which one row of a document names another names one."""
    doc = source['json']
    def named(kind, *numbers):
        for i in numbers:
            if i is not None:row(doc.get(kind) or [], i)
    for n in doc.get('nodes', []):named('meshes', n.get('mesh')); named('skins', n.get('skin'))
    for s in doc.get('scenes') or []:named('nodes', *s.get('nodes', []))
    for s in doc.get('skins', []):named('nodes', *s['joints']); named('accessors', s.get('inverseBindMatrices'))
    for q in (q for m in doc.get('meshes', []) for q in m['primitives']):
        named('materials', q.get('material')); named('accessors', q.get('indices'), *q['attributes'].values(), *(i for t in q.get('targets', []) for i in t.values()))
    for m in doc.get('materials', []):named('textures', *(t['index'] for t in maps(m) if t))
    for t in doc.get('textures', []):named('images', t.get('source'))
    for i in doc.get('images', []):named('bufferViews', i.get('bufferView'))
    for a in doc.get('accessors', []):named('bufferViews', a.get('bufferView'), *(a['sparse'][k]['bufferView'] for k in ('indices', 'values') if 'sparse' in a))
    for t in doc.get('textures', []):named('samplers', t.get('sampler'))
    for v in doc.get('bufferViews', []):
        sizes(v.get('byteOffset', 0), v['byteLength'])
        if v.get('byteOffset', 0)+v['byteLength'] > len(row(source['buffers'], v['buffer'])):raise bad_model('accessor')


def staged(doc):
    """Take the meshes out of the nodes that are not in a document's default scene, and the maps out of the materials only those draw; one without scenes keeps them all."""
    gltf.parents(doc)
    if not doc.get('scenes'):return
    shown = list(row(doc['scenes'], doc.get('scene', 0)).get('nodes', []))
    for i in shown:shown += doc['nodes'][i].get('children', [])
    for i in set(range(len(doc.get('nodes', []))))-set(shown):doc['nodes'][i].pop('mesh', None); doc['nodes'][i].pop('skin', None)
    drawn = {q['material'] for n in doc['nodes'] if 'mesh' in n for q in doc['meshes'][n['mesh']]['primitives'] if 'material' in q}
    for i in set(range(len(doc.get('materials', []))))-drawn:doc['materials'][i] = {}


def stored(source, i):
    """The bytes of buffer view i."""
    view = source['json']['bufferViews'][i]; start = view.get('byteOffset', 0); return memoryview(source['buffers'][view['buffer']])[start:start+view['byteLength']]


class Accessors:
    """A glTF document's geometry: sparse accessors and unnormalized integers, which gltf.accessor (motion data) refuses."""

    def __init__(self, source):self.source, self.doc, self.left, self.counted = source, source['json'], MAX_DECODED, set()

    def view(self, index, offset, dtype, width, count):
        data = stored(self.source, index); item = np.dtype(dtype).itemsize; stride = self.doc['bufferViews'][index].get('byteStride', item*width); sizes(offset, stride)
        if not count:return np.zeros((0, width), dtype)
        if stride < item*width or offset+stride*(count-1)+item*width > len(data):raise bad_model('accessor')
        return np.ndarray((count, width), dtype, data, offset, (stride, item)).copy()

    def read(self, i, width, count=None, whole=False):
        """(count, width) of accessor i, normalized integers as fractions. ValueError when it has another shape or, with `whole`, holds no indices."""
        a = self.doc['accessors'][i]; kind, n = a['componentType'], a['count']; dtype = COMPONENTS[kind]; sizes(n)
        # Primitives may share an accessor; the budget holds it once.
        if i not in self.counted:self.counted.add(i); self.left -= n*width*8
        if gltf.WIDTHS[a['type']] != width or count not in (None, n) or whole and (kind not in UNSIGNED or a.get('normalized')) or a.get('normalized') and kind in (5125, 5126):raise bad_model('accessor')
        if n*width*8 > gltf.MAX_BYTES or self.left < 0:raise bad_model('accessor')
        values = self.view(a['bufferView'], a.get('byteOffset', 0), dtype, width, n) if 'bufferView' in a else np.zeros((n, width), dtype)
        if 'sparse' in a:
            s = a['sparse']; at, new = s['indices'], s['values']; sizes(s['count'])
            if s['count'] > n or at['componentType'] not in UNSIGNED:raise bad_model('accessor')
            rows = self.view(at['bufferView'], at.get('byteOffset', 0), COMPONENTS[at['componentType']], 1, s['count'])[:, 0]
            if len(rows) and rows.max() >= n:raise bad_model('accessor')
            values[rows] = self.view(new['bufferView'], new.get('byteOffset', 0), dtype, width, s['count'])
        return np.maximum(values/np.iinfo(values.dtype).max, -1) if a.get('normalized') else values


def maps(material):
    """A material's texture references, None where it has none, the colour's first."""
    pbr = material.get('pbrMetallicRoughness', {}); return pbr.get('baseColorTexture'), pbr.get('metallicRoughnessTexture'), material.get('normalTexture'), material.get('emissiveTexture')


def placed(t):
    """(the number of the texture coordinates a texture reference lies by, the matrix and the offset that place them)."""
    move = t.get('extensions', {}).get('KHR_texture_transform', {}); c, s = np.cos(move.get('rotation', 0)), np.sin(move.get('rotation', 0)); x, y = move.get('scale', (1, 1))
    return move.get('texCoord', t.get('texCoord', 0)), np.array([[c*x, s*y], [-s*x, c*y]]), np.array(move.get('offset', (0, 0)), float)


def coordinates(material):
    """placed() of a material's first map, for a Mesh has one set of texture coordinates."""
    return placed(next((t for t in maps(material) if t), {}))


def left_out(source):
    """What of a document a Model leaves out, as Model.left_out has it."""
    return source.setdefault('left_out', [])


def materials(source):
    doc = source['json']; decoded, scaled = {}, {}; lost = left_out(source)
    def pixels(reference):
        """The pixels of a glTF texture reference, None without one."""
        if not reference:return None
        image = doc['textures'][reference['index']].get('source')
        # Only an extension of glTF names its image, as for WebP.
        if image is None:raise bad_model('image_format', reference['index'])
        if image not in decoded:
            given = doc['images'][image]
            if 'bufferView' not in given:raise bad_model('external_image', given.get('name', image))
            decoded[image] = images.decode(bytes(stored(source, given['bufferView'])), given.get('name', image))
        return decoded[image]
    legacy = {i: p for i, p in enumerate(doc.get('extensions', {}).get('VRM', {}).get('materialProperties', []))}
    out = []
    # glTF's default material, for a primitive that names none, comes last.
    for i, m in enumerate([*doc.get('materials', []), {}]):
        pbr = m.get('pbrMetallicRoughness', {}); color, metal, normal, glow = map(pixels, maps(m)); name = title(m, f'material{i}'); used = [t for t in maps(m) if t]
        # A Mesh has one set of texture coordinates, and its textures repeat.
        if len({(n, *place.ravel(), *offset) for n, place, offset in map(placed, used)}) > 1:lost.append('texture_coordinates:'+name)
        if any(doc['samplers'][k].get(w, REPEAT) != REPEAT for t in used if (k := doc['textures'][t['index']].get('sampler')) is not None for w in ('wrapS', 'wrapT')):lost.append('texture_wrap:'+name)
        if normal is not None and m['normalTexture'].get('scale', 1) != 1:
            image = doc['textures'][m['normalTexture']['index']]['source']; key = image, m['normalTexture']['scale']
            if key not in scaled:
                # The copy counts against the pictures a model may hold, as images.decode counts its own.
                images.HELD[:] = [r for r in images.HELD if r() is not None]
                if normal.size//4+sum(a.size//4 for r in images.HELD if (a := r()) is not None) > images.MAX_PIXELS:raise bad_model('images_too_large', doc['images'][image].get('name', image))
                way = normal[..., :3]/127.5-1; way[..., :2] *= key[1]; way /= np.maximum(np.linalg.norm(way, axis=-1, keepdims=True), 1e-12)
                scaled[key] = normal.copy(); scaled[key][..., :3] = np.rint((way+1)*127.5); images.HELD.append(weakref.ref(scaled[key]))
            normal = scaled[key]
        # Light past what a texture holds keeps its hue.
        shine = np.maximum(np.multiply(m.get('emissiveFactor', (0, 0, 0)), m.get('extensions', {}).get('KHR_materials_emissive_strength', {}).get('emissiveStrength', 1)), 0)
        out.append(Material(name, color, np.array(pbr.get('baseColorFactor', (1, 1, 1, 1)), float),
                            'VRMC_materials_mtoon' in m.get('extensions', {}) or legacy.get(i, {}).get('shader') == 'VRM/MToon',
                            pbr.get('metallicFactor', 1), pbr.get('roughnessFactor', 1), metal, normal, glow,
                            shine/max(shine.max(), 1), m.get('alphaMode', 'OPAQUE').lower(), m.get('alphaCutoff', .5),
                            m.get('extensions', {}).get('VRMC_materials_mtoon', {}).get('renderQueueOffsetNumber', legacy.get(i, {}).get('renderQueue', 0)), m.get('doubleSided', False)))
    return out


def blended(matrices, local, weights):
    """(n, 3, 4): each vertex's matrix of (joint, 4, 4) by its four joints and weights."""
    out = np.empty((len(local), 3, 4))
    for i in range(0, len(local), BATCH):out[i:i+BATCH] = np.einsum('vk,vkij->vij', weights[i:i+BATCH], matrices[local[i:i+BATCH], :3])
    return out


def primitive(read, doc, node, q, world, order, turn, lost):
    """The Mesh of primitive q of the mesh at node, in its rest pose; its shape keys are named by their index and move from what the file shows of them at rest. lost: left_out()."""
    a = q['attributes']; mesh = doc['meshes'][doc['nodes'][node]['mesh']]; name = title(mesh, f'mesh{node}')
    if q.get('mode', 4) != 4 or 'POSITION' not in a:raise bad_model('primitive', name)
    p = read(a['POSITION'], 3).astype(float); n = len(p); material = q.get('material', len(doc.get('materials', []))); number, place, offset = coordinates(doc['materials'][material] if 'material' in q else {})
    triangles = (read(q['indices'], 1, whole=True)[:, 0].astype(int) if 'indices' in q else np.arange(n)).reshape(-1, 3)
    if triangles.size and triangles.max() >= n:raise bad_model('index', name)
    # Primitives may share one vertex buffer.
    used, local = np.unique(triangles, return_inverse=True); triangles = local.reshape(-1, 3); p = p[used]
    def column(key, width):return read(a[key], width, n)[used].astype(float)
    normal = column('NORMAL', 3) if 'NORMAL' in a else np.zeros((len(used), 3))
    uv = column(f'TEXCOORD_{number}', 2)@place.T+offset if f'TEXCOORD_{number}' in a else np.zeros((len(used), 2))
    # A Mesh has no vertex colours.
    if 'COLOR_0' in a and (column('COLOR_0', gltf.WIDTHS[doc['accessors'][a['COLOR_0']]['type']]) != 1).any():lost.append('vertex_color:'+name)
    if 'skin' in doc['nodes'][node]:
        skin = doc['skins'][doc['nodes'][node]['skin']]; joints = np.array(skin['joints'])
        inverse = read(skin['inverseBindMatrices'], 16).astype(float).reshape(-1, 4, 4).transpose(0, 2, 1) if 'inverseBindMatrices' in skin else np.tile(np.eye(4), (len(joints), 1, 1))
        sets = [k for k in range(len(a)) if f'JOINTS_{k}' in a]; local, weights = (np.concatenate([read(a[f'{c}_{k}'], 4, n, c == 'JOINTS')[used] for k in sets], 1) for c in ('JOINTS', 'WEIGHTS'))
        if len(used) and local.max() >= len(joints):raise bad_model('joint', name)
        # The game's meshes hold four bones a vertex.
        most = np.argsort(-weights, 1, kind='stable')[:, :4]; local, weights = np.take_along_axis(local, most, 1).astype(int), np.take_along_axis(weights, most, 1).astype(float)
        # A vertex no bone holds follows its first.
        weights = np.maximum(weights, 0); weights[weights.sum(1) <= 0, 0] = 1; weights = weights/weights.sum(1, keepdims=True)
        matrices = blended(np.array([world[j]@inverse[k] for k, j in enumerate(joints)]), local, weights); bones = joints[local]
    else:
        # A mesh without a skin follows its own node.
        matrices, bones, weights = np.broadcast_to(world[node, :3], (len(used), 3, 4)), np.full((len(used), 4), node), np.tile((1., 0, 0, 0), (len(used), 1))
    def turned(v):return np.einsum('vij,vj->vi', matrices[:, :, :3], v)@turn.T
    morphs, shown = {}, doc['nodes'][node].get('weights') or mesh.get('weights') or []
    for k, target in enumerate(q.get('targets', [])):
        moves = read(target['POSITION'], 3, n)[used].astype(float) if 'POSITION' in target else np.zeros((len(used), 3)); part = shown[k] if k < len(shown) else 0
        if part:
            p += part*moves; moves *= 1-part
            if 'NORMAL' in target and 'NORMAL' in a:normal += part*read(target['NORMAL'], 3, n)[used]
        moves = turned(moves); at = np.flatnonzero(np.linalg.norm(moves, axis=1) > 1e-6); morphs[str(k)] = at, moves[at]
    p = turned(p)+matrices[:, :, 3]@turn.T
    # The cofactors are the inverse transpose but for its size, and a flattened mesh has them too.
    rows = matrices[:, :, :3]; cofactors = np.stack([np.cross(rows[:, i-2], rows[:, i-1]) for i in range(3)], 1); mirrored = (rows[:, 0]*cofactors[:, 0]).sum(1) < 0
    normal = np.einsum('vij,vj->vi', cofactors, normal)@turn.T*np.where(mirrored, -1, 1)[:, None]/np.maximum(np.linalg.norm(cofactors, axis=(1, 2)), 1e-30)[:, None]
    # A mirroring node turns its triangles over.
    over = mirrored[triangles[:, 0]]; triangles[over] = triangles[over, ::-1]
    # A vertex without a normal takes its triangles'.
    length = np.linalg.norm(normal, axis=1); lost = length < 1e-6; around = np.zeros_like(p); corner = p[triangles]
    for k in range(3):np.add.at(around, triangles[:, k], np.cross(corner[:, 1]-corner[:, 0], corner[:, 2]-corner[:, 0]))
    around[np.linalg.norm(around, axis=1) < 1e-12] = 0, 1, 0; normal[lost] = around[lost]; normal /= np.linalg.norm(normal, axis=1, keepdims=True)
    return Mesh(name, material, p, normal, uv, order[bones], weights, triangles, morphs)


class Scene:
    """A glTF document's bones and meshes; `turn` is the matrix that makes her face +Z.

    order: node -> bone index.  drawn: node -> the indices of its meshes.  world: each node's rest matrix in the file's axes."""

    def __init__(self, source, turn):
        doc = self.doc = source['json']; self.turn = turn; accessors = Accessors(source); read = accessors.read; parent = gltf.parents(doc); self.world = gltf.world(doc, {}, 1)[0]; self.left_out = left_out(source)
        # Parents first.
        sequence = gltf._order(doc['nodes'], parent); self.order = np.empty(len(parent), int); self.order[sequence] = np.arange(len(parent))
        self.bones = [Bone(title(doc['nodes'][i], str(i)), int(self.order[parent[i]]) if parent[i] >= 0 else -1, turn@self.world[i][:3, 3]) for i in sequence]
        self.meshes, self.drawn, shown = [], {}, set()
        for i, node in enumerate(doc['nodes']):
            if 'mesh' not in node:continue
            primitives = doc['meshes'][node['mesh']]['primitives']
            if node['mesh'] in shown:
                # Each node that shows a mesh holds its own copy of it, which the next read refuses past the budget; it holds the accessors once.
                held = {k for q in primitives for k in (q.get('indices'), *q['attributes'].values(), *(k for t in q.get('targets', []) for k in t.values())) if k is not None}
                accessors.left -= sum(doc['accessors'][k]['count']*gltf.WIDTHS[doc['accessors'][k]['type']]*8 for k in held)
            shown.add(node['mesh'])
            new = [primitive(read, doc, i, q, self.world, self.order, turn, self.left_out) for q in primitives]
            self.drawn[i] = range(len(self.meshes), len(self.meshes)+len(new)); self.meshes += new

    def bone(self, node):
        if type(node) is not int or not 0 <= node < len(self.order):raise bad_model('joint', node)
        return int(self.order[node])

    def binds(self, node, key, weight):
        """A shape key of the mesh at `node` as an Expression's binds; one that names no shape key goes in left_out."""
        out = [(i, str(key), weight) for i in (self.drawn.get(node, ()) if type(node) is int else ()) if str(key) in self.meshes[i].morphs]
        if not out:self.left_out.append(f'expression_bind:{node}/{key}')
        return out

    def collider(self, node, start, end, radius):
        bone = self.bone(node); m = self.world[node]; a, b = (self.turn@(m@[*p, 1])[:3] for p in (start, end)); return Collider(bone, a, b, radius*float(np.linalg.norm(m[:3, 0])))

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
        found = self.doc['images'][index] if type(index) is int and 0 <= index < len(self.doc.get('images', [])) else {}
        return bytes(stored(source, found['bufferView'])) if 'bufferView' in found and found.get('mimeType') in ('image/png', 'image/jpeg') else None
