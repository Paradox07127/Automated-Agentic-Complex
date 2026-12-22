"""Read a glTF file (.glb or .gltf) without VRM's fields into a Model."""
import base64
import contextlib
import ctypes
import json
import posixpath
from urllib.parse import unquote

import numpy as np

from ..motion_import import gltf
from . import humanoid, images
from .gltf_scene import Accessors, Scene, linked, materials, staged, stored
from .model import Info, Model, bad_model, check
from .pmx import ancestors, beside
from .source import plain

# The extensions a file may say it cannot be read without.
SUPPORTED = ('KHR_mesh_quantization', 'KHR_texture_transform', 'KHR_materials_unlit', 'KHR_materials_emissive_strength', 'VRM', 'VRMC_vrm', 'VRMC_springBone', 'VRMC_node_constraint', 'VRMC_materials_mtoon')
# How much the joints of a skin in its bind pose may differ in where they put its mesh.
SAME = 1e-3


@contextlib.contextmanager
def guarded(code):
    """Whatever a broken document runs into as bad_model(code)."""
    try:yield
    except (ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError, RecursionError) as e:
        if str(e).startswith('unsupported_model:'):raise
        raise bad_model(code, f'{type(e).__name__}: {e}') from e


def inline(uri):
    """The bytes of a data: URI."""
    head, _, data = uri.partition(',')
    if not head.endswith(';base64'):raise bad_model('data_uri')
    return base64.b64decode(data, validate=True)


def supported(doc):
    if unknown := [e for e in doc.get('extensionsRequired') or [] if e not in SUPPORTED]:raise bad_model('extension', unknown[0])


def once(files, held, name):
    """file(name) of a Source, one copy of its bytes for all the names a document has for it; held: a file's own name -> its bytes."""
    own = (files.find(name) or (name,))[0]
    if own not in held:held[own] = files.file(name)
    return held[own]


def document(files, member, data=None):
    """gltf.read()'s document of the file `member` of a Source, its buffers taken from the Source, with the meshes of its default scene only; data: the file's bytes, when they are
    read already."""
    data = files.file(member) if data is None else data; held = {}
    with guarded('glb'):
        text, blob = gltf._glb(data) if data[:4] == b'glTF' else (data, None); doc = json.loads(text, parse_constant=gltf._reject_constant); buffers = []
        if not isinstance(doc, dict):raise bad_model('glb')
        for i, b in enumerate(doc.get('buffers', [])):
            uri = b.get('uri'); content = (blob if i == 0 else None) if uri is None else inline(uri) if uri.startswith('data:') else once(files, held, beside(member, unquote(uri)))
            if content is None or not 0 <= b['byteLength'] <= len(content):raise bad_model('buffer', i)
            buffers.append(memoryview(content)[:b['byteLength']])
        source = {'json': doc, 'buffers': buffers}; linked(source); staged(doc); return source


def view(source, data):
    """Append bytes to a document; returns the index of their view."""
    doc = source['json']; source['buffers'].append(data); doc['buffers'] = [*doc.get('buffers', []), dict(byteLength=len(data))]
    doc['bufferViews'] = [*doc.get('bufferViews', []), dict(buffer=len(source['buffers'])-1, byteLength=len(data))]; return len(doc['bufferViews'])-1


def picture(files, held, member, uri):
    """The bytes of an image file: where the document says, else the one file of its name, in the model's folder before others, for documents name the
    places of the author's disk; None without one."""
    name = posixpath.basename(uri.replace('\\', '/')); near = [beside(member, n) for n in (uri, unquote(uri), name, 'textures/'+name, unquote(name))]
    if (found := next((n for n in near if files.holds(n)), None)) is None:
        named = [(k, own) for k, (own, _) in files.files.items() if k.rsplit('/', 1)[-1] in (plain(name), plain(unquote(name)))]; folder = plain(posixpath.dirname(member))
        mine = [n for n in named if folder and n[0].startswith(folder+'/')]; found = named[0][1] if len(named) == 1 else mine[0][1] if len(mine) == 1 else None
    return None if found is None else once(files, held, found)


def pictures(source, files, member, left_out):
    """Take a document's images into it; its materials do without the ones that are missing or no PNG or JPEG."""
    doc, seen, held = source['json'], {}, {}; size = ctypes.c_int(), ctypes.c_int()
    def usable(texture):
        image = doc['textures'][texture].get('source')
        if image in seen:return seen[image]
        if image is None:left_out.append('image_format:%d' % texture); return False
        row = doc['images'][image]; uri = row.get('uri') or ''; name = row.get('name') or (uri if not uri.startswith('data:') else '') or str(image); label = posixpath.basename(name.replace('\\', '/')); seen[image] = False
        if 'bufferView' in row:data = bytes(stored(source, row['bufferView']))
        else:data = inline(uri) if uri.startswith('data:') else picture(files, held, member, uri)
        if data is None:left_out.append('missing_texture:'+label)
        elif not images.library().image_info(data, len(data), *map(ctypes.byref, size)):left_out.append('image_format:'+label)
        else:
            seen[image] = True
            if 'bufferView' not in row:row['bufferView'] = view(source, data)
        return seen[image]
    for m in doc.get('materials', []):
        pbr = m.get('pbrMetallicRoughness', {})
        for row, slot in ((pbr, 'baseColorTexture'), (pbr, 'metallicRoughnessTexture'), (m, 'normalTexture'), (m, 'emissiveTexture')):
            if slot not in row or usable(row[slot]['index']):continue
            del row[slot]
            # The texture says where it glows.
            if slot == 'emissiveTexture':m.pop('emissiveFactor', None)
        for slot in ('metalness', 'roughness'):
            if slot in m and not usable(m[slot]):del m[slot]


def upright(m):
    """The matrix m with its rotation brought to the nearest one of quarter turns."""
    out = m.copy(); size = np.linalg.norm(m[:3, :3], axis=0); turn = m[:3, :3]/np.maximum(size, 1e-12); best = np.zeros((3, 3)); left = abs(turn)
    for _ in range(3):r, c = np.unravel_index(left.argmax(), (3, 3)); best[r, c] = np.sign(turn[r, c]); left[r], left[:, c] = -1, -1
    out[:3, :3] = best*size; return out


def bind(source, skins):
    """Bring a document's joints to the places its skins are bound at: its nodes may hold a pose of a motion."""
    doc = source['json']; read = Accessors(source).read; parent = gltf.parents(doc); world = gltf.world(doc, {}, 1)[0]; order = gltf._order(doc['nodes'], parent); rank = {n: k for k, n in enumerate(order)}; at = {}
    for skin in skins:
        joints = skin['joints']; space = np.array(skin['space'], float).reshape(4, 4).T if 'space' in skin else None
        if not joints:raise bad_model('joint', 'skin')
        # Its mesh lies in each joint's own axes.
        if 'inverseBindMatrices' not in skin:skin['space'] = np.array([at.setdefault(j, world[j]) for j in joints]); continue
        inverse = read(skin['inverseBindMatrices'], 16).astype(float).reshape(-1, 4, 4).transpose(0, 2, 1)
        if len(inverse) < len(joints):raise bad_model('joint', 'skin')
        posed = np.array([world[j]@inverse[k] for k, j in enumerate(joints)]); first = min(range(len(joints)), key=lambda k: rank[joints[k]])
        if shared := [k for k, j in enumerate(joints) if j in at]:space = at[joints[shared[0]]]@inverse[shared[0]]
        # A mesh in its bind pose is where any of its joints puts it.
        elif np.ptp(posed, axis=0).max() <= SAME*max(np.ptp(world[joints, :3, 3], axis=0).max(), 1e-6):space = posed[first]
        elif space is None:space = upright(posed[first])
        for k, j in enumerate(joints):
            if j not in at:at[j] = space@np.linalg.inv(inverse[k])
        skin['space'] = space
    new = {}
    for i in order:
        if i not in at:at[i] = at[parent[i]]@np.linalg.solve(world[parent[i]], world[i]) if parent[i] >= 0 else world[i]
    held = {j for skin in skins for j in skin['joints']}
    for i, m in at.items():
        new[i] = m
        # Only a joint's place counts, so it needs no turn or size; a mesh of its own without a skin keeps them.
        if i in held and not ('mesh' in doc['nodes'][i] and 'skin' not in doc['nodes'][i]):new[i] = np.eye(4); new[i][:3, 3] = m[:3, 3]
    for i, node in enumerate(doc['nodes']):
        for k in ('translation', 'rotation', 'scale'):node.pop(k, None)
        node['matrix'] = (np.linalg.solve(new[parent[i]], new[i]) if parent[i] >= 0 else new[i]).T.ravel().tolist()
    for skin in skins:
        rows = np.linalg.solve([new[j] for j in skin['joints']], np.broadcast_to(skin.pop('space'), (len(skin['joints']), 4, 4))); data = rows.transpose(0, 2, 1).astype('<f4').tobytes()
        doc['accessors'] = [*doc['accessors'], dict(bufferView=view(source, data), componentType=5126, count=len(rows), type='MAT4')]; skin['inverseBindMatrices'] = len(doc['accessors'])-1


def text(value):return value.strip() or None if isinstance(value, str) else None


def information(doc):
    """What the file says of itself; model sites write the extras."""
    asset = doc.get('asset', {}); own = asset.get('extras'); own = own if isinstance(own, dict) else {}; license = {k: v for k, v in (('copyright', text(asset.get('copyright'))), ('license', text(own.get('license')))) if v}
    return Info(name=text(own.get('title')), author=text(own.get('author')), license=license)


def model(source, files, member):
    """The Model of a glTF document without VRM's fields; changes the document."""
    doc, left_out = source['json'], []; drawn = [n for n in doc.get('nodes', []) if 'mesh' in n]
    if not drawn:raise bad_model('motion' if doc.get('animations') else 'no_mesh')
    if not (skins := [doc['skins'][k] for k in sorted({n['skin'] for n in drawn if 'skin' in n})]):raise bad_model('no_skeleton')
    supported(doc)
    for m in doc['meshes']:
        kept = [q for q in m['primitives'] if q.get('mode', 4) == 4 and 'POSITION' in q['attributes']]
        if len(kept) < len(m['primitives']):left_out.append('primitive:'+m.get('name', ''))
        m['primitives'] = kept
    for node in doc['nodes']:
        # A hidden prop's size of nothing has no inverse.
        if 'scale' in node:node['scale'] = [v or 1e-6 for v in node['scale']]
    pictures(source, files, member, left_out); bind(source, skins); s = Scene(source, np.eye(3)); parent = [b.parent for b in s.bones]; usable = np.zeros(len(s.bones), bool)
    for skin in skins:
        for j in skin['joints']:b = s.bone(j); usable[[b, *ancestors(parent, b)]] = True
    for node, drawn in s.drawn.items():
        mesh = doc['meshes'][doc['nodes'][node]['mesh']]; extras = mesh.get('extras'); names = extras.get('targetNames') or [] if isinstance(extras, dict) else []
        for i in drawn:
            own = {}; given = {k: str(names[int(k)]) if int(k) < len(names) else f'{s.meshes[i].name}/{k}' for k in s.meshes[i].morphs}
            for k, moves in s.meshes[i].morphs.items():
                new = name = given[k]
                # A name given twice gets its number, never a name given to another.
                while new in own or new != name and new in given.values():new = f'{new}/{k}'
                own[new] = moves
            s.meshes[i].morphs = own
    meshes = [m for m in s.meshes if len(m.positions)]; weight = np.zeros(len(s.bones))
    if not meshes:raise bad_model('no_mesh')
    for m in meshes:np.add.at(weight, m.joints, m.weights)
    _, slots, missing = humanoid.body(s.bones, usable, weight)
    if missing:raise bad_model('missing_bone', ','.join(missing))
    slots = humanoid.stand(s.bones, meshes, slots, left_out); looks = materials(source)
    for m, row in zip(looks, doc.get('materials', [])):m.toon = m.toon or row.get('plain', False) or 'KHR_materials_unlit' in row.get('extensions', {})
    return Model(information(doc), s.bones, slots, looks, meshes, humanoid.expressions(meshes), left_out=list(dict.fromkeys(left_out+source.get('left_out', []))))


def taken(source, files, member):
    """The checked Model of the document() of the glTF file `member` of a Source."""
    with guarded('glb'):return check(model(source, files, member))
