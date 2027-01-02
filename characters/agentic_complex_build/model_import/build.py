"""Write a model as a character package of its own, from an installed game character whose shaders, light and motions it takes."""
from array import array
from concurrent.futures import ThreadPoolExecutor
import copy
import dataclasses
from pathlib import Path
import tempfile
import zlib

import numpy as np

from .. import clip_measure, eff_mod, import_outfit, keys_v2, outfit_compose, package_copy
from ..common import need
from ..garments import dress
from . import chains, clips, cloth, cutout, face, kit, parts, rigid, shade, skeleton, switches
from character_library import container, read_json
import package_format
import vulkan_frame

APPEARANCE = 'model'
EXPRESSIONS = 'animation/expression-availability.json'
# Rig axes -> the game's mesh axes: Z up, facing -Y.
MESH = np.array([[1., 0, 0], [0, 0, -1], [0, 1, 0]])
DROPPED = ('actor-cloth.json', 'animated-shader-properties.json', 'efmi-lod1-bones.json', 'weapon-presentations.json', 'weapon-visibility-events.json',
           'touch-reactions.json', 'mod-settings.json', 'hit-capsules.json', 'composites.json', 'stage.json', 'source-animator-parameters.json',
           'cloth-layers.json', 'effects.json', 'material-effects.json', 'face-shapes.json')
# The most spheres that stand for the model's own hair, cloth and props in its shadows; a game character has about 30 in all.
SPHERES = 24
# What darkens the floor under her: (from this bone, to that, metres of radius, share of the light it takes), of a game character's size.
SHADING = [(s+a, s+b, .07, k) for s in skeleton.SIDES for a, b, k in (('UpperLeg', 'LowerLeg', 1.), ('LowerLeg', 'Foot', .75), ('UpperArm', 'Hand', 1.))]
SHADING += [(s+'Foot', s+'Toes', .05, .75) for s in skeleton.SIDES]+[('hips', 'neck', .15, 1.), ('neck', 'head', .15, 1.)]
# Metres, as the player has it for a base that gives none.
STOOL = .5115
LENGTHS = {'locomotion.json': ('walk_loop_speed_mps', 'distance_to_cut_m', 'distance_m', 'full_walk_min_m', 'short_walk_min_m'),
           'directional-locomotion.json': ('travel', 'speed_mps', 'sole_height_range_m', 'minimum_move_m', 'minimum_route_m'),
           'affordance-uses.json': ('height_range', 'headroom', 'min_segment', 'seat_height'),
           'seat-anchors.json': ('pelvis', 'seat_height', 'seat_centre', 'foot_low', 'bbox_min', 'bbox_max')}
# The bounds, in metres, the player holds directional-locomotion.json's least walk to.
LEAST_MOVE = (.02, 1.)


def item(row):
    """Whether the palette's mesh is no part of the base's body but a thing its clips show: a seat, or what a hand holds. A part of
    the body that only some clips show hangs on many bones."""
    return bool(row.get('visible_with_clips')) and len(row['bones']) == 1 and not row['mesh'].startswith('outfit:')


class Copy(import_outfit.Copy):
    """A copy of the base that writes in its stage alone, though the base's documents name most of what is written."""

    def __init__(self, package):
        super().__init__(package)
        # A model takes no part in the base's material effects.
        outfit_compose.remove_draws(self.source, self.graph, lambda d: 'material_effect' in d)

    def place(self, name):
        need(container.name_ok(name), 'unsupported_base:entry_name:'+name); path = self.stage/name; path.parent.mkdir(parents=True, exist_ok=True); return path

    def write(self, name, value):self.place(name); super().write(name, value)


def times(value, factor):return [times(v, factor) for v in value] if isinstance(value, list) else value*factor


def scaled(value, keys, factor):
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
    own = [m for m in model.meshes if m.like is None]; p, n = (np.concatenate([getattr(m, a) for m in own]) for a in ('positions', 'normals'))
    _, first, place = np.unique(np.round(p, 5), axis=0, return_index=True, return_inverse=True); place = place.reshape(-1)
    group = 2*place+((n*n[first][place]).sum(1) < -.2); total = np.zeros((2*len(first), 3)); np.add.at(total, group, n); out = total[group]
    size = np.linalg.norm(out, axis=1, keepdims=True); out = np.where(size > 1e-6, out/np.maximum(size, 1e-6), n)
    out = iter(np.split(out, np.cumsum([len(m.positions) for m in own])[:-1])); made = []
    for m in model.meshes:
        if m.like is None:made.append(next(out)); continue
        # Where a copy has another shape its line turns with its normals.
        turned = made[m.like]+m.normals-model.meshes[m.like].normals; made.append(turned/np.maximum(np.linalg.norm(turned, axis=1, keepdims=True), 1e-9))
    return made


def strands(p, normal, tangent, head):
    crown = np.array([head[0], head[1]+.045, p[:, 2].max()-.02]); up = crown-p; far = np.linalg.norm(up, axis=1, keepdims=True)
    hang = np.clip((far-.16)/.12, 0, 1); up = up/np.maximum(far, 1e-6)*(1-hang)+np.array([0, 0, 1.])*hang
    root = up-normal*(up*normal).sum(1, keepdims=True); length = np.linalg.norm(root, axis=1, keepdims=True); ok = length[:, 0] > 1e-3
    root /= np.maximum(length, 1e-6); painted = np.cross(normal, tangent[:, :3])*tangent[:, 3:]; out = tangent.copy()
    out[ok] = np.concatenate([np.cross(root, normal), np.ones((len(p), 1))], 1)[ok]
    return out, float(abs((painted*root).sum(1))[ok].mean()) if ok.any() else 0.


def part_mesh(part, model, fit, bound, two_sided, smooth):
    """(the EffMesh of a kit part in the game's mesh space; textures to change for hair; the model's vertex, counted through its meshes, at each of
    its own; how many of its triangles come before the back sides it adds to sheets). bound: each mesh's (rig nodes, weights), four a vertex."""
    nodes = np.unique(np.concatenate([bound[i][0][np.unique(model.meshes[i].triangles[mask])].ravel() for i, mask, _ in part.pieces]))
    row = {int(n): i for i, n in enumerate(nodes)}; rows = [[], [], [], [], [], [], []]; fronts, backs, count = [], [], 0
    first = np.cumsum([0, *(len(m.positions) for m in model.meshes)])
    for index, mask, sheet in part.pieces:
        mesh = model.meshes[index]; used, local = np.unique(mesh.triangles[mask], return_inverse=True)
        position = fit.placed(mesh)[used]@MESH.T; normal = mesh.normals[used]@skeleton.RIG@MESH.T; outward = smooth[index][used]@skeleton.RIG@MESH.T
        uv = mesh.uvs[used]*[1, -1]+[0, 1]; joints = np.vectorize(row.get)(bound[index][0][used]); weights = bound[index][1][used]
        triangles = local.reshape(-1, 3)[:, ::-1]
        def add(at, columns, t, faces):
            for into, column in zip(rows, columns):into.append(column)
            faces.append(t+at); return at+len(columns[0])
        count = add(count, (position, normal, uv, joints, weights, outward, first[index]+used), triangles, fronts)
        if not two_sided and (back := sheet[mask]).any():
            behind, t = np.unique(triangles[back], return_inverse=True)
            count = add(count, (position[behind], -normal[behind], uv[behind], joints[behind], weights[behind], -outward[behind], first[index]+used[behind]), t.reshape(-1, 3)[:, ::-1], backs)
    position, normal, uv, joints, weights, outward, vertices = map(np.concatenate, rows); triangles = np.concatenate(fronts+backs); extra = {}
    tangent = tangents(position, normal, uv, triangles)
    # The game's own strand normals lie along the texture coordinates.
    if part.kind == 'hair' and not part.lent and not ((game := model.materials[part.material].game) and '_SplitNormalMap' in game.maps):
        tangent, along = strands(position, normal, tangent, MESH@fit.at['head'])
        if along < kit.ALONG_STRANDS:extra = kit.painted_hair()
    frame = np.stack([tangent[:, :3], np.cross(normal, tangent[:, :3])*tangent[:, 3:]], 1); outline = np.zeros((len(position), 4)); outline[:, :2] = np.einsum('nki,ni->nk', frame, outward)
    weights = np.rint(weights*65535).astype('<u2'); C = eff_mod.Channel
    channels = {0: C(0, 3, position.astype('<f4').tobytes()), 1: C(0, 3, normal.astype('<f4').tobytes()), 2: C(0, 4, tangent.astype('<f4').tobytes()),
                4: C(0, 2, uv.astype('<f4').tobytes()), 6: C(0, 4, outline.astype('<f4').tobytes()), 12: C(4, 4, weights.tobytes()), 13: C(6, 4, joints.astype('u1').tobytes())}
    paths = [fit.rest[n]['path'] for n in nodes]; paths = ['/'.join(p.split('/')[p.split('/').index('Root'):]) for p in paths]
    return eff_mod.EffMesh(len(position), channels, [array('I', triangles.astype('<u4').tobytes())], [zlib.crc32(p.encode()) for p in paths],
                           [bindpose(fit, n) for n in nodes], 0), extra, vertices, sum(map(len, fronts))


def bindpose(fit, node):
    turn = np.eye(4); turn[:3, :3] = MESH.T; return (np.linalg.inv(fit.bind[node])@turn).reshape(-1).tolist()


def held(nodes, weights):
    first = np.take_along_axis(nodes, weights.argmax(1)[:, None], 1); return np.where(weights > 0, nodes, first), weights


def split(chosen, model, bound):
    out = []
    for part in chosen:
        groups = [(np.sort(bound[i][0][model.meshes[i].triangles[mask]].reshape(-1, 12), 1), i, np.flatnonzero(mask), sheet) for i, mask, sheet in part.pieces]
        if len(np.unique(np.concatenate([g[0].ravel() for g in groups]))) <= kit.BONES:out.append(part); continue
        bins, pieces = [set()], [{}]
        for nodes, i, at, sheet in groups:
            sets, which, count = np.unique(nodes, axis=0, return_inverse=True, return_counts=True); order = at[np.argsort(which.reshape(-1), kind='stable')]; end = 0
            for row, n in zip(sets.tolist(), count.tolist()):
                if len(bins[-1].union(row)) > kit.BONES:bins.append(set()); pieces.append({})
                bins[-1].update(row); pieces[-1].setdefault(i, (sheet, []))[1].append(order[end:end+n]); end += n
        for k, p in enumerate(pieces):
            masks = [(i, np.zeros(len(model.meshes[i].triangles), bool), sheet) for i, (sheet, _) in p.items()]
            for (_, mask, _), (_, at) in zip(masks, p.values()):mask[np.concatenate(at)] = True
            out.append(dataclasses.replace(part, name=f'{part.name}_{k}', pieces=masks))
    return out


def add_meshes(work, model, fit, chosen, faces, conditions):
    """(the clones' names, [(part, its clone, the index file of its draws)], for each of these the triangles before its back sides, in
    order, the segments of what conditions draw, clone -> part_mesh()'s vertices). conditions: material -> its settings' values. faces: mesh index -> (rig nodes, weights) of the meshes the face bones move."""
    borrowed, smooth = kit.borrowed(work.source), smooth_normals(model); missing = {p.kind for p in chosen if p.lent is None}-set(borrowed); need(not missing, 'unsupported_base:no_'+'_'.join(sorted(missing)))
    def lent(p):return p.lent or borrowed[p.kind]
    meshes = dict.fromkeys(b[0] for b in (*borrowed.values(), *(p.lent for p in chosen if p.lent)))
    bound = {i: held(*faces[i] if i in faces else fit.bound(m)) for i, m in enumerate(model.meshes)}; ids = {n['source_id']: n['index'] for n in fit.nodes if n.get('source_id')}
    for m in work.palette['meshes']:
        if m['mesh'] not in meshes:continue
        for b in m['bones']:b['bindpose_row_major'] = bindpose(fit, ids[b['source_transform_id']])
    bones = import_outfit.rig_bones(work.rig); chosen = split(chosen, model, bound); clones, names, drawn, fronts, vertices = [], [], [], [], {}
    for mesh in meshes:
        mine = [p for p in chosen if lent(p)[0] == mesh and conditions.get(p.material) is not False]
        if not mine:continue
        built = [part_mesh(p, model, fit, bound, lent(p)[1], smooth) for p in mine]
        result = import_outfit.eff_geometry(mesh, [(p.name, g) for p, (g, *_) in zip(mine, built)], work.source, work.palette, work.read_blob, work.rig_ids, bones)
        slots = import_outfit.material_variants(work.source, mesh)
        for group, p, (_, extra, *_) in zip(result.replacement.groups, mine, built):
            group.textures = {(material, slot): t for slot, t in {**p.textures, **extra}.items() for material in slots.get(slot, {})}; group.condition = conditions.get(p.material) or None
        clones.append(outfit_compose.clone_mesh(work.source, work.graph, work.palette, work.pack, work.put, work.read_blob, mesh, [result.replacement], APPEARANCE))
        names.append(clones[-1]['new_mesh']); vertices[names[-1]] = np.concatenate([v for *_, v, _ in built]); drawn += [(p, names[-1], block) for p, block in zip(mine, clones[-1]['blocks'][0])]; fronts += [n for *_, n in built]
    work.pack['appearances'].append(dict(id=APPEARANCE, name=APPEARANCE, kind='imported', source=dict(format='model', folder=APPEARANCE, imported_at='')))
    return names, drawn, fronts, [s for c in clones for s in c['segments']], vertices


def outline(work, model, drawn, fronts, segments):
    """Leave the back sides out of the outlines: theirs, at the depth of what they go round, would cover the front. What she wears that the
    file gives no outline has none. Returns (mesh, block of its fronts alone) -> the block that is of."""
    plain = {(name, block) for part, name, block in drawn if part.kind in ('cloth', 'cut', 'emit', 'glass') and not model.materials[part.material].outlined}
    outfit_compose.remove_draws(work.source, work.graph, lambda d: d.get('pass_name') == 'CharacterOutline' and (d['mesh'], d['indices']['file']) in plain)
    made = {}
    for (_, name, block), n in zip(drawn, fronts):
        shorter = set()
        for d in work.source['draws']:
            if d['pass_name'] != 'CharacterOutline' or d['mesh'] != name or d['indices']['file'] != block or d['index_count'] == 3*n:continue
            d.update(indices=work.put(work.read_blob(d['indices'])[:3*n*d['index_component_bytes']], outfit_compose.entries(name)+'.fronts.idx%d' % (8*d['index_component_bytes'])), index_count=3*n)
            shorter.add(d['indices']['file'])
        segments += [dict(s, indices=file, count=3*n) for file in sorted(shorter) for s in segments if s['mesh'] == name and s['indices'] == block]
        made.update({(name, file): block for file in shorter})
    return made


def soles(fit, carriers):
    points = [], [], [], []
    for side in range(2):
        prefix = skeleton.SIDES[side]; feet = [fit.slots[prefix+s] for s in ('Foot', 'Toes')]; under = np.full(len(fit.rest), -1)
        for i, n in enumerate(fit.rest):under[i] = i if i in feet else under[n['parent']] if n['parent'] >= 0 else -1
        bones = under[carriers]; share = [(m.weights*(bones[m.joints] >= 0)).sum(1) for m in fit.drawn]; most = max(s.max() for s in share)
        def bare():
            """Skin that ends above her feet, or a point for one: the ground under the rig's foot and toes."""
            for k, node in enumerate(feet):points[2*side+k].append((node, fit.bind[node][:3, 3]*(1, 0, 1)))
        if most <= 0:bare(); continue
        # The foot's length from the vertices it holds most of, for a shoe's front may share its weight with the shin.
        on = [s > (.5 if most > .5 else .9*most) for s in share]; mine = np.concatenate([fit.placed(m)[k] for m, k in zip(fit.drawn, on)])
        strength = np.concatenate([s[k] for s, k in zip(share, on)]); toes = np.concatenate([(m.weights*(bones[m.joints] == feet[1])).sum(1)[k] for m, k in zip(fit.drawn, on)])
        low, high = mine[:, 2].min(), mine[:, 2].max()
        if high-low <= .01:bare(); continue
        for k, region in enumerate((mine[:, 2] <= low+.2*(high-low), mine[:, 2] >= high-.2*(high-low))):
            # Without a vertex of the region that is the foot's alone, those it holds most.
            top = strength[region].max(); region &= strength > (.9 if top > .9 else .9*top)
            region &= mine[:, 1] <= mine[region, 1].min()+.003; points[2*side+k].append((feet[int(np.median(toes[region]/strength[region]) > .5)], np.median(mine[region], 0)))
    out = []
    for [(node, p)] in points:out.append((node, (np.linalg.inv(fit.bind[node])@np.append(p, 1))[:3].tolist()))
    return out


def profile(doc, character, fit, contacts):
    doc = copy.deepcopy(doc); rest = skeleton.world(fit.rest); by_id = {n['source_id']: n['index'] for n in fit.nodes if n.get('source_id')}
    doc['character'] = character; doc['frame']['ground'] = 0.
    for b in doc['bones']:
        if b.get('rest_position') is not None:b['rest_position'] = rest[by_id[b['source_transform_id']]][:3, 3].tolist()
    def length(a, b):return float(np.linalg.norm(rest[fit.slots[a]][:3, 3]-rest[fit.slots[b]][:3, 3]))
    for k, side in enumerate(skeleton.SIDES):
        leg, foot = doc['legs'][side[0].upper()], fit.slots[side+'Foot']
        for key in ('heel_source', 'toe_source', 'ankle_height'):leg.pop(key, None)
        for key, skin, (node, point) in zip(('heel', 'toe_tip'), ('heel_skin', 'toe_skin'), contacts[2*k:2*k+2]):
            leg[key] = (np.linalg.inv(rest[foot])@rest[node]@np.append(point, 1))[:3].tolist(); leg[skin] = [dict(source_transform_id=fit.rest[node]['source_id'], position=list(point), weight=1.)]
        leg.update(thigh_length=length(side+'UpperLeg', side+'LowerLeg'), calf_length=length(side+'LowerLeg', side+'Foot'))
    doc.pop('provenance', None); return doc


def shadow_spheres(doc, fit):
    """The sphere records that bound her shadow and touch the ground: the base's on her body, then the largest of the model's own."""
    keep = fit.kept(copied=False); node = {n['source_id']: n['index'] for n in fit.nodes if n.get('source_id')}; out = []; factor = float(fit.scale)
    for s in doc['spheres']:
        if keep[node[s['source_transform_id']]]:out.append(dict(s, radius=s['radius']*factor, local_offset={k: v*factor for k, v in s['local_offset'].items()}))
    held = {}
    for m in fit.wardrobe:
        bone = np.take_along_axis(m.joints, m.weights.argmax(1)[:, None], 1)[:, 0]; p = fit.placed(m)
        for b in np.unique(bone):
            if fit.own.get(int(b), 0) >= len(fit.nodes):held.setdefault(int(b), []).append(p[bone == b])
    own = []
    for b, points in held.items():
        points = np.concatenate(points); middle = (points.min(0)+points.max(0))/2; own.append((float(np.linalg.norm(points-middle, axis=1).max()), fit.own[b], middle))
    for radius, i, middle in sorted(own, key=lambda r: (-r[0], r[1]))[:SPHERES]:
        # The bind matrix may hold a scale; the sphere's radius does not.
        place = np.linalg.solve(fit.bind[i], np.append(middle, 1))[:3]
        out.append(dict(source_transform_id=fit.rest[i]['source_id'], source_transform_path=fit.rest[i]['path'].split('/', 1)[1], radius=radius, local_offset=dict(zip('xyz', place.tolist()))))
    return [dict(s, index=k) for k, s in enumerate(out)]


def capsules(fit):
    """The capsule records that darken the floor under her on the character page."""
    out = []; factor = float(fit.scale)
    for start, end, radius, intensity in SHADING:
        if start not in fit.slots or end not in fit.slots:continue
        i = fit.slots[start]; a, b = fit.bind[i][:3, 3], fit.bind[fit.slots[end]][:3, 3]; local = np.linalg.inv(fit.bind[i])
        # Two joints at one place have no way between them.
        if np.linalg.norm(b-a) < 1e-6:continue
        middle, axis = local[:3, :3]@((a+b)/2)+local[:3, 3], local[:3, :3]@(b-a); axis = axis/np.linalg.norm(axis)
        out.append(dict(source_transform_id=fit.rest[i]['source_id'], source_transform_path=fit.rest[i]['path'].split('/', 1)[1], radius=radius*factor, height=float(np.linalg.norm(b-a)),
                        intensity=intensity, local_offset=dict(zip('xyz', middle.tolist())), local_axis=dict(zip('xyz', axis.tolist()))))
    return out


def offered(work):
    """Offer the expressions that move her face; one that is the base's plain face stays as the base has it."""
    doc = read_json(work.root/face.CONTROLS); poses = {p['name']: p['weights'] for p in doc['poses']}
    # Metres; a turn or a scale moves what lies 3 cm about its bone.
    far = {c['name']: max((np.linalg.norm([*b['position'].values()])+.03*(np.linalg.norm(np.radians([*b['rotation'].values()]))+np.linalg.norm([*b['scale'].values()])) for b in c['bones']), default=0) for c in doc['controls']}
    doc = read_json(work.root/EXPRESSIONS)
    for p in doc['poses']:
        weights = poses[p['name']]; plain = '_emotion_' in p['name'] and all('_normal_' in w['control'] for w in weights)
        p['adaptable'] = plain and p['adaptable'] or any(w['weight']*far[w['control']] > face.STILL for w in weights)
    work.write(EXPRESSIONS, doc)


def retold(work, character, fit, contacts, names):
    interaction = work.pack['interaction']; factor = float(fit.scale); interaction.pop('side_view', None)
    for section in (interaction, work.pack['animation']):section['data'] = [r for r in section['data'] if r['file'].rsplit('/', 1)[-1] not in DROPPED]
    for r in interaction['data']:
        base = r['file'].rsplit('/', 1)[-1]
        if not base.endswith('.json'):continue
        doc = read_json(work.root/r['file'])
        if base == 'affordance-uses.json':
            for use in doc['uses']:
                if use['surface'] == 'seat':use.setdefault('seat_height', STOOL)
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
    for r in work.pack['animation']['data']:
        if r['file'].endswith('.json') and 'character' in (doc := read_json(work.root/r['file'])):work.write(r['file'], dict(doc, character=character))
    lighting = read_json(work.root/work.entry['lighting']['file']); name = lighting['sphere_source']['file']
    doc = read_json(work.root/name); doc.update(spheres=shadow_spheres(doc, fit), capsules=capsules(fit)); work.write(name, doc)


def base_soles(doc, fit):
    out = []
    for side in skeleton.SIDES:
        leg, foot, toes = doc['legs'][side[0].upper()], fit.slots[side+'Foot'], fit.slots[side+'Toes']
        out += [(foot, leg['heel']), (toes, (np.linalg.inv(fit.old[toes])@fit.old[foot]@[*leg['toe_tip'], 1])[:3].tolist())]
    return out


def move_clips(work, fit, before, contacts):
    """Rewrite every clip's keys for the new body."""
    name = work.entry['actor_archive']['file']; manifest = read_json(work.root/name); keep = fit.kept(); done = {}
    # What a hand holds hangs on a node that is none of the body's and turns in the hand.
    hung = {b['source_transform_id'] for m in work.palette['meshes'] if item(m) for b in m['bones']}; keep[[n['index'] for n in fit.nodes if n.get('source_id') in hung]] = True
    for row in manifest['clips']:
        document = read_json(work.root/row['file']); entry = document['keys']['file']
        # A motion imported into the base has its curves beside its keys, all of one wrap.
        if curves := document.pop('curves', None):
            raw = (work.root/entry).read_bytes(); document['curve_wrap'] = [curves[0]['pre_wrap'], curves[0]['post_wrap']]; work.write(row['file'], document)
            if raw[:8] == keys_v2.MAGIC1:work.place(entry).write_bytes(keys_v2.encode(raw, dict(document, curves=curves)))
        wrap = clips.held(document.get('curve_wrap') or (0, 0))
        once, rows = done.setdefault(entry, (wrap, []))
        need(once == wrap, 'unsupported_base:curve_wrap:'+row['name'])
        if row['curve_count']:rows.append(row)
    entries = ((entry, (work.root/entry).read_bytes(), wrap) for entry, (wrap, _) in done.items())
    for entry, raw, count in clips.moved_batch(entries, fit, keep, before, contacts):
        work.place(entry).write_bytes(raw)
        for row in done[entry][1]:row['curve_count'] = count
    work.write(name, manifest); work.write(manifest['rig']['file'], dict(work.rig, nodes=fit.rest))


def defined(work, model, character, name, version, capabilities, bundle, voice=None, **origin):
    """The character.json of a model's package, her picture put into it."""
    definition = dict(schema='endfield-character-definition', schema_version=1, id=character, version=version, display=dict(name={'zh-Hans': name}), aliases=[],
                      origin=dict(kind='model', author=model.info.author, version=model.info.version, license=model.info.license, **origin), capabilities=capabilities,
                      components=dict(persona=dict(card=dict(file='persona/card.json'), lore=dict(file='persona/lore.json')), render=dict(native_bundle=dict(file=bundle))))
    if voice is not None:definition['components']['voice'] = voice
    if (picture := model.info.thumbnail) is not None:
        shown = 'ui/head'+('.png' if picture.startswith(b'\x89PNG') else '.jpg'); work.place(shown).write_bytes(picture)
        definition['components']['ui'] = dict(head=dict(file=shown), portrait=dict(file=shown))
    return definition


def report(model, scale, chosen, decisions):
    """What the import made of a model, for the one who asked."""
    return dict(scale=round(float(scale), 4), left_out=model.left_out, license=model.info.license,
                parts=[dict(name=p.name, kind=p.kind, material=model.materials[p.material].name, triangles=int(sum(m.sum() for _, m, _ in p.pieces))) for p in chosen],
                pieces=[dict(mesh=model.meshes[d.mesh].name, reason=d.reason) for d in decisions])


def write(base, model, character, name, card, out, version='1.0.0', had=(), lore=None, voice=None, worn=False, materials=False, garments=False, tell=lambda stage, part=0: None):
    """Write the package of `model` from the Package `base` to the file `out`; returns the report: what each piece was taken for, and why.
    had: switches.read()'s; lore: its lore file's content, None for none; voice: the voice component of `base` it speaks with; worn: it is a look of `base`, not a character of its own;
    materials: its pieces take the materials of `base`'s that are painted with the same textures; garments: her clothes can be pulled off, which
    the user confirmed her an adult for."""
    tell('textures'); chains.grow(model); decisions = parts.decide(model)
    with tempfile.TemporaryDirectory(prefix='model-import-') as folder:
        work = Copy(package_copy.overlay_stage(base, Path(folder)/'stage')); entry = work.entry
        slots = read_json(work.root/'animation/humanoid.json')['bones']
        index = {n['path']: n['index'] for n in work.rig['nodes']}
        need(not any('/model_' in p for p in index), 'unsupported_base:imported')
        ids = {n['source_id']: n['index'] for n in work.rig['nodes'] if n.get('source_id')}; face_nodes = [ids[b['source_transform_id']] for b in work.palette['face_base']]
        fit = skeleton.Fit(work.rig['nodes'], {s: index[p] for s, p in slots.items()}, model, face_nodes); shades = shade.Shade(model, fit, decisions); chosen, told = kit.parts(model, decisions, kit.borrowed(work.source))
        own = fit.rest[len(fit.nodes):]; work.rig = dict(work.rig, nodes=fit.nodes+own); work.rig_ids.update(n['source_id'] for n in own)
        # The pictures and her face have nothing of each other's.
        with ThreadPoolExecutor(1) as beside:painting = beside.submit(kit.paint, model, told, shades, work.source if materials else None, work.read_blob); faces = face.fit(work, model, fit)
        painting.result(); offered(work); settings, conditions, raises = switches.read(model, had)
        clones, drawn, fronts, segments, vertices = add_meshes(work, model, fit, chosen, faces, conditions); cutout.write(work, model, drawn); outlined = outline(work, model, drawn, fronts, segments)
        items = {m['mesh'] for m in work.palette['meshes'] if item(m)}
        outfit_compose.remove_meshes(work.source, work.graph, work.palette, lambda mesh: mesh not in items and not mesh.startswith(('outfit:'+APPEARANCE+'/', 'desktop-weather-')))
        names = {c: 'S_actor_'+character+'_'+c.split('/', 1)[1].split('_', 3)[3] for c in clones}
        for doc in (segments, work.source['draws'], work.palette['meshes'], *(p.get('geometry', []) for p in work.graph['passes'])):
            for row in doc:row['mesh'] = names.get(row['mesh'], row['mesh'])
        for m in work.palette['meshes']:
            m.pop('appearances', None)
            if m['mesh'] in items:
                for b in m['bones']:b['bindpose_row_major'] = [*times(b['bindpose_row_major'][:12], float(fit.scale)), *b['bindpose_row_major'][12:]]
        work.source.pop('texture_variants', None); work.source.pop('lower_meshes', None); work.palette['character'] = character
        work.pack.update(id=character, appearances=[dict(id='default', name=name)]); work.pack.pop('layers', None); work.pack.pop('source', None)
        tell('motions'); contacts = soles(fit, fit.carriers()); before = base_soles(read_json(work.root/'interaction/rig-profile.json'), fit)
        retold(work, character, fit, contacts, list(names.values()))
        if model.morphs:face.shapes(work, model, fit, {names[c]: v for c, v in vertices.items()}, MESH.T)
        switches.write(work, dict(id='default'), settings, segments, switches.grounded(model, fit, chosen, conditions, raises), garments); rigid.write(work, model, fit) if model.rigid else cloth.write(work, model, fit); move_clips(work, fit, before, contacts)
        body = clip_measure.Body(work.root); work.write(clip_measure.WALKS, clip_measure.stops(body, body.read(clip_measure.WALKS), anew=True))
        definition = defined(work, model, character, name, version, [c for c in base.capabilities if c.startswith(('motion.', 'render.', 'persona.'))], work.native_name, voice,
                             base=base.id, **(dict(worn_by=base.id) if worn else {}))
        _, frame = package_format.read_table((work.root/entry['vulkan_frame']['file']).read_bytes())
        programs = {n.rsplit('/', 1)[1][:-4]: n for b in frame['blobs'] if (n := package_format.text(frame['strings'], b['file'])).endswith('.spv')}
        import_outfit.mark_discarding(work.source, lambda program: (work.root/programs[program]).read_bytes() if program in programs else None)
        for path, doc in ((work.source_name, work.source), (work.graph_name, work.graph), (work.palette_name, work.palette), (work.pack_name, work.pack),
                          ('character.json', definition), ('persona/card.json', card), ('persona/lore.json', lore or dict(budget_tokens=0, entries=[]))):
            work.write(path, doc)
        tell('package'); work.place(entry['vulkan_frame']['file']).write_bytes(vulkan_frame.rebuild(work.root, entry, work.put))
        # The base's garments are of its own meshes.
        sewn = package_format.GARMENTS, package_format.GARMENTS[:-4]+'bin'
        for n in sewn:(work.stage/n).unlink(missing_ok=True)
        if garments:
            authored = {(name, block): model.materials[p.material].name for p, name, block in drawn}; authored.update({(name, file): authored[name, block] for (name, file), block in outlined.items()})
            model.left_out += dress(work.root, work.stage, {(names[name], block): said for (name, block), said in authored.items()}, lambda part:tell('package', .1+.8*part))
        files = package_format.package_files(work.root)
        if not (work.stage/sewn[0]).is_file():files -= {*sewn}
        container.write(out, {n: p if (p := work.stage/n).is_file() else (work.root/n).read_bytes() for n in files})
    return report(model, fit.scale, chosen, decisions)
