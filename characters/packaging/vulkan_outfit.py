"""Carry an imported appearance into the Windows frame table (vulkan/frame.bin, package_format.py) without rebuilding it.

An outfit import (agentic_complex_build/import_outfit.py) adds `outfit:<appearance>/<mesh>` clones of palette meshes, each draw
a copy of one of its template's draws with other vertex, index and texture blobs, and the switches' texture variants. Every
program, state and sampler they draw with is already in the table, so this copies the template's records instead of reading
the game's SPIR-V again: a clone's draw takes the template draw's programs, layout, states and samplers, and its own vertex
buffers, indices, textures and dynamic address defaults; its palette mesh gets a mesh record and bone records, the new
appearance an appearance record, and every mesh's appearance gate follows the palette. Each variant texture gets a Texture
row, found by its blob's file, the variant's entry. drop takes an imported appearance out again; prune then drops the texture
rows and blobs nothing uses.

A blob record names a package entry holding its bytes as they are: the entry a manifest or graph reference names, or one that
put(raw, name) stores for bytes no reference holds (an appearance gate, a uniform block cut to its size).
"""
import struct

import package_format as fmt
from package_format import text, write_table

E, NONE = fmt.ENUMS, fmt.NONE
INDEX_FORMAT = {2: 57, 4: 42}
# DXGI values of the texture encodings an outfit can carry (windows_package.py FORMATS).
TEXTURE_FORMAT = {'BC1_RGB_UNORM_BLOCK': 71, 'BC1_RGBA_UNORM_BLOCK': 71, 'BC1_RGB_SRGB_BLOCK': 72, 'BC1_RGBA_SRGB_BLOCK': 72, 'BC3_UNORM_BLOCK': 77,
                  'BC3_SRGB_BLOCK': 78, 'BC4_UNORM_BLOCK': 80, 'BC5_UNORM_BLOCK': 83, 'BC6H_UFLOAT_BLOCK': 95, 'BC6H_SFLOAT_BLOCK': 96, 'BC7_UNORM_BLOCK': 98,
                  'BC7_SRGB_BLOCK': 99, 'R8G8B8A8_UNORM': 28, 'R8G8B8A8_SRGB': 29, 'B8G8R8A8_UNORM': 87, 'R8_UNORM': 61, 'R8G8_UNORM': 49}
BLOCK_BYTES = {71: 8, 72: 8, 80: 8, 77: 16, 78: 16, 83: 16, 95: 16, 96: 16, 98: 16, 99: 16}
PIXEL_BYTES = {28: 4, 29: 4, 87: 4, 61: 1, 49: 2}
# Comparisons, in the frame table's states as in a draw's native one.
EQUAL, NOT_EQUAL = 3, 6


class Failure(ValueError):pass


def need(ok, message):
    if not ok:raise Failure('vulkan_outfit: '+message)


def rkey(r):return '%s:%s:%s' % (r.get('category'), r.get('set'), r.get('binding'))


def read_table(data):
    try:return fmt.read_table(data)
    except ValueError as e:raise Failure('vulkan_outfit: '+str(e)) from None


def texture_rows(spec, data):
    """(dimension, faces, subresources) of a 2D texture as windows_package.texture_layout lays it out."""
    name = spec.get('rd_format_name'); need(name in TEXTURE_FORMAT, 'texture encoding %s is not one an outfit carries' % name)
    need(spec.get('dimension') in (None, '2D') and (spec.get('depth') or 1) == 1 and spec.get('face_count') in (None, 1), 'outfit texture is not 2D')
    dxgi = TEXTURE_FORMAT[name]; w, h, mips = spec['width'], spec['height'], spec['mip_count']
    need(0 < w <= 16384 and 0 < h <= 16384 and 0 < mips <= max(w, h).bit_length(), 'invalid texture dimensions/mips')
    bw, bb = (4, BLOCK_BYTES[dxgi]) if dxgi in BLOCK_BYTES else (1, PIXEL_BYTES[dxgi])
    out, offset = [], 0
    for level in range(mips):
        mw, mh = max(1, w >> level), max(1, h >> level)
        row = (mw+bw-1)//bw*bb; count = row*((mh+bw-1)//bw)
        out.append(dict(offset=offset, row_pitch=row, slice_pitch=count, byte_count=count)); offset += count
    need(offset == len(data), 'texture payload is not its mip chain')
    return dxgi, out


def blob_names(data):
    """The entry name of each blob record of frame table `data`."""
    _, t = read_table(data)
    return {text(t['strings'], b['file']) for b in t['blobs']}


class Table:
    def __init__(self, data, read, put):
        """read(ref) returns the bytes of the entry a reference {file} names; put(raw, name) stores bytes no entry holds and
        returns their reference."""
        self.header, self.t = fmt.read_table(data); self.read, self.put = read, put
        self.string_index = {}; at = 0; s = self.t['strings']
        while at < len(s):
            end = s.index(b'\0', at); self.string_index.setdefault(s[at:end].decode(), at); at = end+1
        self.blob_index = {}
        for i, b in enumerate(self.t['blobs']):self.blob_index.setdefault(self.text(b['file']), i)
        self.texture_index = {}
        for i, x in enumerate(self.t['textures']):self.texture_index.setdefault((x['blob'], x['format'], x['width'], x['height'], x['mip_count']), i)

    def text(self, offset):return text(self.t['strings'], offset)

    def string(self, value):
        if value is None:return NONE
        if value not in self.string_index:self.string_index[value] = len(self.t['strings']); self.t['strings'] += value.encode()+b'\0'
        return self.string_index[value]

    def add(self, table, record):self.t[table].append(record); return len(self.t[table])-1

    def blob(self, data, name):
        """The blob record of the entry `name`, which holds `data`."""
        if name not in self.blob_index:self.blob_index[name] = self.add('blobs', dict(size=len(data), file=self.string(name)))
        return self.blob_index[name]

    def new_blob(self, data, name):
        """The blob record of `data`, which no reference names: put stores it as `name` or a name like it."""
        return self.blob(data, self.put(data, name)['file'])

    def blob_file(self, index):return self.text(self.t['blobs'][index]['file'])

    def texture(self, resource):
        """A Texture row for a source image resource, shared with a row of the same blob and format."""
        spec, data = resource['texture'], self.read(resource)
        dxgi, subresources = texture_rows(spec, data); blob = self.blob(data, resource['file'])
        key = (blob, dxgi, spec['width'], spec['height'], spec['mip_count'])
        if key not in self.texture_index:
            first = len(self.t['subresources'])
            for s in subresources:self.add('subresources', s)
            self.texture_index[key] = self.add('textures', dict(name=self.string(spec.get('name')), dimension=E['TextureDimension']['2D'], width=spec['width'],
                                                                height=spec['height'], depth=1, mip_count=spec['mip_count'], array_size=1, format=dxgi,
                                                                misc_flags=0, blob=blob, first_subresource=first, subresource_count=len(subresources)))
        return self.texture_index[key]


def clone_draw(t, draw, index, old, new, overrides, mesh):
    """A copy of frame table draw `draw` (drawing geometry `old`) that draws geometry `new`, as kind index `index` of its pass."""
    resources = {rkey(r): r for r in new['resources']}; template = {rkey(r): r for r in old['resources']}
    layout = t.t['input_layouts'][draw['input_layout']]
    elements = t.t['input_elements'][layout['first_element']:layout['first_element']+layout['element_count']]
    attributes = {a['location']: a for a in new['attributes']}; first_vb = len(t.t['vertex_buffers'])
    for slot in range(draw['vertex_buffer_count']):
        element = next(e for e in elements if e['input_slot'] == slot); a = attributes.get(element['location'])
        need(a is not None, '%s draws no attribute at location %d' % (mesh, element['location']))
        vb = t.t['vertex_buffers'][draw['first_vertex_buffer']+slot]; data = t.read(a)
        need(a['stride'] == vb['stride'] and len(data) == a['stride']*new['vertex_count'], '%s location %d: vertex layout differs from its template' % (mesh, element['location']))
        t.add('vertex_buffers', dict(blob=t.blob(data, a['file']), stride=a['stride'], byte_count=len(data)))
    width, count = new['index_component_bytes'], new['index_count']; indices = t.read(new['indices'])
    need(width in INDEX_FORMAT and count > 0 and count % 3 == 0 and len(indices) == width*count, '%s: invalid index stream' % mesh)
    moved, first_binding = {}, len(t.t['bindings'])
    for b in t.t['bindings'][draw['first_binding']:draw['first_binding']+draw['binding_count']]:
        key = '%s:%d:%d' % ({0: 'ubos', 1: 'ssbos'}.get(t.t['dynamic_addresses'][b['index']]['category']) if b['source'] == E['BindingSource']['dynamic'] else
                            'separate_images', b['set'], b['binding'])
        record = dict(b)
        if b['source'] == E['BindingSource']['texture'] and key in template and key in resources:
            if t.blob_file(t.t['textures'][b['index']]['blob']) == template[key].get('file') and resources[key].get('file') != template[key].get('file'):
                record['index'] = t.texture(resources[key])
        elif b['source'] == E['BindingSource']['dynamic']:
            if b['index'] not in moved:
                a = dict(t.t['dynamic_addresses'][b['index']], draw_index=index, mesh=t.string(mesh))
                source = overrides.get(key) or resources.get(key)
                if source is not None:
                    data = t.read(source)
                    if a['category'] == E['Category']['ubos']:need(len(data) >= a['byte_count'], '%s %s: short uniform block' % (mesh, key))
                    else:a.update(byte_count=len(data), byte_width=len(data))
                    if len(data) > a['byte_count']:
                        a['default_blob'] = t.new_blob(data[:a['byte_count']], 'vulkan/meshes/%s/%s.bin' % (mesh, t.text(a['name']) or key))
                    else:a['default_blob'] = t.blob(data, source['file'])
                moved[b['index']] = t.add('dynamic_addresses', a)
            record['index'] = moved[b['index']]
        t.add('bindings', record)
    return dict(draw, first_vertex_buffer=first_vb, index_blob=t.blob(indices, new['indices']['file']), index_format=INDEX_FORMAT[width], index_count=count,
                vertex_count=new['vertex_count'], mesh=t.string(mesh), first_binding=first_binding)


def tested(states, index, native):
    """The index in the frame table's `states` of state `index` with the stencil test of a draw's `native` state, where the import turned
    a test for unequal into one for equal (model_import.cutout.testable)."""
    if states[index]['front_func'] != NOT_EQUAL or native['stencil']['stencilOp']['comp'] != EQUAL:return index
    state = dict(states[index], front_func=EQUAL, back_func=EQUAL, stencil_ref=int(native['fields']['stencilRef']))
    if state not in states:states.append(state)
    return states.index(state)


def template_of(candidates, new, label):
    """The template draw of clone geometry `new`: a draw of the same mesh, material and programs, the same indices when one has them."""
    same = [(i, g) for i, g in candidates if g.get('material') == new.get('material') and
            [s['program'] for s in g.get('stages') or []] == [s['program'] for s in new.get('stages') or []]]
    need(same, '%s has no template draw in the frame table' % label)
    return next(((i, g) for i, g in same if g['indices']['file'] == new['indices']['file']), same[0])


def extend(data, manifest, graph, palette, pack, rig, read, put):
    """The bytes of frame table `data` with the clones, appearances, texture variants and cutout masks the import added.
    read(ref) returns the bytes of the entry a reference {file} names; put(raw, name) stores bytes no entry holds as the entry
    `name` or a name like it and returns their reference {file}."""
    t = Table(data, read, put); draws, passes = t.t['draws'], t.t['passes']; K = E['DrawKind']
    mesh_of = {i: d['mesh'] for i, d in enumerate(manifest['draws'])}
    by_pass = []
    for pi, p in enumerate(passes):
        rows = draws[p['first_draw']:p['first_draw']+p['draw_count']]
        source = {d['source_draw']: d for d in rows if d['kind'] == K['source']}
        aux = {t.t['dynamic_addresses'][next(b['index'] for b in t.t['bindings'][d['first_binding']:d['first_binding']+d['binding_count']]
                                             if b['source'] == E['BindingSource']['dynamic'])]['draw_index']: d for d in rows if d['kind'] == K['auxiliary']}
        by_pass.append((source, aux, [d for d in rows if d['kind'] not in (K['source'], K['auxiliary'])]))
    known = {t.text(d['mesh']) for d in draws if d['kind'] == K['source']}
    added = [i for i, d in enumerate(manifest['draws']) if d['mesh'].startswith('outfit:') and d['mesh'] not in known]
    overrides = {}
    for o in (graph.get('frame_inputs') or {}).get('overrides', []):overrides.setdefault(o['draw_index'], {})[rkey(o['resource'])] = o['resource']
    rebuilt, graph_passes = [], {p['id']: p for p in graph['passes']}
    for record, (source, aux, other) in zip(passes, by_pass):
        p, order = graph_passes.get(t.text(record['name'])), []
        if p is None:
            rows = draws[record['first_draw']:record['first_draw']+record['draw_count']]
            need(not any(d['kind'] in (K['source'], K['auxiliary']) for d in rows), 'pass %s draws geometry the frame graph lacks' % t.text(record['name']))
            rebuilt.append(rows); continue
        for d in p.get('draws') or []:
            if d in source:order.append(source[d]); continue
            if d not in added:continue
            new = manifest['draws'][d]; template_mesh = new['mesh'].split('/', 1)[1]
            # A group drawn with another mesh's draws (outfit_compose.lend) finds its template among that mesh's; its own mesh's come first.
            candidates = sorted(((s, manifest['draws'][s]) for s in source), key=lambda c: mesh_of.get(c[0]) != template_mesh)
            s, old = template_of(candidates, new, new['mesh'])
            order.append(dict(clone_draw(t, source[s], d, old, new, overrides.get(d, {}), new['mesh']), source_draw=d))
        geometry = p.get('geometry') or []
        for j, g in enumerate(geometry):
            if j in aux:order.append(aux[j]); continue
            if not g['mesh'].startswith('outfit:') or g['mesh'] in known:continue
            template_mesh = g['mesh'].split('/', 1)[1]
            i, old = template_of([(i, geometry[i]) for i in aux if geometry[i]['mesh'] == template_mesh], g, g['mesh'])
            order.append(clone_draw(t, aux[i], j, old, g, {}, g['mesh']))
        need(sum(d['mesh'] in known for d in [manifest['draws'][x] for x in p.get('draws') or [] if x in source]) == len(source)
             and all(j < len(geometry) for j in aux), 'pass %s: the frame graph no longer lists every draw of the frame table' % p['id'])
        rebuilt.append(order+other)
    t.t['draws'] = []
    for p, order in zip(passes, rebuilt):p.update(first_draw=len(t.t['draws']), draw_count=len(order)); t.t['draws'] += order
    actors(t, palette, pack, rig)
    for v in manifest.get('texture_variants') or []:t.texture(v)
    for d in manifest['draws']:
        if 'cutout' in d:t.texture(d['cutout'])
    # A frame may replace a draw's state.
    states = {o['draw_index']: o['native_state'] for o in (graph.get('frame_inputs') or {}).get('state_overrides', [])}
    for d in t.t['draws']:
        if d['kind'] == K['source'] and 'cutout' in (row := manifest['draws'][d['source_draw']]):
            d['depth_stencil_state'] = tested(t.t['depth_stencil_states'], d['depth_stencil_state'], states.get(d['source_draw'], row['native_state']))
    return write_table(t.header, t.t)


def drop(data, appearance, removed, geometry):
    """The bytes of frame table `data` without imported `appearance`, renumbered as outfit_compose.remove_appearance renumbers the
    frame graph: its `outfit:<appearance>/` meshes (drop_meshes) and its appearance record. extend then gates the meshes again and
    prune drops the textures and blobs left unused."""
    return drop_meshes(data, lambda mesh: mesh.startswith('outfit:'+appearance+'/'), {appearance}, removed, geometry)


def drop_meshes(data, gone_mesh, appearances, removed, geometry):
    """The bytes of frame table `data` without the meshes gone_mesh accepts (their draws with their vertex buffers, bindings and
    dynamic addresses, their mesh and bone records) and without the appearance records `appearances`. removed: the manifest draw
    indices of those meshes; geometry: each pass id's geometry meshes before the removal."""
    header, t = fmt.read_table(data); K, A, B = E['DrawKind'], E['ActorKind'], E['BindingSource']; s = t['strings']
    def mine(o):return o != NONE and gone_mesh(text(s, o))
    def after(i, gone):return i-sum(g < i for g in gone)
    gone = {p: [j for j, m in enumerate(meshes) if gone_mesh(m)] for p, meshes in geometry.items()}
    names = [text(s, p['name']) for p in t['passes']]
    # draw_index is the manifest draw of a source draw's address and the pass's geometry entry of an auxiliary one's.
    renumber = {K['source']: lambda a: after(a['draw_index'], removed), K['auxiliary']: lambda a: after(a['draw_index'], gone.get(names[a['pass']], ()))}
    moved, addresses = {}, []
    for i, a in enumerate(t['dynamic_addresses']):
        if mine(a['mesh']):continue
        moved[i] = len(addresses); addresses.append(dict(a, draw_index=renumber[a['draw_kind']](a) if a['draw_kind'] in renumber else a['draw_index']))
    draws, buffers, bindings, copied = [], [], [], {}
    def copy(table, out, first, count, change=dict):
        key = (table, first, count)
        if key not in copied:copied[key] = len(out); out += [change(r) for r in t[table][first:first+count]]
        return copied[key]
    for p in t['passes']:
        rows = [d for d in t['draws'][p['first_draw']:p['first_draw']+p['draw_count']] if not mine(d['mesh'])]
        p.update(first_draw=len(draws), draw_count=len(rows))
        for d in rows:
            draws.append(dict(d, first_vertex_buffer=copy('vertex_buffers', buffers, d['first_vertex_buffer'], d['vertex_buffer_count']),
                              first_binding=copy('bindings', bindings, d['first_binding'], d['binding_count'],
                                                 lambda b: dict(b, index=moved[b['index']]) if b['source'] == B['dynamic'] else dict(b)),
                              source_draw=after(d['source_draw'], removed) if d['kind'] == K['source'] else d['source_draw']))
    meshes = sorted(r['index'] for r in t['actors'] if r['kind'] == A['mesh'] and mine(r['name']))
    position, records = {}, []
    for i, r in enumerate(t['actors']):
        if (r['kind'] == A['appearance'] and text(s, r['name']) in appearances or r['kind'] == A['mesh'] and r['index'] in meshes
                or r['kind'] == A['bone'] and r['parent'] in meshes):continue
        position[i] = len(records); records.append(dict(r))
    looks = 0
    for r in records:
        if r['kind'] == A['appearance']:r['index'] = looks; looks += 1
        elif r['kind'] == A['mesh']:r['index'] = after(r['index'], meshes)
        elif r['kind'] == A['bone']:r['parent'] = after(r['parent'], meshes)
        # first of a mesh and a face_control is the record position of its bones and face_delta records.
        if r['kind'] in (A['mesh'], A['face_control']) and r['count']:r['first'] = position[r['first']]
    t.update(draws=draws, vertex_buffers=buffers, bindings=bindings, dynamic_addresses=addresses, actors=records)
    return write_table(header, t)


def prune(data, manifest):
    """The bytes of frame table `data` without the texture rows and blobs nothing uses. A texture row is used when a draw binds it,
    a pass reads it or a texture variant or cutout of `manifest` names its blob's file (the renderer finds those by it)."""
    header, t = fmt.read_table(data); B, R = E['BindingSource'], E['ReadSource']
    named = {v['file'] for v in manifest.get('texture_variants') or []} | {d['cutout']['file'] for d in manifest['draws'] if 'cutout' in d}
    rows = sorted({b['index'] for b in t['bindings'] if b['source'] == B['texture']} | {r['index'] for r in t['pass_reads'] if r['source'] == R['texture']}
                  | {i for i, x in enumerate(t['textures']) if text(t['strings'], t['blobs'][x['blob']]['file']) in named})
    row, textures, subresources = {old: new for new, old in enumerate(rows)}, [], []
    for old in rows:
        x = t['textures'][old]; textures.append(dict(x, first_subresource=len(subresources)))
        subresources += t['subresources'][x['first_subresource']:x['first_subresource']+x['subresource_count']]
    for r in [b for b in t['bindings'] if b['source'] == B['texture']]+[r for r in t['pass_reads'] if r['source'] == R['texture']]:r['index'] = row[r['index']]
    t.update(textures=textures, subresources=subresources)
    static = [b for b in t['bindings'] if b['source'] == B['static_blob']]
    used = sorted({r[f] for table, f in fmt.BLOB_FIELDS for r in t[table] if r[f] != NONE} | {b['index'] for b in static})
    blob = {old: new for new, old in enumerate(used)}
    t['blobs'] = [t['blobs'][i] for i in used]
    for table, f in fmt.BLOB_FIELDS:
        for r in t[table]:
            if r[f] != NONE:r[f] = blob[r[f]]
    for b in static:b['index'] = blob[b['index']]
    return write_table(header, t)


def actors(t, palette, pack, rig):
    """Appearance records for the pack's new appearances; a mesh record and bone records for each new palette mesh, its instance
    record, clip visibility and flags its template's; every mesh's appearance gate from the palette."""
    K, F = E['ActorKind'], E['ActorFlag']; records = t.t['actors']
    looks = [a['id'] for a in pack['appearances']]
    have = [t.text(r['name']) for r in records if r['kind'] == K['appearance']]
    need(have == looks[:len(have)], 'the frame table appearances %s are not the first of the pack\'s %s' % (have, looks))
    def record(**r):
        v = list(r.pop('values', [])); records.append(dict(dict(name=NONE, index=0, parent=NONE, node=NONE, blob=NONE, aux_blob=NONE, oracle_blob=NONE,
                                                                 first=0, count=0, flags=0), values=v+[0.0]*(16-len(v)), **r))
    for ai, a in enumerate(pack['appearances'][len(have):], len(have)):
        record(kind=K['appearance'], name=t.string(a['id']), index=ai, first=t.string(a['name']), parent=t.string(a.get('kind')), node=t.string(a.get('desc')))
    meshes = {t.text(r['name']): r for r in records if r['kind'] == K['mesh']}
    sources = {n['source_id']: n['index'] for n in rig['nodes'] if n.get('source_id')}
    def gate(r, m):
        worn = None if m.get('appearances') is None else b''.join(struct.pack('<I', ai) for ai, a in enumerate(looks) if a in m['appearances'])
        if worn is None or r['oracle_blob'] == NONE or t.read(dict(file=t.blob_file(r['oracle_blob']))) != worn:
            r['oracle_blob'] = NONE if worn is None else t.new_blob(worn, 'vulkan/actor/mesh/%s.appearances' % m['mesh'])
        r['flags'] = r['flags'] & ~F['appearance_gate'] | (0 if worn is None else F['appearance_gate'])
    for m in palette['meshes']:
        if m['mesh'] in meshes:gate(meshes[m['mesh']], m); continue
        need(m['mesh'].startswith('outfit:'), 'palette mesh %s has no mesh record' % m['mesh'])
        template = meshes.get(m['mesh'].split('/', 1)[1]); need(template is not None, '%s has no template mesh record' % m['mesh'])
        index = sum(r['kind'] == K['mesh'] for r in records)
        record(kind=K['mesh'], name=t.string(m['mesh']), index=index, first=len(records)+1, count=len(m['bones']), blob=template['blob'],
               aux_blob=template['aux_blob'], flags=template['flags'] & (F['head_basis'] | F['clip_visibility'] | F['particle']))
        gate(records[-1], m); meshes[m['mesh']] = records[-1]
        for bi, b in enumerate(m['bones']):
            need(b['source_transform_id'] in sources, '%s bone %s is not in the rig' % (m['mesh'], b['source_transform_id']))
            row = b['bindpose_row_major']
            record(kind=K['bone'], index=bi, parent=index, node=sources[b['source_transform_id']], values=[float(row[r*4+c]) for c in range(4) for r in range(4)])


def rebody(data, renamed, rig, palette, pack, soles, spheres, clips, character, version, read, put):
    """The bytes of frame table `data` with another body and name: `rig`, `palette`, `pack` its documents; soles: four (node, node-local point);
    spheres: (node, radius, offset) of each shadow sphere; clips: clip name -> (key entry, its bytes, its wrap bytes); renamed:
    mesh name -> its new one. The nodes keep their indices, new ones come
    after them."""
    t = Table(data, read, put); A, P = E['ActorKind'], E['ProducerKind']; moved = {t.string(old): new for old, new in renamed.items()}
    moved = {old: t.string(new) for old, new in moved.items()}
    for table in ('draws', 'dynamic_addresses'):
        for r in t.t[table]:r['mesh'] = moved.get(r['mesh'], r['mesh'])
    stored = {}
    def blob(name, raw):
        """The entry's blob record, its size that of its new bytes."""
        i = t.blob(raw, name); t.t['blobs'][i]['size'] = len(raw); return i
    kept, bones, looks = [], [], iter(pack['appearances'])
    for r in t.t['actors']:
        if r['kind'] == A['appearance']:
            a = next(looks); r.update(name=t.string(a['id']), first=t.string(a['name']), parent=t.string(a.get('kind')), node=t.string(a.get('desc')))
        # The one appearance shows every mesh.
        if r['kind'] == A['mesh']:
            r.update(name=moved.get(r['name'], r['name']), oracle_blob=NONE, flags=r['flags'] & ~E['ActorFlag']['appearance_gate'])
            bones = next(m['bones'] for m in palette['meshes'] if m['mesh'] == t.text(r['name']))
        if r['kind'] == A['rig_node']:
            n = rig['nodes'][r['index']]; r['values'] = [*n['position'], *n['rotation'], *n['scale'], *[0.0]*6]
        elif r['kind'] == A['bone']:r['values'] = [float(bones[r['index']]['bindpose_row_major'][row*4+c]) for c in range(4) for row in range(4)]
        elif r['kind'] == A['sole']:r.update(blob=NONE, count=0, node=soles[r['index']][0], values=[*soles[r['index']][1], *[0.0]*13])
        elif r['kind'] == A['clip'] and r['blob'] != NONE:
            name, keys, wraps = clips[t.text(r['name'])]
            if wraps not in stored:stored[wraps] = t.new_blob(wraps, 'vulkan/actor/clip/wraps-%d.bin' % (len(wraps)//2))
            r.update(blob=blob(name, keys), aux_blob=stored[wraps])
        kept.append(r)
    # An oracle sample checks a clip against the body it was made for.
    position, records = {}, []
    for i, r in enumerate(kept):
        if r['kind'] == A['oracle_sample']:continue
        position[i] = len(records); records.append(r)
    for r in records:
        if r['kind'] == A['clip']:r.update(oracle_blob=NONE, first=0, count=0)
        elif r['kind'] in (A['mesh'], A['face_control']) and r['count']:r['first'] = position[r['first']]
    known = sum(r['kind'] == A['rig_node'] for r in records); blank = next(r for r in records if r['kind'] == A['rig_node'])
    for n in rig['nodes'][known:]:
        records.append(dict(blank, name=t.string(n['path']), index=n['index'], parent=n['parent'], node=n['index'], values=[*n['position'], *n['rotation'], *n['scale'], *[0.0]*6]))
    t.t['actors'] = records
    ball = next(r for r in t.t['producers'] if r['kind'] == P['shadow_sphere'])
    t.t['producers'] = [r for r in t.t['producers'] if r['kind'] != P['shadow_sphere']]+[dict(ball, index=k, node=node, values=[radius, *offset, *[0.0]*12]) for k, (node, radius, offset) in enumerate(spheres)]
    return write_table(dict(t.header, character=t.string(character), package_version=t.string(version)), t.t)
