"""Clone one mesh into a new appearance with replaced bytes. Standard library, agentd and the package container only."""
import array
import copy
from dataclasses import dataclass, field, replace

from character import pack_rows
import container

MOD_SETTINGS = 'interaction/mod-settings.json'
# DXGI_FORMAT values of a DDS DX10 header -> the renderer's rd_format_name.
DXGI_FORMATS = {98: 'BC7_UNORM_BLOCK', 99: 'BC7_SRGB_BLOCK', 83: 'BC5_UNORM_BLOCK', 95: 'BC6H_UFLOAT_BLOCK',
                77: 'BC3_UNORM_BLOCK', 78: 'BC3_SRGB_BLOCK', 28: 'R8G8B8A8_UNORM', 29: 'R8G8B8A8_SRGB'}
# A draw's resources of its mesh rather than its material: the renderer writes one bone palette and one instance record a mesh.
MESH_RESOURCES = ('_VertexSkinMatrices', 'UnityInstancing_SRP_UnityPerDraw', 'UnityPerDraw')


@dataclass
class TextureBlob:
    data: bytes
    width: int
    height: int
    rd_format_name: str
    mips: list[dict]


@dataclass
class SegmentGroup:
    indices: bytes
    # 2 (u16) or 4 (u32).
    index_bytes: int
    # Keyed by resource name, or by (template material, resource name) for the draws of one material.
    textures: dict
    # An endfield-mod-settings/v1 condition under which the group is drawn; None draws it always.
    condition: dict[str, list[int]] | None = None
    # (first, count, condition) of each run of the group's indices drawn only under its condition.
    runs: list = field(default_factory=list)
    # Another template mesh whose scheduled draws draw the group in place of this mesh's (lend).
    draws: str | None = None
    # The template materials whose draws draw the group, None for all; and the passes that do not.
    materials: frozenset | None = None
    without: frozenset = frozenset()
    # Whether a group another mesh draws casts this mesh's shadow.
    casts: bool = False


@dataclass
class GeometryReplacement:
    mesh: str
    submesh: str | None
    vertex_count: int
    # Keyed by Unity source_channel; each in the template draw's format for that channel.
    channels: dict[int, bytes]
    groups: list[SegmentGroup]
    # {source_transform_id, bindpose_row_major} each; bone i of them is palette index len(template bones)+i in channel 13.
    extra_bones: list[dict] = field(default_factory=list)


def entries(name):
    return 'outfits/'+name.split(':', 1)[1]


def texture_entry(name, resource):
    return '%s/%s.tex' % (entries(name).rsplit('/', 1)[0], resource.get('texture', {}).get('name') or resource['names'][0])


def set_texture(name, resource, blob, put):
    # A slot the game leaves to a plain colour has no texture of its own.
    resource.update(put(blob.data, texture_entry(name, resource), resource if 'file' in resource else None))
    resource.setdefault('texture', {}).update(width=blob.width, height=blob.height, mip_count=len(blob.mips), rd_format_name=blob.rd_format_name, mips=copy.deepcopy(blob.mips))


def clone_draw(template, name, vertex_count, channels, indices, index_bytes, textures, put):
    """(the template draw with these bytes under mesh `name`, the category:set:binding slots of its replaced textures)."""
    new = copy.deepcopy(template); new['mesh'] = name; base = entries(name)
    new.update(vertex_count=vertex_count, index_count=len(indices)//index_bytes, index_component_bytes=index_bytes,
               indices=put(indices, '%s.indices.idx%d' % (base, 8*index_bytes), template['indices']))
    for attribute in new['attributes']:
        c = attribute['source_channel']
        attribute.update(put(channels[c], '%s.%s.bin' % (base, container.CHANNELS.get(c, 'channel%d' % c)), attribute))
    replaced = []
    for resource in new['resources']:
        hits = [k for n in resource['names'] for k in ((template.get('material'), n), n) if k in textures]
        if resource['category'] != 'separate_images' or not hits:continue
        set_texture(name, resource, textures[hits[0]], put)
        replaced.append(f"separate_images:{resource['set']}:{resource['binding']}")
    return new, replaced


def lent(record, own):
    return {**copy.deepcopy(own), **{k: record[k] for k in ('set', 'binding', 'reflected_type') if k in record}}


def lend(template, own, images=True):
    new = copy.deepcopy(template); theirs = {r['names'][0]: r for r in own['resources'] if r.get('file') and r['names']}
    slots = []
    for k, r in enumerate(new['resources']):
        mine = theirs.get(r['names'][0]) if r['names'] else None
        if mine is None or (r['names'][0] not in MESH_RESOURCES and not (images and r['category'] == mine['category'] == 'separate_images')):continue
        new['resources'][k] = lent(r, mine)
        if r['category'] == 'separate_images':slots.append(f"separate_images:{r['set']}:{r['binding']}")
    return new, slots


def copy_draw_keys(table, t, n, skip=()):
    own = f'draw:{t}:'
    for key, value in list(table.items()):
        if key.startswith(own) and key[len(own):] not in skip:table[f'draw:{n}:'+key[len(own):]] = copy.deepcopy(value)


def frame_order(source, i):
    """The full-frame order the character build schedules: PreGBuffer, then the rest, each by queue, outlines last."""
    d = source['draws'][i]
    if d['pass_name'] == 'PreGBuffer':return (0, d['queue'], False, i)
    return (1, d['queue'], d['pass_name'] == 'CharacterOutline', i)


def schedule_draw(source, schedule, n):
    schedule['draws'].insert(sum(frame_order(source, i) < frame_order(source, n) for i in schedule['draws']), n)


def shift_indices(raw, width, offset, vertex_count):
    out = array.array('H' if width == 2 and vertex_count <= 0xFFFF else 'I', [i+offset for i in memoryview(raw).cast('H' if width == 2 else 'I')])
    return out.tobytes(), out.itemsize


def turned(raw, width, n):
    """The triangles of `raw` in their n-th other order: each one's corners turn once all its starts are used."""
    size = 3*width; count = len(raw)//size or 1; first, turn = n%count, n//count*width
    return b''.join(raw[i*size+turn:(i+1)*size]+raw[i*size:i*size+turn] for i in [*range(first, count), *range(first)])+raw[count*size:]


def own_blocks(groups):
    """`groups`, those drawn under a condition each with indices no other has: a condition belongs to an index block."""
    out, seen = [], {}
    for g in groups:
        n = seen[g.indices] = seen.get(g.indices, -1)+1
        out.append(replace(g, indices=turned(g.indices, g.index_bytes, n)) if n and g.condition is not None else g)
    return out


def grow_skin(resources, bones, extra, put, read_blob, name):
    """A `_VertexSkinMatrices` record is a 48-byte header row, then one or two rows a bone."""
    for r in resources:
        if not extra or '_VertexSkinMatrices' not in r['names'] or not r.get('file'):continue
        size = len(read_blob(r))
        per, left = divmod(size//48-1, bones)
        if size % 48 or left or per not in (1, 2):raise ValueError('skin_matrices_layout')
        # The host writes every row each frame, so only the size counts.
        r.update(put(bytes(48*(1+per*(bones+extra))), entries(name)+'.VertexSkinMatrices.bin'))


def remap_bones(raw, remap):
    ids = array.array('I'); ids.frombytes(raw)
    return array.array('I', [remap.get(i, i) for i in ids]).tobytes()


def clone_mesh(source, graph, palette, pack, put, read_blob, mesh, replacements, appearance_id, textures={}, hidden=frozenset()):
    """Add `mesh`'s clone `outfit:<appearance_id>/<mesh>`, without the template's index blocks `hidden`; the caller lists the
    appearance in `pack` after its last clone.

    The clone holds the vertices of `replacements` (one a submesh) one after another, then the template's when a draw is left that
    none of them replaces. The result's `blocks` holds, per replacement, the indices entry of each group's draws."""
    draws, replacements = source['draws'], [replace(r, groups=own_blocks(r.groups)) for r in replacements]
    templates = [i for i, d in enumerate(draws) if d['mesh'] == mesh and 'material_effect' not in d]
    submeshes = [r.submesh for r in replacements]
    if len(set(submeshes)) < len(submeshes) or (None in submeshes and len(submeshes) > 1):raise ValueError('duplicate_submesh')
    def owner(d):return next((k for k, r in enumerate(replacements) if r.submesh is None or d['indices']['file'] == r.submesh), None)
    [entry] = [m for m in palette['meshes'] if m['mesh'] == mesh]
    bones = len(entry['bones'])
    extra, index, remaps = [], {}, []
    for r in replacements:
        remap = {}
        for j, b in enumerate(r.extra_bones):
            sid = b['source_transform_id']
            if sid not in index:index[sid] = len(extra); extra.append(b)
            if index[sid] != j:remap[bones+j] = bones+index[sid]
        remaps.append(remap)
    name = 'outfit:'+appearance_id+'/'+mesh
    offsets, mod_vertices = [], 0
    for r in replacements:offsets.append(mod_vertices); mod_vertices += r.vertex_count
    left = next((draws[t] for t in templates if owner(draws[t]) is None), None)
    total = mod_vertices+(left['vertex_count'] if left else 0)
    own_channels = {a['source_channel']: a for t in templates for a in draws[t]['attributes']}
    channels = {}
    for c in replacements[0].channels if replacements else own_channels:
        raws = [remap_bones(r.channels[c], m) if c == 13 and m else r.channels[c] for r, m in zip(replacements, remaps)]
        channels[c] = b''.join(raws+([read_blob(own_channels[c])] if left else []))
    shifted = {}
    def shift(key, raw, width, offset):
        if offset == 0:return raw, width
        if key not in shifted:shifted[key] = shift_indices(raw, width, offset, total)
        return shifted[key]
    def draws_with(g, d):return (g.materials is None or d['material'] in g.materials) and d['pass_name'] not in g.without
    def parts(d, first=False):
        """What the clone draws in place of draw `d`; first: `d` is the first shadow caster of its replacement, which also casts for the
        groups that another mesh draws."""
        k = owner(d)
        if k is not None:
            # A borrowed group's textures are those of the borrowed material.
            return [(*shift((k, i), g.indices, g.index_bytes, offsets[k]), g.textures if g.draws is None else {n[-1] if isinstance(n, tuple) else n: b for n, b in g.textures.items()},
                     g.condition, g.runs, (k, i)) for i, g in enumerate(replacements[k].groups) if (draws_with(g, d) if g.draws is None else first and g.casts)]
        key = d['indices']['file']
        if key in hidden:return []
        if key not in shifted:
            raw = read_blob(d['indices'])
            shifted[key] = shift_indices(raw, d['index_component_bytes'], mod_vertices, total) if mod_vertices else (raw, d['index_component_bytes'])
        return [(*shifted[key], textures, None, (), None)]
    clones = [(t, *clone_draw(draws[t], name, total, channels, *part[:3], put), *part[3:], None) for t in templates for part in parts(draws[t])]
    scheduled = {i for p in graph['passes'] for i in p.get('draws', [])}
    for k, r in enumerate(replacements):
        own = [t for t in templates if owner(draws[t]) == k]
        for i, g in enumerate(r.groups):
            for t in [t for t, d in enumerate(draws) if g.draws is not None and d['mesh'] == g.draws and 'material_effect' not in d and t in scheduled and draws_with(g, d)]:
                lender = next((o for o in own if draws[o]['pass_name'] == draws[t]['pass_name']), own[0])
                template, slots = lend(draws[t], draws[lender], g.materials is None)
                new, replaced = clone_draw(template, name, total, channels, *shift((k, i), g.indices, g.index_bytes, offsets[k]), g.textures, put)
                clones.append((t, new, replaced+slots, g.condition, g.runs, (k, i), lender))
    casters = []
    for p in graph['passes']:
        seen = {None}
        for e in [e for e in p.get('geometry', []) if e['mesh'] == mesh and 'source_draw' not in e]:
            first = owner(e) not in seen; seen.add(owner(e))
            for indices, width, bound, *_ in parts(e, first):
                new, _ = clone_draw(e, name, total, channels, indices, width, bound, put)
                grow_skin(new['resources'], bones, len(extra), put, read_blob, name); casters.append((p, new))
    added, segments, blocks = [], [], {}
    for t, new, replaced, condition, runs, group, lender in clones:
        grow_skin(new['resources'], bones, len(extra), put, read_blob, name)
        n = len(draws); draws.append(new); added.append(n)
        block = new['indices']['file']
        if group is not None:blocks[group] = block
        if block not in {s['indices'] for s in segments}:
            if condition is not None:
                segments.append(dict(mesh=name, indices=block, first=0, count=new['index_count'], visible_when=copy.deepcopy(condition)))
            segments += [dict(mesh=name, indices=block, first=f, count=c, visible_when=copy.deepcopy(w)) for f, c, w in runs]
        for schedule in graph['passes']:
            if t not in schedule.get('draws', []):continue
            schedule_draw(source, schedule, n)
            # A replaced slot gets no binding, so the draw samples its own new blob.
            copy_draw_keys(schedule.get('texture_bindings', {}), t, n, replaced)
            copy_draw_keys(schedule.get('sampler_overrides', {}), t, n)
        copy_draw_keys(graph['sampler_overrides'], t, n)
        inputs = graph['frame_inputs']
        if t in inputs['visible_draws']:inputs['visible_draws'].append(n)
        for key in ('state_overrides', 'overrides'):
            copies = [dict(copy.deepcopy(o), draw_index=n) for o in inputs[key] if o['draw_index'] == t]
            if key == 'overrides' and lender is not None:
                slots = {r['names'][0]: r for r in new['resources'] if r['names'] and r['names'][0] in MESH_RESOURCES}
                copies = [o for o in copies if not set(o['resource']['names'][:1]) & set(MESH_RESOURCES)]+[
                    dict(copy.deepcopy(o), draw_index=n, resource=lent(slots[o['resource']['names'][0]], o['resource'])) for o in inputs[key]
                    if o['draw_index'] == lender and set(o['resource']['names'][:1]) & set(slots)]
            if key == 'overrides':grow_skin([o['resource'] for o in copies], bones, len(extra), put, read_blob, name)
            inputs[key] += copies
    atlas = {}
    for p, new in casters:
        atlas.setdefault(p['id'], []).append(len(p['geometry'])); p['geometry'].append(new)
    palette['meshes'].append(dict(copy.deepcopy(entry), mesh=name, appearances=[appearance_id],
                                  bones=copy.deepcopy(entry['bones'])+copy.deepcopy(extra)))
    if entry.get('appearances') is None:entry['appearances'] = [a['id'] for a in pack['appearances']]
    return dict(mesh=mesh, new_mesh=name, draws=added, atlas=atlas, bones={b['source_transform_id']: bones+i for i, b in enumerate(extra)},
                segments=segments, blocks=[[blocks[k, i] for i in range(len(r.groups))] for k, r in enumerate(replacements)])


# A draw with `material_effect` stands in for its mesh's others while an effect runs on her material, with a shadow caster that names it as
# `source_draw`. An outfit's meshes have none: what replaces the mesh never takes part in the effect.
def rekey_draws(table, index):
    out = {}
    for key, value in table.items():
        if not key.startswith('draw:'):out[key] = value; continue
        i, rest = key[len('draw:'):].split(':', 1)
        if int(i) in index:out[f'draw:{index[int(i)]}:'+rest] = value
    return out


def remove_draws(source, graph, gone):
    """Delete the draws and shadow casters `gone` accepts, renumbering every draw index left."""
    index = {i: n for n, i in enumerate(i for i, d in enumerate(source['draws']) if not gone(d))}
    source['draws'] = [d for i, d in enumerate(source['draws']) if i in index]
    for schedule in graph['passes']:
        if 'draws' in schedule:schedule['draws'] = [index[i] for i in schedule['draws'] if i in index]
        if 'geometry' in schedule:
            left = [e for e in schedule['geometry'] if not gone(e) and ('source_draw' not in e or e['source_draw'] in index)]
            schedule['geometry'] = [dict(e, source_draw=index[e['source_draw']]) if 'source_draw' in e else e for e in left]
        for field in ('texture_bindings', 'sampler_overrides'):
            if field in schedule:schedule[field] = rekey_draws(schedule[field], index)
    graph['sampler_overrides'] = rekey_draws(graph['sampler_overrides'], index)
    inputs = graph['frame_inputs']
    inputs['visible_draws'] = [index[i] for i in inputs['visible_draws'] if i in index]
    for field in ('state_overrides', 'overrides'):
        inputs[field] = [dict(o, draw_index=index[o['draw_index']]) for o in inputs[field] if o['draw_index'] in index]


def without_effects(source, graph):
    """(source, graph) to read an outfit's templates from: without the draws of material effects, so with draw numbers of their own. They share the
    rest with the documents, which stay as they are."""
    source, graph = dict(source), dict(graph, passes=[dict(p) for p in graph['passes']], frame_inputs=dict(graph['frame_inputs']))
    remove_draws(source, graph, lambda d: 'material_effect' in d)
    return source, graph


def remove_meshes(source, graph, palette, gone):
    remove_draws(source, graph, lambda d: gone(d['mesh']))
    palette['meshes'] = [m for m in palette['meshes'] if not gone(m['mesh'])]


def remove_appearance(source, graph, palette, pack, appearance_id, mod_settings):
    """Whether `mod_settings` lost its last appearance: the caller then deletes that file."""
    kinds = {a['id']: a.get('kind') for a in pack['appearances']}
    # Character.m requires the current appearance id to be listed, and `default` is the fallback.
    if appearance_id == 'default' or kinds.get(appearance_id) != 'imported':raise ValueError('not_imported')
    prefix = 'outfit:'+appearance_id+'/'
    remove_meshes(source, graph, palette, lambda mesh: mesh.startswith(prefix))
    pack['appearances'] = [a for a in pack['appearances'] if a['id'] != appearance_id]
    everyone = [a['id'] for a in pack['appearances']]
    for entry in palette['meshes']:
        if entry.get('appearances') is None:continue
        left_out = appearance_id not in entry['appearances']
        entry['appearances'] = [a for a in entry['appearances'] if a != appearance_id]
        # A template or a mesh it hid that now lists every appearance is shown in all, which an absent list means.
        if left_out and entry['appearances'] == everyone:del entry['appearances']
    if 'texture_variants' in source:
        source['texture_variants'] = [v for v in source['texture_variants'] if not v['mesh'].startswith(prefix)]
        if not source['texture_variants']:del source['texture_variants']
    if mod_settings is None:return False
    mod_settings['appearances'].pop(appearance_id, None)
    if mod_settings['appearances']:return False
    pack['interaction']['data'] = [dict(file=x) for x in pack_rows.names(pack, 'interaction') if x != MOD_SETTINGS]
    return True


def last(path):return path.rsplit('/', 1)[-1]


def remove_chains(rig, cloth, appearance_id):
    """Take the chains outfit_cloth hung for an appearance out of the rig and the cloth document; whether there were any."""
    gone = [n['index'] for n in rig['nodes'] if (n.get('source_id') or '').startswith(f'outfit:{appearance_id}/')]
    if not gone:return False
    names = {last(rig['nodes'][i]['path']) for i in gone}
    rig['nodes'] = renumbered([n for n in rig['nodes'] if n['index'] not in set(gone)], {})
    cloth['teams'] = [t for t in cloth['teams'] if names.isdisjoint(t['rootBones'])]
    kept = [i for i, c in enumerate(cloth['colliders']) if not c['name'].startswith(f'outfit:{appearance_id}/')]; at = {i: n for n, i in enumerate(kept)}
    cloth['colliders'] = [cloth['colliders'][i] for i in kept]
    for t in cloth['teams']:t['collider']['colliders'] = [at[i] for i in t['collider']['colliders']]
    for key, rows, bone in (('ribbonDrivers', 'drivenSetups', 'driven'), ('attachmentRebinds', 'chain', 'bone')):
        if key in cloth:cloth[key] = [r for r in cloth[key] if not r.get(rows) or r[rows][0][bone] not in names]
    return True


def renumbered(nodes, parents):
    """The nodes with the index each has in the list; one's parent is by its old index, or by its new one in `parents`."""
    at = {n['index']: i for i, n in enumerate(nodes)} | parents
    return [dict(n, index=i, parent=at.get(n['parent'], -1), **({'gltf_node_index': i} if n['gltf_node_index'] == n['index'] else {})) for i, n in enumerate(nodes)]


def graft_chains(rig, cloth, old_rig, old_cloth, appearance_id):
    """Add the chains of an appearance of the old documents, the inverse of remove_chains; whether there were any."""
    mine = [n for n in old_rig['nodes'] if (n.get('source_id') or '').startswith(f'outfit:{appearance_id}/')]
    if not mine:return False
    if cloth is None:raise ValueError('template_missing:cloth')
    at = {n['path']: n['index'] for n in rig['nodes']}; index = {}
    for n in mine:
        parent = index.get(n['parent'], at.get(old_rig['nodes'][n['parent']]['path']))
        if parent is None:raise ValueError('template_missing:'+old_rig['nodes'][n['parent']]['path'])
        index[n['index']] = i = len(rig['nodes']); rig['nodes'].append(dict(n, index=i, parent=parent, gltf_node_index=i))
    names, moved = {last(n['path']) for n in mine}, {}
    for i, c in enumerate(old_cloth['colliders']):
        if c['name'].startswith(f'outfit:{appearance_id}/'):moved[i] = len(cloth['colliders']); cloth['colliders'].append(copy.deepcopy(c))
    for t in old_cloth['teams']:
        if not names.isdisjoint(t['rootBones']):cloth['teams'].append(dict(copy.deepcopy(t), collider=dict(t['collider'], colliders=[moved[i] for i in t['collider']['colliders']])))
    for key, rows, bone in (('ribbonDrivers', 'drivenSetups', 'driven'), ('attachmentRebinds', 'chain', 'bone')):
        cloth.setdefault(key, []).extend(copy.deepcopy(r) for r in old_cloth.get(key, []) if r.get(rows) and r[rows][0][bone] in names)
    return True


def graft_appearance(source, graph, palette, pack, old, appearance_id, mod_settings, old_settings):
    """Add imported `appearance_id` of the documents `old` (source, graph, palette, pack), the inverse of remove_appearance; returns
    the settings table to write, None without one. The caller copies the entries the added documents name."""
    old_source, old_graph, old_palette, old_pack = old
    if appearance_id in {a['id'] for a in pack['appearances']}:raise ValueError('duplicate_appearance')
    prefix = 'outfit:'+appearance_id+'/'
    old_meshes, meshes = {m['mesh']: m for m in old_palette['meshes']}, {m['mesh']: m for m in palette['meshes']}
    clones = [m for m in old_palette['meshes'] if m['mesh'].startswith(prefix)]
    hidden = [m['mesh'] for m in old_palette['meshes'] if not m['mesh'].startswith('outfit:') and m.get('appearances') is not None
              and appearance_id not in m['appearances'] and 'default' in m['appearances']]
    def bare(entry):return {k: v for k, v in entry.items() if k != 'appearances'}
    def draw_keys(table, index):return rekey_draws({k: v for k, v in table.items() if k.startswith('draw:')}, index)
    def own(source, graph, mesh):
        """The mesh's draws but those of effects, their samplers, and pass -> its draws, their textures and samplers, and its shadow casters."""
        index = {i: n for n, i in enumerate(i for i, d in enumerate(source['draws']) if d['mesh'] == mesh and 'material_effect' not in d)}
        passes = {p['id']: ([index[i] for i in p.get('draws', []) if i in index], *(draw_keys(p.get(f, {}), index) for f in ('texture_bindings', 'sampler_overrides')),
                            [e for e in p.get('geometry', []) if e['mesh'] == mesh and 'source_draw' not in e]) for p in graph['passes']}
        return [source['draws'][i] for i in index], draw_keys(graph['sampler_overrides'], index), {k: v for k, v in passes.items() if any(v)}
    for mesh in [m['mesh'][len(prefix):] for m in clones]+hidden:
        if mesh not in meshes or mesh not in old_meshes:raise ValueError('template_missing:'+mesh)
        if bare(meshes[mesh]) != bare(old_meshes[mesh]) or own(source, graph, mesh) != own(old_source, old_graph, mesh):raise ValueError('template_changed:'+mesh)
    moved = [i for i, d in enumerate(old_source['draws']) if d['mesh'].startswith(prefix)]
    index = {i: len(source['draws'])+k for k, i in enumerate(moved)}
    passes = {p['id']: p for p in graph['passes']}
    for p in old_graph['passes']:
        entries = [e for e in p.get('geometry', []) if e['mesh'].startswith(prefix)]
        if any(i in index for i in p.get('draws', [])) or entries or any(draw_keys(p.get(f, {}), index) for f in ('texture_bindings', 'sampler_overrides')):
            if p['id'] not in passes:raise ValueError('pass_missing:'+p['id'])
    source['draws'] += [copy.deepcopy(old_source['draws'][i]) for i in moved]
    for p in old_graph['passes']:
        if p['id'] not in passes:continue
        schedule = passes[p['id']]
        for n in [index[i] for i in p.get('draws', []) if i in index]:
            schedule_draw(source, schedule, n)
        for field in ('texture_bindings', 'sampler_overrides'):
            if keys := draw_keys(p.get(field, {}), index):schedule.setdefault(field, {}).update(copy.deepcopy(keys))
        entries = [copy.deepcopy(e) for e in p.get('geometry', []) if e['mesh'].startswith(prefix)]
        if entries:schedule['geometry'] += entries
    graph['sampler_overrides'].update(copy.deepcopy(draw_keys(old_graph['sampler_overrides'], index)))
    inputs, old_inputs = graph['frame_inputs'], old_graph['frame_inputs']
    inputs['visible_draws'] += [index[i] for i in old_inputs['visible_draws'] if i in index]
    for field in ('state_overrides', 'overrides'):
        inputs[field] += [dict(copy.deepcopy(o), draw_index=index[o['draw_index']]) for o in old_inputs[field] if o['draw_index'] in index]
    everyone = [a['id'] for a in pack['appearances']]
    for entry in palette['meshes']:
        if entry['mesh'].startswith('outfit:'):continue
        before = old_meshes.get(entry['mesh'])
        # A mesh `old` lacks is shown in the appearance where the default appearance shows it, as an import does.
        if before is None:shown = entry.get('appearances') is None or 'default' in entry['appearances']
        else:shown = before.get('appearances') is None or appearance_id in before['appearances']
        if shown and entry.get('appearances') is not None and appearance_id not in entry['appearances']:entry['appearances'].append(appearance_id)
        if not shown and entry.get('appearances') is None:entry['appearances'] = list(everyone)
    palette['meshes'] += copy.deepcopy(clones)
    pack['appearances'].append(copy.deepcopy(next(a for a in old_pack['appearances'] if a['id'] == appearance_id)))
    variants = [copy.deepcopy(v) for v in old_source.get('texture_variants', []) if v['mesh'].startswith(prefix)]
    if variants:source['texture_variants'] = source.get('texture_variants', [])+variants
    entry = (old_settings or {}).get('appearances', {}).get(appearance_id)
    if entry is not None:
        if mod_settings is None:
            mod_settings = dict(schema=old_settings['schema'], appearances={})
            pack['interaction']['data'].append(dict(file=MOD_SETTINGS))
        mod_settings['appearances'][appearance_id] = copy.deepcopy(entry)
    return mod_settings
