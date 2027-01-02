"""Writes interaction/garments.json and interaction/garments.bin, little-endian arrays that start on 16 bytes."""
import json
import numpy as np
from ..mod_settings import MAX_SETTINGS
from . import geometry as g

PARTICLE = np.dtype([('rest', '<f4', 3), ('area', '<f4'), ('joints', '<u4', 4), ('weights', '<f4', 4), ('fibre', '<f4', 2), ('flags', '<u4'), ('pad', '<u4')])
TRIANGLE = np.dtype([('particles', '<u4', 3), ('flags', '<u4')])
BEND = np.dtype([('particles', '<u4', 4), ('angle', '<f4'), ('pad', '<u4', 3)])
RING = np.dtype([('particle', '<u4'), ('ring', '<u4'), ('angle', '<f4'), ('along', '<f4')])
VERTEX = np.dtype('<u4')
BIND = np.dtype([('triangle', '<u4'), ('bary', '<f4', 3), ('offset', '<f4', 3), ('pad', '<u4')])
CORNER = np.dtype([('rest', '<f4', 3), ('pad', '<u4'), ('joints', '<u4', 4), ('weights', '<f4', 4)])
ARRAYS = {'particles': PARTICLE, 'triangles': TRIANGLE, 'bends': BEND, 'rings': RING, 'vertices': VERTEX, 'binds': BIND, 'corners': CORNER, 'faces': TRIANGLE}
HEM, KEEP = 1, 2
PULL = 'pull'  # the category of the settings that say what can be pulled


def rows(dtype, **columns):
    out = np.zeros(len(next(iter(columns.values()))), dtype)
    for name, values in columns.items():out[name] = values
    return out


def bends(points, faces, layer):
    """Two faces of one piece at each edge they share: the edge a b, then the corner across it in the face that has the
    edge as a b, then the other. The angle is atan2(e . (n1 x n2), n1 . n2), e from a to b, 0 where the cloth is flat."""
    found = []; side = {}
    for number, (face, one) in enumerate(zip(faces.tolist(), layer.tolist())):
        for k in range(3):side.setdefault((one, face[k], face[(k+1) % 3]), face[(k+2) % 3])
    for (one, a, b), c in side.items():
        if a < b and (one, b, a) in side:found.append((a, b, c, side[one, b, a]))
    corners = np.array(found, int).reshape(-1, 4); a, b, c, d = (points[corners[:, k]] for k in range(4)); e = b-a; e /= np.linalg.norm(e, axis=1)[:, None]
    n1, n2 = np.cross(b-a, c-a), np.cross(a-b, d-b); n1 /= np.linalg.norm(n1, axis=1)[:, None]; n2 /= np.linalg.norm(n2, axis=1)[:, None]
    return rows(BEND, particles=corners, angle=np.arctan2((e*np.cross(n1, n2)).sum(1), (n1*n2).sum(1)))


def fibres(cloth):
    """Places on the unrolled cloth in metres, along and across: down the limb and round it for a piece that goes round
    (the count starts again at one line down the piece), down the piece's own length for one that hangs, so that it goes on
    from the piece it hangs on."""
    out = np.zeros((len(cloth.points), 2)); done = np.zeros(len(out), bool)
    for layer in cloth.order:
        used = np.unique(cloth.faces[cloth.layer == layer]); points = cloth.points[used]
        limb = cloth.around[layer]; along, angle, radius = limb.place(points) if limb else (None, None, [1])
        if np.ptp(radius) < .15 and limb:place = np.stack([along, angle*radius.mean()], 1)
        else:flat = points-points.mean(0); place = flat@np.linalg.svd(flat, full_matrices=False)[2][:2].T
        fresh = ~done[used]; held = out[used[~fresh]]
        if len(held):
            turned = [place*[a, b] for a in (1, -1) for b in (1, -1)]; turned = [t+(held-t[~fresh]).mean(0) for t in turned]
            place = min(turned, key=lambda t:np.abs(t[~fresh]-held).sum())
        out[used[fresh]] = place[fresh]; done[used] = True
    return out


def records(cloth, mode, binds):
    """(the arrays of a garment, its pieces)."""
    points, faces = cloth.points, cloth.faces; area = np.zeros(len(points)); np.add.at(area, faces, g.normals(points, faces)[1][:, None]/3)
    flags = np.zeros(len(points), int); flags[np.unique(g.open_edges(faces))] |= HEM
    if mode == 'pull':flags[[p for p, ring, *_ in cloth.rings if ring in {first for _, first, _ in cloth.limbs}]] |= KEEP
    particle, ring, angle, along = zip(*cloth.rings)
    arrays = {'particles': rows(PARTICLE, rest=points, area=area, joints=cloth.joints, weights=cloth.weights, fibre=fibres(cloth), flags=flags),
              'triangles': rows(TRIANGLE, particles=faces), 'bends': bends(points, faces, cloth.layer),
              'rings': rows(RING, particle=particle, ring=ring, angle=angle, along=along)}
    return arrays, [{'mesh': mesh, 'level': level, 'vertices': vertices.astype(VERTEX), 'binds': rows(BIND, triangle=triangle, bary=weights, offset=offset)}
                    for mesh, level, vertices, triangle, weights, offset in binds]


def net(body):
    """The arrays of body.make's net of her body."""
    return {'mesh': body['mesh'], 'corners': rows(CORNER, rest=body['points'], joints=body['joints'], weights=body['weights']), 'faces': rows(TRIANGLE, particles=body['faces'], flags=body['flags'])}


def offer(root, out, appearance, garments, titles):
    """Gives each garment a setting in the table of the model's switches, by which the user lets it be pulled (0, as at first) or has it
    stay: one for all that one switch draws, `of` that switch, one for each of the others, `place` the limb it is on. A model without a table gets none, and
    what no longer fits into it can always be pulled."""
    name = 'interaction/mod-settings.json'
    if not (root/name).is_file():return
    document = json.loads((root/name).read_bytes()); table = document['appearances'].get(appearance)
    if table is None:return
    rows = {s['id']: s for s in table['settings'] if s.get('category') != PULL}; own = len(rows)
    for one in garments:
        of = one.get('switch', {}).get('id'); key = f'pull_{of or one["id"]}'[:32]
        if key not in rows:
            if len(rows) == MAX_SETTINGS:continue
            rows[key] = {'id': key, 'name': titles.get(of) or one['id'], **({'of': of} if of else {'place': one['id'].rpartition('_')[0]}), 'category': PULL, 'default': 0, 'values': [{'value': 0}, {'value': 1, 'hidden': True}]}
        one['pull'] = key
    if len(rows) == own and len(rows) == len(table['settings']):return
    table['settings'] = list(rows.values()); (out/'interaction').mkdir(exist_ok=True); (out/name).write_text(json.dumps(document, ensure_ascii=False, indent=1)+'\n', encoding='utf-8')


def remove(root, out):
    """Takes the garments of all appearances, and their settings, out of a package."""
    table = root/'interaction/mod-settings.json'
    for appearance in json.loads(table.read_bytes())['appearances'] if table.is_file() else ():offer(out if (out/'interaction/mod-settings.json').is_file() else root, out, appearance, [], {})
    write(out, {}, {})


def stored(root):
    """What a package already has by appearance, with the arrays in place of byte ranges: {'garments': [...], 'body': {...}}, the body where it has one."""
    file = root/'interaction/garments.json'
    if not file.is_file():return {}
    document = json.loads(file.read_bytes()); data = (root/document['data']['file']).read_bytes()
    def take(entry):
        return {k: np.frombuffer(data, ARRAYS[k], v[1], v[0]) if k in ARRAYS else [take(p) for p in v] if k in ('pieces', 'garments') else take(v) if k == 'body' else v for k, v in entry.items()}
    return {name: take(one) for name, one in document['appearances'].items()}


def write(root, appearances, materials):
    """The two files for what stored returns, or none where no appearance has a garment."""
    appearances = {name: one for name, one in appearances.items() if one['garments']}; data = bytearray(); folder = root/'interaction'
    if not appearances:
        for name in ('garments.json', 'garments.bin'):(folder/name).unlink(missing_ok=True)
        return
    def put(entry):
        out = {}
        for key, value in entry.items():
            if key in ('pieces', 'garments'):out[key] = [put(p) for p in value]
            elif key == 'body':out[key] = put(value)
            elif key in ARRAYS:data.extend(bytes(-len(data) % 16)); out[key] = [len(data), len(value)]; data.extend(value.tobytes())
            else:out[key] = value
        return out
    document = {'data': {'file': 'interaction/garments.bin'}, 'materials': {}, 'appearances': {name: put(one) for name, one in appearances.items()}}
    document['materials'] = {name: materials[name] for name in sorted({one['material'] for look in appearances.values() for one in look['garments']})}
    folder.mkdir(exist_ok=True); (folder/'garments.bin').write_bytes(data)
    (folder/'garments.json').write_text(json.dumps(document, indent=1)+'\n', encoding='utf-8')
