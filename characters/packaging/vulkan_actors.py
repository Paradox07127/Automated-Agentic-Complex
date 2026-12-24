"""The actor records of the Windows frame table (vulkan_frame.py) from a character package's documents.

They hold the rig, the palette meshes (bone -> rig node, bind matrix column-major, visible clip set), the head bone and face-SDF meshes,
and every clip with its keys as stored (EFKEY002, EFKEY001, or a time window of another clip) and its EFPOSE01 oracle where there is one.
The Windows C++ must match the fp32 math here byte for byte: every + - * / and sqrt rounds to float32 as written, sums run left to right
without FMA, and sin/cos/tan/atan are taken in double and rounded once to float32.
"""
import json
import math
import struct

from character import pack_rows
import package_format as fmt

NONE = fmt.NONE
KIND, FLAG = fmt.ENUMS['ActorKind'], fmt.ENUMS['ActorFlag']
_F32 = struct.Struct('<f')


def need(ok, message):
    if not ok:raise ValueError('vulkan_frame: '+message)


# ---- fp32 reference math (column-major m[c][r]) ------------------------------------------------------------------

def f(x):return _F32.unpack(_F32.pack(x))[0]


def fbits(word):return _F32.unpack(struct.pack('<I', word))[0]

def sqrt(x):return f(math.sqrt(x))


def sin(x):return f(math.sin(x))


def cos(x):return f(math.cos(x))


def tan(x):return f(math.tan(x))


def atan(x):return f(math.atan(x))


def vadd(a, b):return [f(x+y) for x, y in zip(a, b)]


def vsub(a, b):return [f(x-y) for x, y in zip(a, b)]


def vscale(a, s):return [f(x*s) for x in a]


def dot(a, b):
    s = f(a[0]*b[0])
    for x, y in zip(a[1:], b[1:]):s = f(s+f(x*y))
    return s


def cross(a, b):return [f(f(a[1]*b[2])-f(a[2]*b[1])), f(f(a[2]*b[0])-f(a[0]*b[2])), f(f(a[0]*b[1])-f(a[1]*b[0]))]


def normalize(v):return vscale(v, f(1/sqrt(dot(v, v))))


def mvec(m, v):
    out = [f(m[0][r]*v[0]) for r in range(4)]
    for c in range(1, 4):out = [f(out[r]+f(m[c][r]*v[c])) for r in range(4)]
    return out


def mmul(a, b):return [mvec(a, b[c]) for c in range(4)]


def point(m, p):return mvec(m, [p[0], p[1], p[2], 1.0])[:3]


def inverse(m):
    """Gauss-Jordan with partial pivoting on the row-major augmented matrix, fp32 throughout."""
    a = [[m[c][r] for c in range(4)]+[1.0 if r == c else 0.0 for c in range(4)] for r in range(4)]
    for col in range(4):
        pivot = max(range(col, 4), key=lambda r: (abs(a[r][col]), -r))
        need(a[pivot][col] != 0, 'singular matrix')
        a[col], a[pivot] = a[pivot], a[col]
        p = a[col][col]; a[col] = [f(x/p) for x in a[col]]
        for r in range(4):
            if r != col and a[r][col] != 0:
                k = a[r][col]; a[r] = [f(x-f(k*y)) for x, y in zip(a[r], a[col])]
    return [[a[r][4+c] for r in range(4)] for c in range(4)]


def quat_matrix(q):
    x, y, z, w = q
    xx, yy, zz, xy, xz, yz, wx, wy, wz = (f(x*x), f(y*y), f(z*z), f(x*y), f(x*z), f(y*z), f(w*x), f(w*y), f(w*z))
    def two(v):return f(v+v)
    return [[f(1-two(f(yy+zz))), two(f(xy+wz)), two(f(xz-wy)), 0.0], [two(f(xy-wz)), f(1-two(f(xx+zz))), two(f(yz+wx)), 0.0],
            [two(f(xz+wy)), two(f(yz-wx)), f(1-two(f(xx+yy))), 0.0], [0.0, 0.0, 0.0, 1.0]]


def trs(p, q, s=(1.0, 1.0, 1.0)):
    m = quat_matrix(q)
    for c in range(3):m[c] = [f(v*s[c]) for v in m[c][:3]]+[0.0]
    m[3] = [p[0], p[1], p[2], 1.0]
    return m


def qact(q, v):
    """v + w t + q.xyz x t with t = 2 (q.xyz x v)."""
    u = q[:3]; t = vscale(cross(u, v), 2.0)
    return vadd(vadd(v, vscale(t, q[3])), cross(u, t))


def qaxis(angle, axis):
    half = f(angle*0.5); s = sin(half); return [f(axis[0]*s), f(axis[1]*s), f(axis[2]*s), cos(half)]


# ---- EFKEY002 ----------------------------------------------------------------------------------------------------

ATTRIBUTES = ['position', 'rotation', 'scale']
WRAPS = (0, 1, 2, 4, 8)


def clip_curves(meta, keys):
    """meta with its curves. A slim clip JSON names only their one wrap, curve_wrap; ActorCurves.swift then reads node,
    attribute, component and count from the EFKEY002 table, and so does this."""
    count = struct.unpack_from('<I', keys, 24)[0] if len(keys) >= 40 else 0
    if meta.get('curves') or not count:return meta
    wrap = meta.get('curve_wrap'); need(wrap is not None and len(wrap) == 2, 'EFKEY002 clip names neither its curves nor their wrap')
    need(len(keys) >= 40+16*count, 'EFKEY002 table truncated')
    curves = []
    for i in range(count):
        node, attribute, component = struct.unpack_from('<HBB', keys, 40+16*i); n, offset = struct.unpack_from('<II', keys, 40+16*i+8)
        curves.append(dict(node=node, attribute=ATTRIBUTES[attribute] if attribute < len(ATTRIBUTES) else '', component=component, offset=offset, count=n,
                           stride=28, pre_wrap=wrap[0], post_wrap=wrap[1]))
    return dict(meta, curves=curves)


def check_keys(meta, keys, rest):
    """The table of EFKEY002 `keys` as ActorCurves.swift unpack takes it for a rig of len(rest) nodes."""
    need(keys[:8] == b'EFKEY002', 'not an EFKEY002 payload')
    codec, frames, rate, _, count, raw = struct.unpack_from('<IIffII', keys, 8)
    table = 40+16*count
    need(count == len(meta['curves']) and rate == f(meta['frame_rate']) and len(keys) >= table and codec in (0, 1), 'EFKEY002 header disagrees with the clip')
    need(codec or len(keys)-table == raw, 'EFKEY002 payload is %d bytes, header @28 records %d' % (len(keys)-table, raw))
    nxt = 0; seen = set()
    for i, c in enumerate(meta['curves']):
        node, attribute, component, kind = struct.unpack_from('<HBBB', keys, 40+16*i); n, offset = struct.unpack_from('<II', keys, 40+16*i+8)
        need(node == c['node'] and ATTRIBUTES[attribute] == c['attribute'] and component == c['component'] and n == c['count'] and offset == nxt
             and keys[40+16*i+5:40+16*i+8] == b'\0\0\0' and c['stride'] == 28 and c['pre_wrap'] in WRAPS and c['post_wrap'] in WRAPS, 'EFKEY002 curve %d disagrees' % i)
        need((node, attribute, component) not in seen and 0 <= node < len(rest) and component < (4 if attribute == 1 else 3), 'invalid curve target %d' % i)
        need(n > 0 and kind <= 6 and (n == 1 if kind == 0 else n == frames if kind in (1, 4) else True) and (kind <= 3 or n > 1), 'invalid curve range %d' % i)
        seen.add((node, attribute, component))
        nxt += [4, 4*n, 6*n, 8*n][kind-3 if kind > 3 else kind]+(4*(n-1) if kind > 3 else 0); need(nxt <= raw, 'truncated curve %d' % i)
    need(nxt == raw, 'trailing EFKEY002 payload')

# ---- rig and palette ---------------------------------------------------------------------------------------------

def rig_rest(rig, schema='metal-actor-rig-v1'):
    nodes = rig['nodes']; need(rig['schema'] == schema and nodes, 'unsupported actor rig')
    for i, n in enumerate(nodes):
        need(n['index'] == i and (n['parent'] == -1 if i == 0 else 0 <= n['parent'] < i), 'rig must have one root and parent-before-child order')
    return [(tuple(f(v) for v in n['position']), tuple(f(v) for v in n['rotation']), tuple(f(v) for v in n['scale'])) for n in nodes]


def world_matrices(rig, pose):
    out = []
    for n, (p, q, s) in zip(rig['nodes'], pose):
        local = trs(p, q, s); out.append(local if n['parent'] < 0 else mmul(out[n['parent']], local))
    return out


def source_world(rig, pose):
    """root⁻¹ · world per node (ActorPalette.swift:126-129)."""
    world = world_matrices(rig, pose); root = inverse(world[0])
    return [mmul(root, m) for m in world]


def bind_matrix(row_major):
    need(len(row_major) == 16 and all(math.isfinite(v) for v in row_major), 'invalid bind pose')
    return [[f(row_major[r*4+c]) for r in range(4)] for c in range(4)]


def face_sdf_meshes(manifest):
    """ActorSession.swift:582-586: meshes whose fragment stage binds a resource named _SDFLightmap."""
    out = set()
    for d in manifest['draws']:
        sdf = {'%s:%s:%s' % (r['category'], r['set'], r['binding']) for r in d['resources'] if '_SDFLightmap' in (r.get('names') or [])}
        if any(s['stage'] == 1 and any('%s:%s:%s' % (b['category'], b['set'], b['binding']) in sdf for b in s['bindings']) for s in d['stages']):out.add(d['mesh'])
    return out


def head_node(rig, pack):
    """The rig node of the head: the one whose path ends in /Bip001_Head (ActorProcedural.swift:27-31)."""
    need(not pack_rows.listed(pack, 'animation', 'procedural-binding.json'), 'procedural-binding.json head source is not exported yet')
    matches = [n for n in rig['nodes'] if n['path'].endswith('/Bip001_Head')]
    need(len(matches) == 1 and matches[0]['source_id'] and matches[0]['index'] != 0, 'ambiguous procedural head role')
    return matches[0]


def palette_meshes(rig, contract, head_meshes):
    """ActorPalette.swift: the contract's meshes, bones as (rig node, bind matrix column-major); head_basis for those of head_meshes."""
    need(contract['schema'] == 'endfield-runtime-original-palette-v1' and contract['meshes'], 'unsupported palette contract')
    sources = {n['source_id']: n['index'] for n in rig['nodes'] if n['source_id']}; out = []
    for m in contract['meshes']:
        need(m['bones'], 'palette mesh %s has no bones' % m['mesh'])
        bones = []
        for b in m['bones']:
            need(b['source_transform_id'] in sources, 'palette bone missing exact source ID %s' % b['source_transform_id'])
            bones.append((sources[b['source_transform_id']], bind_matrix(b['bindpose_row_major'])))
        out.append(dict(mesh=m['mesh'], bones=bones, visible_with_clips=m.get('visible_with_clips'), appearances=m.get('appearances'),
                        flags=(FLAG['head_basis'] if m['mesh'] in head_meshes else 0) | (FLAG['particle'] if m.get('particle_palette') is not None else 0)
                        | (FLAG['scene'] if m.get('scene') else 0)))
    need(head_meshes <= {m['mesh'] for m in out}, 'head basis meshes do not match palette meshes')
    return out

# ---- character inputs --------------------------------------------------------------------------------------------

def document(root, ref):return json.loads((root/ref['file']).read_bytes())


# An EFKEY001 curve in the package (package_format.py Actor clip): node, attribute, component, pre/post wrap, key count, byte offset.
KEY_TABLE = struct.Struct('<HBBBBxxII')


def package_clip(entries, root, rest, name):
    """What the clip record of clip `name` carries (actor_records): dict(meta, kind, keys, aux, oracle, source, range). kind
    'efkey002' (keys as the archive stores them, aux the u8 pre/post
    wrap per curve), 'efkey001' (keys as stored, aux the KEY_TABLE of meta's curves) or 'window' (ActorCurves.swift's time window:
    source the clip whose keys it samples, range that clip's f32 time range); root is the package root."""
    need(name in entries, 'unknown actor clip %s' % name)
    meta = document(root, entries[name])
    need(meta['schema'] == 'metal-actor-clip-v1' and meta['name'] == name and math.isfinite(meta['length']) and meta['length'] >= 0
         and math.isfinite(meta['frame_rate']) and meta['frame_rate'] > 0, 'invalid actor clip header of %s' % name)
    found = (root/meta['oracle']['file']).read_bytes() if meta.get('oracle') else None
    need(found is None or (found[:8] == b'EFPOSE01' and all(s['stride'] == 40 and s['node_count'] == len(rest) and s['offset']+40*s['node_count'] <= len(found)
                                                              for s in meta['samples'])), 'oracle of %s disagrees with its samples' % name)
    out = dict(meta=meta, oracle=found, source=None, range=None)
    source = meta.get('source_clip_name')
    if source is not None:
        need(source in entries, 'clip %s is a time window of unknown clip %s' % (name, source))
        smeta = document(root, entries[source]); r = meta.get('source_time_range')
        # ActorCurves.swift compares the window in Float.
        r = [f(v) for v in r] if r is not None and len(r) == 2 and all(math.isfinite(v) for v in r) else None
        need(r is not None and 0 <= r[0] < r[1] <= f(smeta['length']), 'invalid source clip time window of %s' % name)
        need(not smeta.get('source_clip_name') and f(meta.get('source_length', math.nan)) == f(smeta['length'])
             and abs(f(f(r[1]-r[0])-f(meta['length']))) < 0.0001 and not meta.get('curves') and meta['keys'] == smeta['keys'], 'clip %s is not a time window of %s' % (name, source))
        return dict(out, kind='window', keys=None, aux=None, source=source, range=r)
    keys = (root/meta['keys']['file']).read_bytes()
    if keys[:8] == b'EFKEY001':
        curves = meta.get('curves') or []; seen = set(); table = b''
        need(curves, 'EFKEY001 clip %s has no curves' % name)
        for i, c in enumerate(curves):
            channel = (c['node'], c['attribute'], c['component'])
            need(c['attribute'] in ATTRIBUTES and 0 <= c['node'] < len(rest) and 0 <= c['component'] < (4 if c['attribute'] == 'rotation' else 3) and channel not in seen
                 and c['stride'] == 28 and c['count'] > 0 and c['offset'] >= 8 and c['offset']+28*c['count'] <= len(keys) and c['pre_wrap'] in WRAPS and c['post_wrap'] in WRAPS,
                 'EFKEY001 curve %d of %s is invalid' % (i, name))
            seen.add(channel); table += KEY_TABLE.pack(c['node'], ATTRIBUTES.index(c['attribute']), c['component'], c['pre_wrap'], c['post_wrap'], c['count'], c['offset'])
        return dict(out, kind='efkey001', keys=keys, aux=table)
    meta = clip_curves(meta, keys); out['meta'] = meta
    check_keys(meta, keys, rest)
    return dict(out, kind='efkey002', keys=keys, aux=bytes(v for c in meta['curves'] for v in (c['pre_wrap'], c['post_wrap'])))


class Character:
    """The character of the native bundle record `record` of the package at root."""
    def __init__(self, root, record):
        self.root, self.record = root, record
        self.archive = document(root, record['actor_archive']); need(self.archive['schema'] == 'metal-actor-source-export-v1', 'unsupported actor archive')
        self.rig = document(root, self.archive['rig']); self.rest = rig_rest(self.rig); self.pack = document(root, record['presentation'])
        contract = json.loads(pack_rows.resolve(root, pack_rows.single(self.pack, 'animation', 'palette_contract')).read_bytes())
        self.manifest = document(root, record['source'])
        self.head = head_node(self.rig, self.pack)
        self.entries = {c['name']: c for c in self.archive['clips']}
        self.aliases = self.visibility_aliases(); originals = {c['name'] for c in contract.get('clips') or []}
        need(all(k and v in originals and k not in originals for k, v in self.aliases.items()), 'visibility aliases must map derived motions to original role clips')
        self.meshes = palette_meshes(self.rig, contract, face_sdf_meshes(self.manifest)); self.meshes += weapon_meshes(self)
        self.weather_meshes = self.weather_particle_meshes()

    def weather_particle_meshes(self):
        """HostWeatherParticles: the rain and snow layer meshes of weather-particles.json when the pack lists it. They have
        no palette; the renderer draws them only while the weather is their kind."""
        path = pack_rows.find(self.root, self.pack, 'interaction', 'weather-particles.json')
        if path is None:return set()
        doc = json.loads(path.read_bytes())
        need(doc['schema'] == 'endfield-original-weather-particles/v1', 'unsupported weather particle contract')
        return {layer['mesh'] for layer in doc['layers']}

    def visibility_aliases(self):
        """ActorSession.swift: shared-interactions.json's visibility_aliases when the pack lists it, their keys clips of the archive."""
        shared = pack_rows.find(self.root, self.pack, 'interaction', 'shared-interactions.json')
        if shared is None:return {}
        doc = json.loads(shared.read_bytes())
        need(doc['schema'] == 'endfield-shared-interactions/v1' and set(doc['visibility_aliases']) <= set(self.entries), 'invalid shared interaction clip aliases')
        return doc['visibility_aliases']

def weapon_meshes(character):
    """HostWeaponPresentation.swift:30-55: a palette mesh per mesh of each weapon of the pack's weapon-presentations.json, which
    keeps its own rig at rest: its bones (None, rest source world x bind pose) in place of rig bones, and weapon (id, owner: the
    body rig node it hangs on, local: its column-major matrix there). None without the file."""
    path = pack_rows.find(character.root, character.pack, 'interaction', 'weapon-presentations.json')
    if path is None:return []
    doc = json.loads(path.read_bytes())
    need(doc['schema'] == 'endfield-source-weapon-presentations/v1' and doc['character'] == character.record['id'] and not doc['appear_disappear_effects_supported']
         and not doc['game_visual_verified'] and 1 <= len(doc['weapons']) <= 8 and len({w['weapon_id'] for w in doc['weapons']}) == len(doc['weapons']),
         'unsupported original weapon presentation contract')
    nodes = character.rig['nodes']; sources = {n['source_id']: n['index'] for n in nodes if n['source_id']}
    palette = {m['mesh'] for m in character.meshes}; drawn = {d['mesh'] for d in character.manifest['draws']}; out = []
    for w in doc['weapons']:
        owner = sources.get(w['owner_bone_source_id'])
        need(w['original_rest_only'] and not w['default_visible'] and not w['weapon_animation_supported'] and not w['weapon_physics_supported']
             and len(w['local_transform']) == 16 and owner is not None and nodes[owner]['path'] == w['owner_bone_path'] and w['meshes']
             and len(set(w['meshes'])) == len(w['meshes']) and not set(w['meshes']) & (palette | {m['mesh'] for m in out}) and w['source_key'] and w['source_mesh_keys'],
             'original weapon owner/mount/rig contract is not prepared')
        rig = document(character.root, w['rig']); rest = source_world(rig, rig_rest(rig, 'endfield-runtime-original-rig-v1'))
        contract = document(character.root, w['palette'])
        need(contract['schema'] == 'endfield-runtime-original-palette-v1' and {m['mesh'] for m in contract['meshes']} == set(w['meshes']) and set(w['meshes']) <= drawn,
             'original weapon palette/source geometry differs')
        own = {n['source_id']: n['index'] for n in rig['nodes'] if n['source_id']}
        local = [[f(w['local_transform'][r*4+c]) for r in range(4)] for c in range(4)]
        for m in contract['meshes']:
            need(m['bones'] and all(b['source_transform_id'] in own for b in m['bones']), 'weapon palette bone missing exact source ID')
            bones = [(None, mmul(rest[own[b['source_transform_id']]], bind_matrix(b['bindpose_row_major']))) for b in m['bones']]
            out.append(dict(mesh=m['mesh'], bones=bones, visible_with_clips=None, appearances=None, flags=FLAG['weapon'], id=w['weapon_id'], owner=owner, local=local))
    return out


def actor_record(kind, values=(), **fields):
    """An Actor table record; fields left out hold none or 0."""
    return dict(dict(name=NONE, index=0, parent=NONE, node=NONE, blob=NONE, aux_blob=NONE, oracle_blob=NONE, first=0, count=0, flags=0),
                kind=KIND[kind], values=list(values)+[0.0]*(16-len(values)), **fields)


def actor_records(pkg, character, clips, instances):
    """Actor table records, in order: rig_node per node (values pos3 rot4 scale3), head (node), appearance per
    entry of the pack's `appearances` (name: id, index: ordinal, first/parent/node: strings of name, kind, desc), then per
    palette mesh a mesh record (first/count: its bone records, blob: instance default bytes, aux_blob: u32 ordinals of the
    exported clips it is visible in, by visibility alias, oracle_blob: u32 ordinals of the appearances it is drawn in) followed by its bone
    records (node, parent = mesh ordinal, values: bind matrix column-major), then per clip a clip record of package_clip (blob: keys as
    stored, aux_blob, parent: the source of a time window, oracle_blob, first/count: its oracle_sample records, values: length, frame
    rate, the window's source time range) followed by its oracle_sample records (first: byte offset, count: node count, values[0]:
    time); a clip without oracle has none. `instances`
    maps mesh -> the blob of its instance record."""
    out = []
    def record(kind, values=(), **fields):out.append(actor_record(kind, values, **fields))
    def text(value):return NONE if value is None else pkg.string(value)
    for i, (n, (p, q, s)) in enumerate(zip(character.rig['nodes'], character.rest)):
        record('rig_node', [*p, *q, *s], name=pkg.string(n['path']), index=i, parent=n['parent'] if n['parent'] >= 0 else NONE, node=i,
               flags=FLAG['has_source_id'] if n['source_id'] else 0)
    record('head', name=pkg.string(character.head['path']), node=character.head['index'])
    looks = [a['id'] for a in character.pack['appearances']]
    need(looks and looks[0] == 'default' and len(set(looks)) == len(looks), 'pack appearances must list default first, each id once: %s' % looks)
    for ai, a in enumerate(character.pack['appearances']):
        record('appearance', name=pkg.string(a['id']), index=ai, first=pkg.string(a['name']), parent=text(a.get('kind')), node=text(a.get('desc')))
    for mi, m in enumerate(character.meshes):
        gate = m['visible_with_clips']
        visible = None if gate is None else b''.join(struct.pack('<I', ci) for ci, c in enumerate(clips) if character.aliases.get(c, c) in gate)
        need(m['appearances'] is None or set(m['appearances']) <= set(looks), 'mesh %s names an appearance the pack lacks: %s' % (m['mesh'], m['appearances']))
        worn = None if m['appearances'] is None else b''.join(struct.pack('<I', ai) for ai, a in enumerate(looks) if a in m['appearances'])
        record('mesh', [v for col in m.get('local', ()) for v in col], name=pkg.string(m['mesh']), index=mi, first=len(out)+1, count=len(m['bones']),
               blob=instances.get(m['mesh'], NONE), aux_blob=NONE if visible is None else pkg.blob(visible, made='actor/mesh/%s.visibility' % m['mesh']),
               oracle_blob=NONE if worn is None else pkg.blob(worn, made='actor/mesh/%s.appearances' % m['mesh']), parent=m.get('id', NONE), node=m.get('owner', NONE),
               flags=m['flags'] | (FLAG['clip_visibility'] if visible is not None else 0) | (FLAG['appearance_gate'] if worn is not None else 0))
        for bi, (node, bind) in enumerate(m['bones']):
            record('bone', [v for col in bind for v in col], index=bi, parent=mi, node=NONE if node is None else node)
    ordinals = {name: ci for ci, name in enumerate(clips)}
    for ci, name in enumerate(clips):
        c = package_clip(character.entries, character.root, character.rest, name); meta = c['meta']; samples = meta['samples'] if c['oracle'] is not None else []
        window = c['kind'] == 'window'
        need(not window or c['source'] in ordinals, 'clip %s is a time window of %s, which is not exported' % (name, c['source']))
        record('clip', [f(meta['length']), f(meta['frame_rate'])]+(c['range'] if window else []), name=pkg.string(name), index=ci,
               parent=ordinals[c['source']] if window else NONE, blob=NONE if window else pkg.blob(c['keys'], meta['keys']['file']),
               aux_blob=NONE if window else pkg.blob(c['aux'], made='actor/clip/%s.wrap' % name),
               oracle_blob=NONE if c['oracle'] is None else pkg.blob(c['oracle'], meta['oracle']['file']), first=len(out)+1, count=len(samples),
               flags=(FLAG['loop'] if meta['loop'] else 0) | (FLAG['efkey001'] if c['kind'] == 'efkey001' else 0))
        for si, s in enumerate(samples):record('oracle_sample', [f(s['time'])], index=si, parent=ci, first=s['offset'], count=s['node_count'])
    return out


def soles(character):
    """The rig profile's sole points (core legs.cpp read_profile and sole_points) in the order L heel, L toe tip,
    R heel, R toe tip: each ('skin', [(rig node, node-local point, weight)]) or, without heel_skin/toe_skin, ('node', rig node,
    node-local point): the heel on the foot, the toe tip moved from the foot onto the toe by the bind pose. None when the pack
    lists no rig-profile.json."""
    path = pack_rows.find(character.root, character.pack, 'interaction', 'rig-profile.json')
    if path is None:return None
    doc = json.loads(path.read_bytes())
    need(doc['schema'] == 'endfield-rig-profile-v1', 'unsupported rig profile')
    nodes = character.rig['nodes']; sources = {n['source_id']: n['index'] for n in nodes if n['source_id']}
    def node(slot):
        bone = next((b for b in doc['bones'] if b['slot'] == slot), None); need(bone is not None, 'rig profile lacks %s' % slot)
        matches = [n['index'] for n in nodes if n['path'] == bone['path'] or n['path'].endswith('/'+bone['path'])]
        need(len(matches) == 1, 'rig profile %s matches %d rig nodes' % (slot, len(matches))); return matches[0]
    bind = world_matrices(character.rig, character.rest); out = []
    for side in ('L', 'R'):
        leg = doc['legs'].get(side); need(leg is not None, 'rig profile lacks the %s leg' % side)
        foot, toe = node(side+'_Foot'), node(side+'_Toe0')
        def skin(entries):
            need(entries and len(entries) <= 4 and abs(sum(b['weight'] for b in entries)-1) < 0.0001, 'invalid sole skin weights'); rows = []
            for b in entries:
                need(b['source_transform_id'] in sources and b['weight'] > 0 and all(math.isfinite(v) for v in [b['weight']]+b['position']), 'invalid sole skin binding')
                index = parent = sources[b['source_transform_id']]
                while parent > 0 and parent != foot:parent = nodes[parent]['parent']
                need(parent == foot, 'sole skin escapes its foot chain'); rows.append((index, [f(v) for v in b['position']], f(b['weight'])))
            return ('skin', rows)
        toe_local = point(mmul(inverse(bind[toe]), bind[foot]), [f(v) for v in leg['toe_tip']])
        out.append(skin(leg['heel_skin']) if leg.get('heel_skin') is not None else ('node', foot, [f(v) for v in leg['heel']]))
        out.append(skin(leg['toe_skin']) if leg.get('toe_skin') is not None else ('node', toe, toe_local))
    return out


def sole_records(pkg, character):
    """Actor table sole records of soles(character) (package_format.py Actor); none without a rig profile."""
    out = []
    for i, s in enumerate(soles(character) or []):
        if s[0] == 'skin':out.append(actor_record('sole', index=i, blob=pkg.blob(b''.join(struct.pack('<I4f', n, *p, w) for n, p, w in s[1]), made='actor/sole/%d.bin' % i), count=len(s[1])))
        else:out.append(actor_record('sole', s[2], index=i, node=s[1]))
    return out
