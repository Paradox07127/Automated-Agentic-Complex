"""Write a model as a character package of its own, from a base character: an installed game character whose shaders, light and
motions it takes and whose body, voice and persona it leaves."""
from array import array
import copy
import dataclasses
from pathlib import Path
import tempfile
import zlib

import numpy as np

from .. import eff_mod, import_outfit, outfit_compose, package_copy
from ..common import need
from . import chains, clips, cloth, cutout, face, kit, parts, shade, skeleton
from character_library import container, read_json
import native_bundle
import package_format
import vulkan_outfit

APPEARANCE = 'model'
EXPRESSIONS = 'animation/expression-availability.json'
# Rig axes -> the game's mesh axes: Z up, facing -Y.
MESH = np.array([[1., 0, 0], [0, 0, -1], [0, 1, 0]])
# Meshes of the base's sources that are no part of its body: the seat a clip shows and the desktop's weather.
KEPT = ('S_prop_', 'desktop-weather-')
# Documents about the base's own cloth, face, weapons and outfits.
DROPPED = ('actor-cloth.json', 'animated-shader-properties.json', 'efmi-lod1-bones.json', 'weapon-presentations.json', 'weapon-visibility-events.json',
           'touch-reactions.json', 'mod-settings.json', 'hit-capsules.json', 'hand-poses.json', 'composites.json', 'stage.json', 'source-animator-parameters.json',
           'cloth-layers.json')
# The most bones of one part: a vertex names its bone with one byte.
BONES = 256
# The most spheres that stand for the model's own hair, cloth and props in its shadows; a game character has about 30 in all.
SPHERES = 24
# The keys of the motion documents that hold lengths.
LENGTHS = {'locomotion.json': ('walk_loop_speed_mps', 'distance_to_cut_m', 'distance_m', 'full_walk_min_m', 'short_walk_min_m'),
           'directional-locomotion.json': ('travel', 'speed_mps', 'sole_height_range_m', 'minimum_move_m', 'minimum_route_m'),
           'affordance-uses.json': ('height_range', 'headroom', 'min_segment'),
           'seat-anchors.json': ('pelvis', 'seat_height', 'seat_centre', 'foot_low', 'bbox_min', 'bbox_max')}
# The bounds, in metres, the player holds directional-locomotion.json's least walk to.
LEAST_MOVE = (.02, 1.)


class Copy(import_outfit.Copy):
    """A copy of the base that writes in its stage alone, though the base's documents name most of what is written."""

    def place(self, name):
        """The stage's file of the entry `name`."""
        need(container.name_ok(name), 'unsupported_base:entry_name:'+name); path = self.stage/name; path.parent.mkdir(parents=True, exist_ok=True); return path

    def write(self, name, value):self.place(name); super().write(name, value)


def times(value, factor):return [times(v, factor) for v in value] if isinstance(value, list) else value*factor


def scaled(value, keys, factor):
    """value with every number under one of keys times factor."""
    if isinstance(value, dict):return {k: times(v, factor) if k in keys else scaled(v, keys, factor) for k, v in value.items()}
    return [scaled(v, keys, factor) for v in value] if isinstance(value, list) else value


def tangents(p, normal, uv, triangles):
    """(n, 4) tangents of texture coordinates with v up, the fourth the bitangent's sign."""
    a, b, c = triangles.T; e1, e2 = p[b]-p[a], p[c]-p[a]; d1, d2 = uv[b]-uv[a], uv[c]-uv[a]
    area = d1[:, 0]*d2[:, 1]-d2[:, 0]*d1[:, 1]; r = np.divide(1, area, out=np.zeros_like(area), where=abs(area) > 1e-12)[:, None]
    along, across = np.zeros_like(p), np.zeros_like(p)
    for corner in (a, b, c):
        np.add.at(along, corner, (e1*d2[:, 1:]-e2*d1[:, 1:])*r); np.add.at(across, corner, (e2*d1[:, :1]-e1*d2[:, :1])*r)
    along -= normal*(along*normal).sum(1, keepdims=True); lost = np.linalg.norm(along, axis=1) < 1e-9
    along[lost] = np.cross(normal[lost], np.eye(3)[abs(normal[lost]).argmin(1)]); along /= np.maximum(np.linalg.norm(along, axis=1, keepdims=True), 1e-9)
    return np.concatenate([along, np.where((np.cross(normal, along)*across).sum(1) < 0, -1., 1.)[:, None]], 1)


def smooth_normals(model):
    """Per mesh the direction each vertex's outline grows in: the mean normal of the vertices at its place that face its way, for the two
    sides of a sheet lie at one place."""
    p, n = (np.concatenate([getattr(m, a) for m in model.meshes]) for a in ('positions', 'normals'))
    _, first, place = np.unique(np.round(p, 5), axis=0, return_index=True, return_inverse=True); place = place.reshape(-1)
    group = 2*place+((n*n[first][place]).sum(1) < -.2); total = np.zeros((2*len(first), 3)); np.add.at(total, group, n); out = total[group]
    size = np.linalg.norm(out, axis=1, keepdims=True); out = np.where(size > 1e-6, out/np.maximum(size, 1e-6), n)
    return np.split(out, np.cumsum([len(m.positions) for m in model.meshes])[:-1])


def strands(p, normal, tangent, head):
    """(tangents whose bitangent runs up each hair strand, how far the texture coordinates follow the strands): the game's hair
    highlight runs along the bitangent, which points to the root. On the skull a strand runs to the crown, lower down it hangs."""
    crown = np.array([head[0], head[1]+.045, p[:, 2].max()-.02]); up = crown-p; far = np.linalg.norm(up, axis=1, keepdims=True)
    hang = np.clip((far-.16)/.12, 0, 1); up = up/np.maximum(far, 1e-6)*(1-hang)+np.array([0, 0, 1.])*hang
    root = up-normal*(up*normal).sum(1, keepdims=True); length = np.linalg.norm(root, axis=1, keepdims=True); ok = length[:, 0] > 1e-3
    root /= np.maximum(length, 1e-6); painted = np.cross(normal, tangent[:, :3])*tangent[:, 3:]; out = tangent.copy()
    out[ok] = np.concatenate([np.cross(root, normal), np.ones((len(p), 1))], 1)[ok]
    return out, float(abs((painted*root).sum(1))[ok].mean()) if ok.any() else 0.


def part_mesh(part, model, fit, bound, two_sided, smooth):
    """(the EffMesh of a kit part in the game's mesh space; textures to change for hair; how many of its triangles come before the back
    sides it adds to sheets). bound: each mesh's (rig nodes, weights), four a
    vertex; smooth: smooth_normals()."""
    nodes = np.unique(np.concatenate([bound[i][0][np.unique(model.meshes[i].triangles[mask])].ravel() for i, mask, _ in part.pieces]))
    row = {int(n): i for i, n in enumerate(nodes)}; rows = [[], [], [], [], [], []]; fronts, backs, count = [], [], 0
    for index, mask, sheet in part.pieces:
        mesh = model.meshes[index]; used, local = np.unique(mesh.triangles[mask], return_inverse=True)
        position = fit.placed(mesh)[used]@MESH.T; normal = mesh.normals[used]@skeleton.RIG@MESH.T; outward = smooth[index][used]@skeleton.RIG@MESH.T
        uv = mesh.uvs[used]*[1, -1]+[0, 1]; joints = np.vectorize(row.get)(bound[index][0][used]); weights = bound[index][1][used]
        # The rig's axes mirror the model's.
        triangles = local.reshape(-1, 3)[:, ::-1]
        def add(at, columns, t, faces):
            for into, column in zip(rows, columns):into.append(column)
            faces.append(t+at); return at+len(columns[0])
        count = add(count, (position, normal, uv, joints, weights, outward), triangles, fronts)
        if not two_sided and (back := sheet[mask]).any():
            behind, t = np.unique(triangles[back], return_inverse=True)
            count = add(count, (position[behind], -normal[behind], uv[behind], joints[behind], weights[behind], -outward[behind]), t.reshape(-1, 3)[:, ::-1], backs)
    position, normal, uv, joints, weights, outward = map(np.concatenate, rows); triangles = np.concatenate(fronts+backs); extra = {}
    tangent = tangents(position, normal, uv, triangles)
    if part.kind == 'hair':
        tangent, along = strands(position, normal, tangent, MESH@fit.at['head'])
        if along < kit.ALONG_STRANDS:extra = kit.painted_hair()
    # The outline's direction in the vertex's own tangent frame.
    frame = np.stack([tangent[:, :3], np.cross(normal, tangent[:, :3])*tangent[:, 3:]], 1); outline = np.zeros((len(position), 4)); outline[:, :2] = np.einsum('nki,ni->nk', frame, outward)
    weights = np.rint(weights*65535).astype('<u2'); C = eff_mod.Channel
    channels = {0: C(0, 3, position.astype('<f4').tobytes()), 1: C(0, 3, normal.astype('<f4').tobytes()), 2: C(0, 4, tangent.astype('<f4').tobytes()),
                4: C(0, 2, uv.astype('<f4').tobytes()), 6: C(0, 4, outline.astype('<f4').tobytes()), 12: C(4, 4, weights.tobytes()), 13: C(6, 4, joints.astype('u1').tobytes())}
    paths = [fit.rest[n]['path'] for n in nodes]; paths = ['/'.join(p.split('/')[p.split('/').index('Root'):]) for p in paths]
    return eff_mod.EffMesh(part.name, len(position), channels, [array('I', triangles.astype('<u4').tobytes())], [zlib.crc32(p.encode()) for p in paths],
                           [bindpose(fit, n) for n in nodes], 0), extra, sum(map(len, fronts))


def bindpose(fit, node):
    """The row-major matrix from the game's mesh space to `node`, as the model is bound to it."""
    turn = np.eye(4); turn[:3, :3] = MESH.T; return (np.linalg.inv(fit.bind[node])@turn).reshape(-1).tolist()


def held(nodes, weights):
    """(nodes, weights) with the first node of each vertex in the places that weigh nothing."""
    first = np.take_along_axis(nodes, weights.argmax(1)[:, None], 1); return np.where(weights > 0, nodes, first), weights


def split(chosen, model, bound):
    """The parts, each that moves with more than BONES nodes as several."""
    out = []
    for part in chosen:
        groups = [(np.sort(bound[i][0][model.meshes[i].triangles[mask]].reshape(-1, 12), 1), i, np.flatnonzero(mask), sheet) for i, mask, sheet in part.pieces]
        if len(np.unique(np.concatenate([g[0].ravel() for g in groups]))) <= BONES:out.append(part); continue
        bins, pieces = [set()], [{}]
        for nodes, i, at, sheet in groups:
            sets, which, count = np.unique(nodes, axis=0, return_inverse=True, return_counts=True); order = at[np.argsort(which.reshape(-1), kind='stable')]; end = 0
            for row, n in zip(sets.tolist(), count.tolist()):
                if len(bins[-1].union(row)) > BONES:bins.append(set()); pieces.append({})
                bins[-1].update(row); pieces[-1].setdefault(i, (sheet, []))[1].append(order[end:end+n]); end += n
        for k, p in enumerate(pieces):
            masks = [(i, np.zeros(len(model.meshes[i].triangles), bool), sheet) for i, (sheet, _) in p.items()]
            for (_, mask, _), (_, at) in zip(masks, p.values()):mask[np.concatenate(at)] = True
            out.append(dataclasses.replace(part, name=f'{part.name}_{k}', pieces=masks))
    return out


def add_meshes(work, model, fit, chosen, faces):
    """Clone the borrowed meshes with the model's geometry and textures; returns (the clones' names, [(part, its clone, the index
    file of its draws)], for each of these the triangles before its back sides, in order). faces: mesh index -> (rig nodes, weights) of the meshes the face bones move."""
    borrowed, smooth = kit.borrowed(work.source), smooth_normals(model); missing = {p.kind for p in chosen}-set(borrowed); need(not missing, 'unsupported_base:no_'+'_'.join(sorted(missing)))
    carriers = fit.carriers(); bound = {i: held(*faces.get(i, (carriers[m.joints], m.weights))) for i, m in enumerate(model.meshes)}; ids = {n['source_id']: n['index'] for n in fit.nodes if n.get('source_id')}
    for m in work.palette['meshes']:
        if m['mesh'] not in {b[0] for b in borrowed.values()}:continue
        for b in m['bones']:b['bindpose_row_major'] = bindpose(fit, ids[b['source_transform_id']])
    bones = import_outfit.rig_bones(work.rig); chosen = split(chosen, model, bound); clones, names, drawn, fronts = [], [], [], []
    look = dict(id=APPEARANCE, name=APPEARANCE, kind='imported', source=dict(format='model', folder=APPEARANCE, imported_at=''))
    for mesh in dict.fromkeys(b[0] for b in borrowed.values()):
        mine = [p for p in chosen if borrowed[p.kind][0] == mesh]
        if not mine:continue
        built = [part_mesh(p, model, fit, bound, borrowed[p.kind][1], smooth) for p in mine]
        result = import_outfit.eff_geometry(mesh, [(p.name, g) for p, (g, *_) in zip(mine, built)], work.source, work.palette, work.read_blob, work.rig_ids, bones)
        slots = import_outfit.material_variants(work.source, mesh)
        for group, p, (_, extra, _) in zip(result.replacement.groups, mine, built):
            group.textures = {(material, slot): t for slot, t in {**p.textures, **extra}.items() for material in slots.get(slot, {})}
        import_outfit.clone(clones, work.source, work.graph, work.palette, work.pack, work.put, [result.replacement], look,
                            read_blob=work.read_blob, rig_ids=work.rig_ids, mesh=mesh)
        names.append(clones[-1]['new_mesh']); drawn += [(p, names[-1], block) for p, block in zip(mine, clones[-1]['blocks'][0])]; fronts += [n for *_, n in built]
    return names, drawn, fronts


def outline(work, drawn, fronts):
    """Leave the back sides out of the outlines: one is drawn at the depth of what it goes round, and theirs would cover the front."""
    for (_, name, block), n in zip(drawn, fronts):
        for d in work.source['draws']:
            if d['pass_name'] != 'CharacterOutline' or d['mesh'] != name or d['indices']['file'] != block or d['index_count'] == 3*n:continue
            d.update(indices=work.put(work.read_blob(d['indices'])[:3*n*d['index_component_bytes']], outfit_compose.entries(name)+'.fronts.idx%d' % (8*d['index_component_bytes'])), index_count=3*n)


def soles(model, fit, carriers):
    """(node, node-local point) of the left heel, left toe tip, right heel and right toe tip: the middle of the lowest points at the back
    and front fifth of each foot, on the bone of the two that carries it, itself or through a bone below it."""
    points = [], [], [], []
    for side in range(2):
        prefix = skeleton.SIDES[side]; feet = [fit.slots[prefix+s] for s in ('Foot', 'Toes')]; under = np.full(len(fit.rest), -1)
        for i, n in enumerate(fit.rest):under[i] = i if i in feet else under[n['parent']] if n['parent'] >= 0 else -1
        bones = under[carriers]; share = [(m.weights*(bones[m.joints] >= 0)).sum(1) for m in model.meshes]; most = max(s.max() for s in share)
        need(most > 0, 'unsupported_model:no_foot:'+prefix)
        # The foot's length from the vertices it holds most of, for a shoe's front may share its weight with the shin.
        on = [s > (.5 if most > .5 else .9*most) for s in share]; mine = np.concatenate([fit.placed(m)[k] for m, k in zip(model.meshes, on)])
        strength = np.concatenate([s[k] for s, k in zip(share, on)]); toes = np.concatenate([(m.weights*(bones[m.joints] == feet[1])).sum(1)[k] for m, k in zip(model.meshes, on)])
        low, high = mine[:, 2].min(), mine[:, 2].max(); need(high-low > .01, 'unsupported_model:no_foot:'+prefix)
        for k, region in enumerate((mine[:, 2] <= low+.2*(high-low), mine[:, 2] >= high-.2*(high-low))):
            # Without a vertex of the region that is the foot's alone, those it holds most.
            top = strength[region].max(); region &= strength > (.9 if top > .9 else .9*top)
            region &= mine[:, 1] <= mine[region, 1].min()+.003; points[2*side+k].append((feet[int(np.median(toes[region]) > .5)], np.median(mine[region], 0)))
    out = []
    for [(node, p)] in points:out.append((node, (np.linalg.inv(fit.bind[node])@np.append(p, 1))[:3].tolist()))
    return out


def profile(doc, character, fit, contacts):
    """rig-profile.json of the new body."""
    doc = copy.deepcopy(doc); rest = skeleton.world(fit.rest); by_id = {n['source_id']: n['index'] for n in fit.nodes if n.get('source_id')}
    doc['character'] = character; doc['frame']['ground'] = 0.
    for b in doc['bones']:
        if b.get('rest_position') is not None:b['rest_position'] = rest[by_id[b['source_transform_id']]][:3, 3].tolist()
    def length(a, b):return float(np.linalg.norm(rest[fit.slots[a]][:3, 3]-rest[fit.slots[b]][:3, 3]))
    for k, side in enumerate(skeleton.SIDES):
        leg, foot = doc['legs'][side[0].upper()], fit.slots[side+'Foot']
        for key in ('heel_source', 'toe_source', 'ankle_height'):leg.pop(key, None)
        # Each point on the foot, and on the node that carries it.
        for key, skin, (node, point) in zip(('heel', 'toe_tip'), ('heel_skin', 'toe_skin'), contacts[2*k:2*k+2]):
            leg[key] = (np.linalg.inv(rest[foot])@rest[node]@np.append(point, 1))[:3].tolist(); leg[skin] = [dict(source_transform_id=fit.rest[node]['source_id'], position=list(point), weight=1.)]
        leg.update(thigh_length=length(side+'UpperLeg', side+'LowerLeg'), calf_length=length(side+'LowerLeg', side+'Foot'))
        if 'arms' in doc:
            doc['arms'][side[0].upper()].update(upper_arm_length=length(side+'UpperArm', side+'LowerArm'), forearm_length=length(side+'LowerArm', side+'Hand'))
    doc.pop('provenance', None); return doc


def shadow_spheres(doc, model, fit):
    """The sphere records that bound her shadow and touch the ground: the base's on her body, then the largest of the model's own bones."""
    keep = fit.kept(); node = {n['source_id']: n['index'] for n in fit.nodes if n.get('source_id')}; out = []; factor = float(fit.scale)
    for s in doc['spheres']:
        if keep[node[s['source_transform_id']]]:out.append(dict(s, radius=s['radius']*factor, local_offset={k: v*factor for k, v in s['local_offset'].items()}))
    held = {}
    for m in model.meshes:
        bone = np.take_along_axis(m.joints, m.weights.argmax(1)[:, None], 1)[:, 0]; p = fit.placed(m)
        for b in np.unique(bone):
            if int(b) in fit.own:held.setdefault(int(b), []).append(p[bone == b])
    own = []
    for b, points in held.items():
        points = np.concatenate(points); middle = (points.min(0)+points.max(0))/2; own.append((float(np.linalg.norm(points-middle, axis=1).max()), fit.own[b], middle))
    for radius, i, middle in sorted(own, key=lambda r: (-r[0], r[1]))[:SPHERES]:
        # The bind matrix may hold a scale; the sphere's radius does not.
        place = np.linalg.solve(fit.bind[i], np.append(middle, 1))[:3]
        out.append(dict(source_transform_id=fit.rest[i]['source_id'], source_transform_path=fit.rest[i]['path'].split('/', 1)[1], radius=radius, local_offset=dict(zip('xyz', place.tolist()))))
    return [dict(s, index=k) for k, s in enumerate(out)]


def offered(work):
    """Offer the expressions that move her face, of the controls face.fit wrote; one that is the base's plain face stays as the base has it."""
    doc = read_json(work.root/face.CONTROLS); poses = {p['name']: p['weights'] for p in doc['poses']}
    # Metres; a turn or a scale moves what lies 3 cm about its bone.
    far = {c['name']: max((np.linalg.norm([*b['position'].values()])+.03*(np.linalg.norm(np.radians([*b['rotation'].values()]))+np.linalg.norm([*b['scale'].values()])) for b in c['bones']), default=0) for c in doc['controls']}
    doc = read_json(work.root/EXPRESSIONS)
    for p in doc['poses']:
        weights = poses[p['name']]; plain = '_emotion_' in p['name'] and all('_normal_' in w['control'] for w in weights)
        p['adaptable'] = plain and p['adaptable'] or any(w['weight']*far[w['control']] > face.STILL for w in weights)
    work.write(EXPRESSIONS, doc)


def retold(work, character, model, fit, contacts, names):
    """Write the motion documents in the new body's lengths; returns (node, radius, offset) of each new shadow sphere."""
    interaction = work.pack['interaction']; factor = float(fit.scale)
    interaction['data'] = [r for r in interaction['data'] if r['file'].rsplit('/', 1)[-1] not in DROPPED]
    for r in interaction['data']:
        base = r['file'].rsplit('/', 1)[-1]
        if not base.endswith('.json'):continue
        doc = read_json(work.root/r['file'])
        if base in LENGTHS:
            doc = scaled(doc, LENGTHS[base], factor)
            if 'minimum_move_m' in doc:doc['minimum_move_m'] = float(np.clip(doc['minimum_move_m'], *LEAST_MOVE))
        elif base == 'rig-profile.json':doc = profile(doc, character, fit, contacts)
        elif base == 'window-poses.json':
            for pose in doc.values():
                if 'hips' in pose:pose['hips'] = [[*times(row[:3], factor), *row[3:]] for row in pose['hips']]
        elif base == 'surface-effects.json':
            doc['weather_meshes'] = names; doc['face_meshes'] = [n for n in names if '_face_' in n]
        elif base == 'weather-particles.json':
            drawn = {d['mesh']: i for i, d in enumerate(work.source['draws'])}
            for layer in doc['layers']:layer['draw_index'] = drawn[layer['mesh']]
        elif 'character' not in doc:continue
        if 'character' in doc:doc['character'] = character
        work.write(r['file'], doc)
    for r in work.pack['animation'].get('data', []):
        if r['file'].endswith('.json') and 'character' in (doc := read_json(work.root/r['file'])):work.write(r['file'], dict(doc, character=character))
    lighting = read_json(work.root/work.entry['lighting']['file']); name = lighting['sphere_source']['file']
    doc = read_json(work.root/name); doc['spheres'] = shadow_spheres(doc, model, fit); work.write(name, doc); node = {n['source_id']: n['index'] for n in fit.rest if n.get('source_id')}
    return [(node[s['source_transform_id']], s['radius'], [s['local_offset'][k] for k in 'xyz']) for s in doc['spheres']]


def base_soles(doc, fit):
    """soles() of the base's own body, from its rig-profile.json."""
    out = []
    for side in skeleton.SIDES:
        leg, foot, toes = doc['legs'][side[0].upper()], fit.slots[side+'Foot'], fit.slots[side+'Toes']
        out += [(foot, leg['heel']), (toes, (np.linalg.inv(fit.old[toes])@fit.old[foot]@[*leg['toe_tip'], 1])[:3].tolist())]
    return out


def move_clips(work, fit, before, contacts):
    """Rewrite every clip's keys for the new body; returns clip name -> (key entry, bytes, wrap bytes). before, contacts: the soles of the
    base and of the model."""
    name = work.entry['actor_archive']['file']; manifest = read_json(work.root/name); keep = fit.kept(); done, out = {}, {}
    for row in manifest['clips']:
        document = read_json(work.root/row['file']); entry = document['keys']['file']
        need('base' not in document and not document.get('curves'), 'unsupported_base:clip:'+row['name']); wrap = document.get('curve_wrap') or (0, 0)
        if entry not in done:
            raw, count = clips.moved((work.root/entry).read_bytes(), fit, keep, before, contacts, wrap); work.place(entry).write_bytes(raw)
            done[entry] = raw, count, clips.held(wrap)
        # The keys are written once, in place: clips that share them must sample them alike.
        raw, count, once = done[entry]; need(once == clips.held(wrap), 'unsupported_base:curve_wrap:'+row['name'])
        if row['curve_count']:row['curve_count'] = count
        out[row['name']] = entry, raw, bytes(wrap)*count
    work.write(name, manifest); work.write(manifest['rig']['file'], dict(work.rig, nodes=fit.rest)); return out


def reached(root):
    """The package's entries its documents name, from character.json on, whose origin holds what the model's file says; a persona names none."""
    found, queue = set(), ['character.json']
    while queue:
        name = queue.pop()
        if name in found:continue
        found.add(name)
        if name.endswith('.json') and not name.startswith('persona/'):
            doc = read_json(root/name)
            if name == 'character.json':doc = doc['components']; bundle = doc['render']['native_bundle']['file']
            # The bundle's files inventory lists the base's entries, the dropped ones too.
            elif name == bundle:doc.pop('files', None)
            queue += native_bundle.file_names(doc)
        elif name.endswith('frame.bin'):queue += package_format.blob_names((root/name).read_bytes())
    return found


def write(base, model, character, name, card, out, version='1.0.0', tell=lambda stage: None):
    """Write the package of `model` as character `character`, shown as `name` with persona card `card`, to the file `out`; base: the
    character_library.Package it draws from; tell: called with each stage's name as it starts. Returns the report: what each piece was taken for, and why."""
    tell('textures'); chains.grow(model); decisions = parts.decide(model)
    with tempfile.TemporaryDirectory(prefix='model-import-') as folder:
        work = Copy(package_copy.overlay_stage(base, Path(folder)/'stage')); entry = work.entry
        slots = read_json(work.root/'animation/humanoid.json')['bones']
        index = {n['path']: n['index'] for n in work.rig['nodes']}
        need(not any('/model_' in p for p in index), 'unsupported_base:imported')
        fit = skeleton.Fit(work.rig['nodes'], {s: index[p] for s, p in slots.items()}, model); chosen = kit.parts(model, decisions, shade.Shade(model, fit, decisions))
        own = fit.rest[len(fit.nodes):]; work.rig = dict(work.rig, nodes=fit.nodes+own); work.rig_ids.update(n['source_id'] for n in own)
        # The face pose the player starts every frame from; face.fit has the last word on it.
        by_id = {n['source_id']: n['index'] for n in fit.nodes if n.get('source_id')}
        for b in work.palette['face_base']:
            i = by_id[b['source_transform_id']]; new, old = fit.rest[i]['position'], fit.nodes[i]['position']
            b['position'] = {k: new[c]+float(fit.scale)*(b['position'][k]-old[c]) for c, k in enumerate('xyz')}
        faces = face.fit(work, model, fit); offered(work); clones, drawn, fronts = add_meshes(work, model, fit, chosen, faces); cutout.write(work, model, drawn); outline(work, drawn, fronts)
        frame = vulkan_outfit.extend((work.root/entry['vulkan_frame']['file']).read_bytes(), work.source, work.graph, work.palette, work.pack, work.rig,
                                     work.read_blob, work.put)
        gone = lambda mesh: not mesh.startswith('outfit:'+APPEARANCE+'/') and not mesh.startswith(KEPT)
        geometry = {p['id']: [g['mesh'] for g in p['geometry']] for p in work.graph['passes'] if 'geometry' in p}
        old = [a['id'] for a in work.pack['appearances'] if a['id'] != APPEARANCE]
        _, removed, _ = outfit_compose.remove_meshes(work.source, work.graph, work.palette, gone)
        frame = vulkan_outfit.drop_meshes(frame, gone, set(old), removed, geometry)
        names = {c: 'S_actor_'+character+'_'+c.split('/', 1)[1].split('_', 3)[3] for c in clones}
        for doc in (work.source['draws'], work.palette['meshes'], *(p.get('geometry', []) for p in work.graph['passes'])):
            for row in doc:row['mesh'] = names.get(row['mesh'], row['mesh'])
        for m in work.palette['meshes']:
            m.pop('appearances', None)
            # The seat is as high as she is.
            if m['mesh'].startswith('S_prop_'):
                for b in m['bones']:b['bindpose_row_major'] = [*times(b['bindpose_row_major'][:12], float(fit.scale)), *b['bindpose_row_major'][12:]]
        work.source.pop('texture_variants', None); work.palette['character'] = character
        work.pack.update(id=character, appearances=[dict(id='default', name=name)]); work.pack.pop('layers', None); work.pack.pop('source', None)
        tell('motions'); contacts = soles(model, fit, fit.carriers()); before = base_soles(read_json(work.root/'interaction/rig-profile.json'), fit)
        spheres = retold(work, character, model, fit, contacts, list(names.values())); cloth.write(work, model, fit); moved = move_clips(work, fit, before, contacts)
        frame = vulkan_outfit.rebody(frame, names, dict(nodes=fit.rest), work.palette, work.pack, contacts, spheres, moved, character, version, work.read_blob, work.put)
        frame = vulkan_outfit.prune(frame, work.source); work.place(entry['vulkan_frame']['file']).write_bytes(frame)
        entry.update(id=character, default_appearance='default')
        definition = dict(schema='endfield-character-definition', schema_version=1, id=character, version=version, display=dict(name={'zh-Hans': name}), aliases=[],
                          origin=dict(kind='model', base=base.id, author=model.info.author, version=model.info.version, license=model.info.license),
                          capabilities=[c for c in base.capabilities if c.startswith(('motion.', 'render.', 'persona.'))],
                          components=dict(persona=dict(card=dict(file='persona/card.json'), lore=dict(file='persona/lore.json')),
                                          render=dict(native_bundle=dict(file=work.native_name))))
        if (picture := model.info.thumbnail) is not None:
            shown = 'ui/head'+('.png' if picture.startswith(b'\x89PNG') else '.jpg'); work.place(shown).write_bytes(picture)
            definition['components']['ui'] = dict(head=dict(file=shown), portrait=dict(file=shown))
        for path, doc in ((work.source_name, work.source), (work.graph_name, work.graph), (work.palette_name, work.palette), (work.pack_name, work.pack),
                          (work.native_name, work.native), ('character.json', definition), ('persona/card.json', dict(card, name=name)),
                          ('persona/lore.json', dict(budget_tokens=0, entries=[]))):
            work.write(path, doc)
        tell('package'); entries = {n: p if (p := work.stage/n).is_file() else (work.root/n).read_bytes() for n in reached(work.root)}; container.write(out, entries)
    return dict(scale=round(float(fit.scale), 4), left_out=model.left_out, license=model.info.license,
                parts=[dict(name=p.name, kind=p.kind, material=model.materials[p.material].name, triangles=int(sum(m.sum() for _, m, _ in p.pieces))) for p in chosen],
                pieces=[dict(mesh=model.meshes[d.mesh].name, reason=d.reason) for d in decisions])
