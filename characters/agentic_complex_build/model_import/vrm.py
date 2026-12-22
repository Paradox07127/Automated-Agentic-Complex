"""Read a VRM 1.0 or 0.x file into a Model."""
import numpy as np

from ..motion_import import gltf
from . import images
from .model import Bone, Material, Mesh, Model, bad_model, check

COMPONENTS = {**{k: v[0] for k, v in gltf.COMPONENTS.items()}, 5125: '<u4'}
# VRM 0.x thumb bones by their VRM 1.0 slot; every other slot has one name in both.
THUMBS = {'ThumbProximal': 'ThumbMetacarpal', 'ThumbIntermediate': 'ThumbProximal'}
GAZE = ('lookLeft', 'lookRight', 'lookUp', 'lookDown')


class Accessors:
    """A glTF document's geometry: sparse accessors and unnormalized integers, which gltf.accessor (motion data) refuses."""

    def __init__(self, source):self.doc, self.buffers = source['json'], source['buffers']

    def view(self, index, offset, dtype, width, count):
        view = self.doc['bufferViews'][index]; item = np.dtype(dtype).itemsize
        stride = view.get('byteStride', item*width); start = view.get('byteOffset', 0)+offset
        data = self.buffers[view['buffer']]
        if count and (stride < item*width or start+stride*(count-1)+item*width > min(len(data), view.get('byteOffset', 0)+view['byteLength'])):
            raise bad_model('accessor')
        return np.ndarray((count, width), dtype, data, start, (stride, item)).copy()

    def read(self, i):
        """(count, width) of accessor i, normalized integers as fractions."""
        a = self.doc['accessors'][i]; dtype, width, count = COMPONENTS[a['componentType']], gltf.WIDTHS[a['type']], a['count']
        values = self.view(a['bufferView'], a.get('byteOffset', 0), dtype, width, count) if 'bufferView' in a else np.zeros((count, width), dtype)
        if 'sparse' in a:
            s = a['sparse']; at, new = s['indices'], s['values']
            rows = self.view(at['bufferView'], at.get('byteOffset', 0), COMPONENTS[at['componentType']], 1, s['count'])[:, 0]
            if len(rows) and rows.max() >= count:raise bad_model('accessor')
            values[rows] = self.view(new['bufferView'], new.get('byteOffset', 0), dtype, width, s['count'])
        return values/np.iinfo(values.dtype).max if a.get('normalized') else values


def extension(doc):
    """(humanoid slot -> node, licence fields, [(node, shape key, weight)] of the gaze expressions, turn) of either VRM
    version; turn is the matrix that makes her face +Z."""
    extensions = doc.get('extensions', {})
    if 'VRMC_vrm' in extensions:
        vrm = extensions['VRMC_vrm']; preset = vrm.get('expressions', {}).get('preset', {})
        gaze = [(b['node'], b['index'], b.get('weight', 1)) for name in GAZE for b in preset.get(name, {}).get('morphTargetBinds') or []]
        return {slot: b['node'] for slot, b in vrm['humanoid']['humanBones'].items()}, vrm.get('meta', {}), gaze, np.eye(3)
    if 'VRM' not in extensions:raise bad_model('not_vrm')
    vrm = extensions['VRM']; slots = {}
    for b in vrm['humanoid']['humanBones']:
        side, name = next(((s, b['bone'][len(s):]) for s in ('left', 'right') if b['bone'].startswith(s)), ('', b['bone']))
        slots[side+THUMBS.get(name, name)] = b['node']
    nodes = {n['mesh']: i for i, n in enumerate(doc['nodes']) if 'mesh' in n}
    gaze = [(nodes[b['mesh']], b['index'], b.get('weight', 100)/100) for g in vrm.get('blendShapeMaster', {}).get('blendShapeGroups', [])
            if g.get('presetName', '').lower() in [n.lower() for n in GAZE] for b in g.get('binds', []) if b['mesh'] in nodes]
    return slots, vrm.get('meta', {}), gaze, np.diag([-1., 1, -1])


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
                            np.clip(m.get('emissiveFactor', (0, 0, 0)), 0, 1), m.get('alphaMode') == 'BLEND', m.get('doubleSided', False)))
    return out


def primitive(read, doc, node, q, world, order, gaze, turn):
    """The Mesh of primitive q of the mesh at node, in its rest pose."""
    a = q['attributes']; name = doc['meshes'][doc['nodes'][node]['mesh']].get('name', f'mesh{node}')
    if q.get('mode', 4) != 4 or 'POSITION' not in a:raise bad_model('primitive', name)
    p, normal = read(a['POSITION']).astype(float), read(a['NORMAL']).astype(float) if 'NORMAL' in a else None; n = len(p)
    normal = np.zeros((n, 3)) if normal is None else normal
    uv = read(a['TEXCOORD_0']).astype(float) if 'TEXCOORD_0' in a else np.zeros((n, 2))
    if 'skin' in doc['nodes'][node]:
        skin = doc['skins'][doc['nodes'][node]['skin']]; joints = np.array(skin['joints'])
        inverse = read(skin['inverseBindMatrices']).astype(float).reshape(-1, 4, 4).transpose(0, 2, 1) if 'inverseBindMatrices' in skin else np.tile(np.eye(4), (len(joints), 1, 1))
        local, weights = read(a['JOINTS_0']).astype(int), read(a['WEIGHTS_0']).astype(float)
        if local.max() >= len(joints):raise bad_model('joint', name)
        # A vertex no bone holds follows its first.
        weights[weights.sum(1) <= 0, 0] = 1; weights = weights/weights.sum(1, keepdims=True)
        matrices = np.einsum('vk,vkij->vij', weights, np.array([world[j]@inverse[k] for k, j in enumerate(joints)])[local]); bones = joints[local]
    else:
        # A mesh without a skin follows its own node.
        matrices, bones, weights = np.broadcast_to(world[node], (n, 4, 4)), np.full((n, 4), node), np.tile((1., 0, 0, 0), (n, 1))
    p = np.einsum('vij,vj->vi', matrices[:, :3, :3], p)+matrices[:, :3, 3]; normal = np.einsum('vij,vj->vi', matrices[:, :3, :3], normal)
    targets, moved = q.get('targets', []), np.zeros(n)
    for at, key, weight in gaze:
        if at == node and key < len(targets) and 'POSITION' in targets[key]:
            moved = np.maximum(moved, np.linalg.norm(read(targets[key]['POSITION']).astype(float), axis=1)*weight)
    material = q.get('material', len(doc.get('materials', []))); of = doc['materials'][material] if 'material' in q else {}
    transform = of.get('pbrMetallicRoughness', {}).get('baseColorTexture', {}).get('extensions', {}).get('KHR_texture_transform')
    if transform:uv = uv*transform.get('scale', (1, 1))+transform.get('offset', (0, 0))
    triangles = (read(q['indices'])[:, 0].astype(int) if 'indices' in q else np.arange(n)).reshape(-1, 3)
    # A mirroring node turns its triangles over.
    over = np.linalg.det(matrices[triangles[:, 0], :3, :3]) < 0; triangles[over] = triangles[over, ::-1]
    # Primitives may share one vertex buffer.
    used, local = np.unique(triangles, return_inverse=True); triangles = local.reshape(-1, 3); p, normal, uv, bones, weights, moved = (v[used] for v in (p, normal, uv, bones, weights, moved))
    # A vertex without a normal takes its triangles'.
    length = np.linalg.norm(normal, axis=1); lost = length < 1e-6; around = np.zeros_like(p); corner = p[triangles]
    for k in range(3):np.add.at(around, triangles[:, k], np.cross(corner[:, 1]-corner[:, 0], corner[:, 2]-corner[:, 0]))
    around[np.linalg.norm(around, axis=1) < 1e-12] = 0, 1, 0; normal[lost] = around[lost]; normal /= np.linalg.norm(normal, axis=1, keepdims=True)
    return Mesh(name, material, p@turn.T, normal@turn.T, uv, order[bones], weights, triangles, bool(targets), moved)


def read(path):
    """The checked Model of a VRM file."""
    source = gltf.read(path); doc = source['json']
    try:
        slots, meta, gaze, turn = extension(doc); accessors = Accessors(source); parent = gltf.parents(doc)
        world = gltf.world(doc, {}, 1)[0]
        # Parents first.
        sequence = gltf._order(doc['nodes'], parent); order = np.empty(len(parent), int); order[sequence] = np.arange(len(parent))
        bones = [Bone(doc['nodes'][i].get('name', str(i)), int(order[parent[i]]) if parent[i] >= 0 else -1, turn@world[i][:3, 3]) for i in sequence]
        meshes = [primitive(accessors.read, doc, i, q, world, order, gaze, turn)
                  for i, node in enumerate(doc['nodes']) if 'mesh' in node for q in doc['meshes'][node['mesh']]['primitives']]
        # An eye bone's vertices are an iris too.
        eyes = [order[n] for slot, n in slots.items() if slot in ('leftEye', 'rightEye')]
        for m in meshes:m.gaze = np.maximum(m.gaze, (m.weights*np.isin(m.joints, eyes)).sum(1)*.01)
        return check(Model(meta, bones, {s: int(order[n]) for s, n in slots.items()}, materials(source), meshes))
    except (KeyError, IndexError, TypeError) as e:raise bad_model('vrm', repr(e)) from e
