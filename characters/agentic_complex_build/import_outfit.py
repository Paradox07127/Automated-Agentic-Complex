"""Import an EFMI mod, or an EFF format 3 one, into the package's overlay stage; none of the mod's shaders or scripts runs."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
import dataclasses
from datetime import datetime, timezone
import functools
import itertools
import json
import math
import re
import struct
from types import SimpleNamespace
import zlib

import numpy as np

from character import pack_rows
from character_library import read_json, relative, write_json
import package_format
import vulkan_frame
from . import eff_mod, efmi_geometry, efmi_mod, material_look, mesh_codec, mod_settings, outfit_cloth, outfit_compose, texture_dhash, texture_mips
from .model_import import images
from .package_copy import Entries, slug, unique

# EFMI-Tools texture file names: `Components-<ids> t=<original texture hash> <format tag>.dds`.
TEXTURE_HASH = re.compile(r'\bt=([0-9a-f]{8})\b', re.IGNORECASE)
FORMAT_TAGS = {'bc7-srgb': 'BC7_SRGB_BLOCK', 'bc7-linear': 'BC7_UNORM_BLOCK', 'bc5-linear': 'BC5_UNORM_BLOCK'}
# A texture handed to another mod's namespace (RabbitFx): `<IB hash>-<index count>-<first index>-<semantic>Map.dds`.
EXTERNAL_NAME = re.compile(r'([0-9a-f]{8})-\d+-\d+-(diffuse|light|normal)map\.dds', re.IGNORECASE)
SEMANTIC_NAME = re.compile(r'(?<![a-z])(diffuse|light|normal)(?:map)?(?![a-z])', re.IGNORECASE)
# The slots RabbitFX's rewritten character shaders read the material's maps from (its SetTextures: Diffuse, Lightmap, Normalmap).
RABBITFX_SLOTS = {'ps-t70': 'diffusemap', 'ps-t71': 'lightmap', 'ps-t72': 'normalmap'}
# The character shaders' resource of each role; the hair's shader names its normal map _SplitNormalMap.
ROLE_RESOURCES = {'diffusemap': ('_BaseMap',), 'lightmap': ('_MetallicGlossMap',), 'normalmap': ('_BumpMap', '_SplitNormalMap')}
HINTS_FILE = 'efmi-slot-hints.json'
HINTS_SCHEMA = 'endfield-efmi-slot-hints/v1'
# The variables the mod's command lists are evaluated with: the game draws level 0.
LOD0 = {'$lod_level': 0}
LOD1_FILE = 'efmi-lod1-bones.json'
PASS_FILE = 'efmi-pass-table.json'
PROGRAM_ENTRY = re.compile(r'-e(\d+)-slot\d+\.spv$')


def positions(raw, stride, offset=0):
    return [struct.unpack_from('<3f', raw, i+offset) for i in range(0, len(raw)-stride+1, stride)]


def choose(candidates, equal):
    """None while the best are still tied."""
    best = max(equal.get(m, 0) for m in candidates)
    top = [m for m in candidates if equal.get(m, 0) == best]
    plain = [m for m in top if 'vfxpart' not in m]
    if len(top) == 1:return top[0]
    return plain[0] if len(plain) == 1 else None


def geometry(points, template):
    if points is None:return 'unknown'
    if len(points) == len(template) and points == template:return 'unmodified'
    return 'subset_of_original' if set(points) <= set(template) else 'modified'


def mod_positions(mod, component):
    s = next((s for s in component.streams if s.slot == 'vb0'), None)
    name = s and (s.base_file if s.rw else s.file)
    if name not in mod.files:return None
    offset = next((o for semantic, fmt, o in s.layout if semantic == 'POSITION0' and fmt == 'R32G32B32_FLOAT'), None if s.layout else 0)
    if offset is None or s.stride < offset+12:return None
    raw = mod.files[name].read_bytes()
    return positions(raw, s.stride, offset) if len(raw) % s.stride == 0 else None


def drawn_ranges(component):return [s for s in component.segments if s.count is not None and s.first is not None]


def mod_regions(mod, component):
    ib = component.ib or {}
    if ib.get('file') not in mod.files:return []
    width, raw = efmi_geometry.INDEX_FORMATS.get(ib.get('format')), mod.files[ib['file']].read_bytes()
    if width not in (2, 4) or len(raw) % width:return []
    indices = mesh_codec.widen_indices(raw, width)
    crcs = []
    for d in drawn_ranges(component):
        part = indices[d.first:d.first+d.count]
        if len(part):crcs += ['%08x' % efmi_geometry.crc32c(part.astype(t).tobytes()) for t in (np.uint16, np.uint32) if part.max() <= np.iinfo(t).max]
    return crcs


def material_variants(source, mesh, draws=None):
    """Resource name -> material -> texture record of every encoded texture `mesh`'s draws sample, in draw order."""
    out = {}
    for d in source['draws'] if draws is None else draws:
        if d['mesh'] != mesh:continue
        for r in d['resources']:
            if r['category'] == 'separate_images' and r.get('file') and r.get('texture', {}).get('rd_format_name'):
                out.setdefault(r['names'][0], {}).setdefault(d['material'], r['texture'])
    return out


def material_textures(source, mesh):
    return {n: next(iter(m.values())) for n, m in material_variants(source, mesh).items()}


def sized(blob, texture):return (texture['width'], texture['height']) == (blob.width, blob.height)


def shaped(blob, texture):return texture['width']*blob.height == texture['height']*blob.width


def fitting(materials, blob):
    return [m for m, t in materials.items() if sized(blob, t)] or [m for m, t in materials.items() if shaped(blob, t)] or list(materials)


def match_components(mod, source, palette, read_blob, values, components=None, switched=lambda: ()):
    """(rows, hidden meshes, component id -> mesh) of the mod's level-0 overrides."""
    components = mod.components if components is None else components
    meshes = [m['mesh'] for m in palette['meshes'] if not m['mesh'].startswith(('outfit:', 'stage:'))]
    regions, crcs, counts, blocks = {}, {}, {}, {}
    for d in source['draws']:
        if d['mesh'] not in meshes:continue
        key = d['indices']['file']; blocks.setdefault(d['mesh'], {})[key] = d['index_count']
        if key not in crcs:crcs[key] = '%08x' % efmi_geometry.crc32c(read_blob(d['indices']))
        if d['mesh'] not in regions.setdefault(crcs[key], []):regions[crcs[key]].append(d['mesh'])
        counts.setdefault(d['index_count'], set()).add(d['mesh'])
    drawable = sorted({m for found in regions.values() for m in found})
    template, sets = {}, {}
    def points(mesh):
        if mesh not in template:
            ch0 = next((a for d in source['draws'] if d['mesh'] == mesh for a in d['attributes'] if a['source_channel'] == 0), None)
            template[mesh] = positions(read_blob(ch0), ch0['stride']) if ch0 else []
        return template[mesh]
    def point_set(mesh):
        if mesh not in sets:sets[mesh] = set(points(mesh))
        return sets[mesh]
    if mod.overrides and not any(o.hash in regions for o in mod.overrides) and not any(set(mod_regions(mod, c)) & set(regions) for c in components.values()):
        everywhere = set().union(*map(point_set, drawable))
        if not any(p in everywhere for c in components.values() for p in mod_positions(mod, c) or ()):
            raise ValueError('not_this_character:没有一个组件的哈希或顶点位置属于这个角色')
    top = {}
    for o in mod.overrides:
        if o.component is not None and o.index_count is not None:top[o.component] = max(top.get(o.component, 0), o.index_count)
    rows, hidden, by_component = [], set(), {}
    shared = Counter(o.hash for o in mod.overrides)
    def meant(o, mesh):
        """The index blocks of `mesh` the section is for: those of its hash or, without one, its index count; else all."""
        own = blocks[mesh]
        return {b for b in own if crcs.get(b) == o.hash} or {b for b, n in own.items() if n == o.index_count} or set(own)
    for o in mod.overrides:
        row = dict(section=o.section, component=o.component, hash=o.hash); rows.append(row)
        skips, reaches = efmi_mod.handled(mod, o, values)
        # The game draws two submeshes of one index buffer apart: a section that hides one has the hash of the buffer, as the other's
        # section, and its own index count. A lower level has a hash of its own and fewer indices.
        if o.hash not in regions and skips and len(alone := counts.get(o.index_count, ())) == 1 and \
                (shared[o.hash] > 1 or o.index_count >= top.get(o.component, 0)) and \
                not any(e.key == 'run' or efmi_mod.is_draw(e.key, e.value) for e in o.lines):
            row.update(mesh=min(alone), action='hidden', blocks=meant(o, min(alone))); hidden.add(row['mesh']); continue
        # A stale hash is level 0 only with a template region's index count, the largest of its component's sections.
        if o.hash not in regions and o.index_count is not None and (o.index_count not in counts or o.index_count < top.get(o.component, 0)):
            row['action'] = 'skipped_lod'; continue
        # None for a section that draws nothing and binds no buffer.
        component = components.get(o.component)
        real = drawn_ranges(component) if component is not None else []
        candidates = regions.get(o.hash, [])
        if not candidates and real:
            pool = sorted(counts[o.index_count]) if o.index_count is not None else drawable
            if found := sorted({m for crc in mod_regions(mod, component) for m in regions.get(crc, []) if m in pool}):
                candidates = found; row['matched_by'] = 'index_buffer'
            elif found := set(mod_positions(mod, component) or ()):
                overlap = {m: len(found & point_set(m)) for m in pool}
                if (mesh := choose(pool, overlap)) and overlap[mesh]:candidates = [mesh]; row['matched_by'] = 'positions'
        # Without a draw call of its own, a component that binds mod buffers replaces only some vertex streams.
        streams_only = component is not None and not real and (any(s.file or s.base_file for s in component.streams) or (component.ib or {}).get('file'))
        if not candidates:
            if real:raise ValueError('unmapped_component:'+o.section)
            row['action'] = 'ignored'
            if streams_only:row['reason'] = 'stream_only'
            continue
        switch_only = streams_only and o.component in switched() and has_geometry(mod, component)
        if streams_only and not switch_only:raise ValueError('unsupported_geometry:stream_only:'+o.section)
        if component is not None and component.segments and not real:row['action'] = 'skipped_cpu_posed'; continue
        if not real and not switch_only and not skips and not reaches:
            row['action'] = 'ignored'
            # Another component's geometry may still hang on its bones.
            if mesh := choose(candidates, {}):row['mesh'] = mesh
            continue
        found = mod_positions(mod, component) if real or switch_only else None
        equal = {m: sum(a == b for a, b in zip(found, points(m))) for m in candidates} if found and len(candidates) > 1 else {}
        mesh = choose(candidates, equal)
        if mesh is None:raise ValueError('unmapped_component:'+o.section)
        row.update(mesh=mesh, blocks=meant(o, mesh))
        if o.component is not None:by_component.setdefault(o.component, mesh)
        if real:
            row.update(action='kept', geometry=geometry(found, points(mesh)))
        else:
            row['action'] = 'hidden'; hidden.add(mesh)
            if switch_only:row['reason'] = 'switch_only'
    cut = hidden_blocks(rows)
    return rows, {m for m in hidden if cut[m] == set(blocks[m])}, by_component


def hidden_blocks(rows):
    """Mesh -> its index blocks that a section hides and none draws."""
    out = {}
    for row in rows:
        if row['action'] == 'hidden':out.setdefault(row['mesh'], set()).update(row['blocks'])
    for row in rows:
        if row['action'] == 'kept' and row['mesh'] in out:out[row['mesh']] -= row['blocks']
    return out


def program(source, mesh, family=False):
    draws = [d for d in source['draws'] if d['mesh'] == mesh]
    stages = {s['source_spirv'] for d in draws for s in d.get('stages', []) if s.get('source_spirv')}
    if not stages:return tuple(sorted({d['material'] for d in draws}))
    return tuple(sorted({Path(s).parent.name for s in stages} if family else stages))


def slot_key(source, mesh, slot):
    # A ps-t register belongs to one compiled program; a semantic holds across the variants of a shader.
    return program(source, mesh, family=not slot.startswith('ps-t')), slot


def hint_name(programs):
    return '|'.join(programs)


def config_table(name, presentation_dir, pack):
    path = pack_rows.find(presentation_dir, pack, 'interaction', name)
    if path is None:return dict(characters={})
    return json.loads(path.read_bytes())


def pass_program(table, draw):
    """None for a program `table` does not hold."""
    stages = draw.get('stages', [])
    programs = sorted(s['program'] for s in stages if s.get('program'))
    found = [k for k, row in table.items() if programs and sorted(row.get('programs', ())) == programs]
    if len(found) == 1:return found[0]
    names = {Path(s['source_spirv']).parent.name+'/e'+m.group(1) for s in stages if (m := PROGRAM_ENTRY.search(s.get('source_spirv') or ''))}
    return names.pop() if len(names) == 1 and next(iter(names)) in table else None


def pass_facts(source, mesh, table):
    """Program -> (ps-tN -> DXGI code of the template texture there, stage -> cb register -> size) of `mesh`'s draws."""
    out = {}
    for d in source['draws']:
        program = pass_program(table, d) if d['mesh'] == mesh else None
        if program is None or program in out:continue
        own = {r['names'][0]: efmi_mod.DXGI_CODES.get(r.get('texture', {}).get('rd_format_name')) for r in d['resources']
               if r['category'] == 'separate_images' and r.get('file')}
        row = table[program]
        out[program] = ({'ps-t'+n: own.get(name) for n, name in row['ps_t'].items()},
                        {stage: {int(n): size for n, size in row[stage+'_cb'].items()} for stage in ('ps', 'vs')})
    return out


def pass_segments(component, passes, plain):
    """`component` whose segments also hold, as `<program>|<slot>`, what each program's evaluation binds at the same draw call."""
    calls = {p: {} for p in passes}
    for p, c in passes.items():
        for s in c.segments:calls[p].setdefault((s.first, s.count), []).append(s)
    seen, segments = {}, []
    for s in component.segments:
        n = seen[s.first, s.count] = seen.get((s.first, s.count), -1)+1
        textures = {slot: c for slot, c in s.textures.items() if plain or not slot.startswith(('ps-t', 'rabbitfx:'))}
        for p, found in calls.items():
            if n < len(found.get((s.first, s.count), ())):
                textures.update({p+'|'+slot: c for slot, c in found[s.first, s.count][n].textures.items() if slot.startswith(('ps-t', 'rabbitfx:'))})
        segments.append(dataclasses.replace(s, textures=textures))
    return dataclasses.replace(component, segments=segments)


def bone_sources(components, by_component, rows, lod1):
    """Component id -> its template mesh, or (lod0 mesh, bone order) for a LOD1 component `lod1` knows."""
    out = {**{r['component']: r['mesh'] for r in rows if r['action'] == 'ignored' and 'mesh' in r}, **by_component}
    for cid, c in components.items():
        if cid not in out and c.hash in lod1:out[cid] = (lod1[c.hash]['lod0_mesh'], lod1[c.hash]['bones'])
    return out


def local_bones(mod, cid, bones):
    ids = mod.local_ids[cid]
    if not ids:return bones
    return {n: bones[key] for n in mod.skeleton if (key := ids.get(n, n)) in bones}


def program_hints(source, mesh, hints):
    return {**hints.get(hint_name(program(source, mesh, family=True)), {}), **hints.get(hint_name(program(source, mesh)), {})}


def slot_formats(source, mesh, hints):
    """ps-tN -> DXGI code; None, every slot's format unknown, when the table names no ps-t slot of `mesh`."""
    own = material_textures(source, mesh)
    found = {s: efmi_mod.DXGI_CODES[own[r]['rd_format_name']] for s, r in program_hints(source, mesh, hints).items()
             if s.startswith('ps-t') and r in own and own[r]['rd_format_name'] in efmi_mod.DXGI_CODES}
    return found or None


def evaluate(mod, source, by_component, hints, base, values=LOD0, table=None):
    """Component id -> Component with `values` over the defaults and the slot formats of its own mesh."""
    out = dict(base)
    formats = {cid: slot_formats(source, mesh, hints) for cid, mesh in by_component.items() if base[cid].pass_dependent}
    for key in {tuple(sorted(f.items())) for f in formats.values() if f}:
        wanted = {cid for cid, f in formats.items() if f and tuple(sorted(f.items())) == key}
        found = efmi_mod.components(mod, values, dict(key), cids=wanted)
        out.update({cid: found[cid] for cid in wanted})
    runs = {}
    for cid, mesh in by_component.items():
        facts = pass_facts(source, mesh, table or {})
        if not facts or cid not in out:continue
        passes = {}
        for program, (slots, sizes) in facts.items():
            if not base[cid].pass_dependent:
                passes[program] = base[cid]; continue
            key = json.dumps([cid, sorted(slots.items()), sizes], sort_keys=True)
            if key not in runs:runs[key] = efmi_mod.components(mod, values, slots, sizes, cids={cid})
            if cid in runs[key]:passes[program] = runs[key][cid]
        out[cid] = pass_segments(out[cid], passes, any(pass_program(table, d) is None for d in source['draws'] if d['mesh'] == mesh))
    return out


def texture_targets(mod, hidden, by_component, components=None, groups=None):
    """(file -> places, (file, mesh) and (file, place) -> slots, file -> original texture hash, warnings); a place is
    (mesh, None or (component, group)[, program])."""
    components = mod.components if components is None else components
    groups = groups or {}
    shown = {c: m for c, m in by_component.items() if m not in hidden}
    targets, slots, hashes, warnings = {}, {}, {}, []
    masks = {f'ps-t{register}' for register, _, _ in [*mod.cutouts.values(), *mod.clip_masks.values()]}
    def bind(filename, place, slot):
        program, _, own = slot.rpartition('|')
        # A cutout patch's or clipping custom shader's mask or an effect's map is its own resource, no texture of the template.
        if own in masks or own.startswith('rabbitfx:'):return
        place = (*place, program) if program else place
        targets.setdefault(filename, set()).add(place)
        for at in (place[0], place):slots.setdefault((filename, at), set()).update({slot, RABBITFX_SLOTS.get(slot, slot)})
    for c, mesh in shown.items():
        if c in groups:
            for g, bound in enumerate(groups[c]):
                for slot, filename in bound.items():bind(filename, (mesh, (c, g)), slot)
        elif c in components:
            for s in efmi_geometry.kept_segments(mod, components[c]):
                for slot, filename in efmi_geometry.slot_files(s.textures).items():bind(filename, (mesh, None), slot)
    resources = {}
    for s in mod.sections:
        if s.get('filename'):resources.setdefault(s.get('filename'), s.name)
    for h, filename in mod.textures:
        hashes.setdefault(filename, h)
        if semantic := SEMANTIC_NAME.search(resources.get(filename, '')) or SEMANTIC_NAME.search(Path(filename).stem):
            for at in {a for p in targets.get(filename, ()) for a in (p[0], p)}:slots.setdefault((filename, at), set()).add(semantic.group(1).lower()+'map')
    by_hash = {}
    for o in mod.overrides:
        if o.component in shown:by_hash.setdefault(o.hash, shown[o.component])
    for key, filename in mod.external_textures:
        name = EXTERNAL_NAME.fullmatch(Path(filename).name)
        # What RabbitFX is handed and does not use is bound nowhere.
        if key.startswith('resource\\rabbitfx\\') or filename in targets or not name or name.group(1).lower() not in by_hash:continue
        mesh = by_hash[name.group(1).lower()]
        targets[filename] = {(mesh, None)}; slots[filename, mesh] = slots[filename, (mesh, None)] = {name.group(2).lower()+'map'}
    warnings += ['external_namespace:'+f for key, f in mod.external_textures if f not in targets and key not in efmi_mod.RABBITFX_MAPS]
    warnings += ['texture_unbound:'+f for f in dict.fromkeys(f for _, f in mod.textures) if f not in targets]
    for filename in targets:
        if filename not in hashes and (match := TEXTURE_HASH.search(Path(filename).name)):hashes[filename] = match.group(1).lower()
    return targets, slots, hashes, warnings


def hashed_textures(source, mesh):
    seen = set()
    for d in source['draws']:
        if d['mesh'] != mesh:continue
        for r in d['resources']:
            t = r.get('texture', {})
            if r['category'] != 'separate_images' or not r.get('file') or not t.get('mips') or t['rd_format_name'] not in efmi_mod.DXGI_CODES or \
                    (r['file'], r['names'][0]) in seen:continue
            seen.add((r['file'], r['names'][0]))
            yield r


def texture_hashes(source, mesh, read_blob):
    """3DMigoto hash -> resource names: the CRC-32C of level 0 continued over the D3D11_TEXTURE2D_DESC of the texture."""
    out = {}
    for r in hashed_textures(source, mesh):
        t = r['texture']; m = t['mips'][0]
        # EFMI's texture_hash = 0 keeps 3DMigoto 1.2's length, width*height bytes, when level 0 is not shorter.
        size = t['width']*t['height'] if t['width']*t['height'] <= m['size'] else m['size']
        desc = struct.pack('<11I', t['width'], t['height'], t['mip_count'], 1, efmi_mod.DXGI_CODES[t['rd_format_name']], 1, 0, 0, 8, 0, 0)
        level0 = efmi_geometry.crc32c(read_blob(r)[m['offset']:m['offset']+size])
        out.setdefault('%08x' % efmi_geometry.crc32c(desc, level0), set()).add(r['names'][0])
    return out


def texture_dhashes(source, mesh, read_blob, cache):
    out = []
    for r in hashed_textures(source, mesh):
        t = r['texture']
        if t['rd_format_name'] not in texture_dhash.CODECS:continue
        if r['file'] not in cache:
            raw = read_blob(r)
            cache[r['file']] = texture_dhash.dhash(t['rd_format_name'], [(m['width'], m['height'], raw[m['offset']:m['offset']+m['size']]) for m in t['mips']])
        out.append((r['names'][0], t['rd_format_name'], cache[r['file']]))
    return out


def filtered(dhashes, key):
    """The resources nearest a `filter:<dHash>:<match_format>:<max distance>` slot, all ties."""
    _, dhash, fmt, most = key.split(':')
    found = [(texture_dhash.distance(int(dhash, 16), h), n) for n, f, h in dhashes if not fmt or f == efmi_mod.DXGI_NAMES.get(fmt)]
    best = min((d for d, _ in found), default=None)
    return set() if best is None or best > int(most) else {n for d, n in found if d == best}


def learn_textures(mod, source, read_blob, targets, slots, hashes, hashed=lambda *_: set()):
    """(changed file -> TextureBlob, unchanged file -> {mesh: resource}, hash or slot_key -> resources,
    mesh -> {(material, resource): hash}, the files that do not read)."""
    # Of several draws of one material the first counts, as in material_variants.
    refs = {(d['mesh'], d['material'], r['names'][0]): r for d in reversed(source['draws']) for r in d['resources']
            if r['category'] == 'separate_images' and r.get('file') and r.get('texture', {}).get('rd_format_name')}
    level0 = {}
    def template_level0(r):
        if r['file'] not in level0:
            m = r['texture']['mips'][0]; level0[r['file']] = read_blob(r)[m['offset']:m['offset']+m['size']]
        return level0[r['file']]
    blobs, unchanged, known, claimed, unread = {}, {}, {}, {}, []
    for filename in sorted(targets):
        if not targets[filename]:continue
        try:blob = efmi_mod.read_dds(mod.files[filename], mod.color_spaces.get(filename))
        except ValueError:unread.append(filename); continue
        m0 = blob.mips[0]; data = blob.data[m0['offset']:m0['offset']+m0['size']]
        meshes = sorted({p[0] for p in targets[filename]})
        for mesh in meshes:
            same = [(m, n) for n, materials in material_variants(source, mesh).items() for m, t in materials.items()
                    if (t['rd_format_name'], t['width'], t['height']) == (blob.rd_format_name, blob.width, blob.height) and template_level0(refs[mesh, m, n]) == data]
            if not same:continue
            # The hash of another resource's texture says where the file goes, also when it equals this one.
            if hashed(filename, mesh) <= {n for _, n in same}:unchanged.setdefault(filename, {})[mesh] = same[0][1]
            for key in same:claimed.setdefault(mesh, {})[key] = hashes.get(filename)
            for k in [hashes.get(filename), *(slot_key(source, mesh, s) for s in slots.get((filename, mesh), ()))]:
                if k is not None:known.setdefault(k, set()).update(n for _, n in same)
        if set(unchanged.get(filename, {})) != set(meshes):blobs[filename] = blob
    return blobs, unchanged, known, claimed, unread


def match_textures(mod, source, read_blob, hidden, by_component, hints, filled, components=None, groups=None, programs=None):
    """(rows, place -> {(material, resource name): TextureBlob}, warnings) for every texture file the mod binds."""
    targets, slots, hashes, warnings = texture_targets(mod, hidden, by_component, components, groups)
    template_hashes, template_dhashes, dhash_cache = {}, {}, {}
    def hashed(filename, mesh):
        bound = slots.get((filename, mesh), ())
        found, named = {s[5:] for s in bound if s.startswith('hash:')}, set()
        for s in bound:
            if not s.startswith('filter:'):continue
            if mesh not in template_dhashes:template_dhashes[mesh] = texture_dhashes(source, mesh, read_blob, dhash_cache)
            if near := filtered(template_dhashes[mesh], s):named |= near
            elif match := TEXTURE_HASH.search(Path(filename).name):found.add(match.group(1).lower())
        if found and mesh not in template_hashes:template_hashes[mesh] = texture_hashes(source, mesh, read_blob)
        return named | {n for h in found for n in template_hashes[mesh].get(h, ())}
    blobs, unchanged, known, claimed, broken = learn_textures(mod, source, read_blob, targets, slots, hashes, hashed)
    unsupported = {f: targets.pop(f) for f in broken}
    variants = {}
    def kinds(mesh, program=None):
        if (mesh, program) not in variants:
            variants[mesh, program] = material_variants(source, mesh, None if program is None else
                                                        [d for d in source['draws'] if d['mesh'] == mesh and pass_program(programs, d) == program])
        return variants[mesh, program]
    def own_of(place, blob):
        return {n: materials[fitting(materials, blob)[0]] for n, materials in kinds(*place[::2]).items()}
    def programmed(bound, place):
        return {n for s in bound for program, _, own in [s.rpartition('|')] if program == place[2]
                for n in (programs[program]['ps_t'].get(own[4:]), *ROLE_RESOURCES.get(RABBITFX_SLOTS.get(own), ()))} & set(kinds(*place[::2]))
    roles = {}
    for filename, places in targets.items():
        for p in places:
            for s in slots[filename, p]:
                for n in ROLE_RESOURCES.get(RABBITFX_SLOTS.get(s.rpartition('|')[2]), ()):roles.setdefault(p, {}).setdefault(n, set()).add(filename)
    def shadowed(filename, place):
        """The resources a shader of RabbitFX reads from another file of this place, whatever else binds them."""
        return {n for n, files in roles.get(place, {}).items() if filename not in files}
    def other_hash(mesh, key, h):
        found = claimed.get(mesh, {}).get(key)
        return bool(h and found and found != h)
    def candidates(filename, place, own, blob):
        """(resources, whether this mod's tables or the hints name them rather than the shape rule)."""
        mesh = place[0]
        if named := hashed(filename, mesh) & set(own):return named, True
        h = hashes.get(filename); keys = [slot_key(source, mesh, s) for s in slots[filename, place]]
        seen = set().union(*(known.get(k, set()) for k in [h, *keys] if k is not None)) & set(own)
        if seen:return seen, True
        family = hint_name(program(source, mesh, family=True))
        def hint(p, s):return hints.get(hint_name(p), {}).get(s) or hints.get(family, {}).get(s)
        # One program binds a resource at one register: a lower one that another file holds for it is the program's.
        lower = {(int(s[4:]), hint(*slot_key(source, mesh, s))) for (f, m), bound in slots.items() if m == mesh and f != filename
                 for s in bound if s.startswith('ps-t')}
        held = {hint(p, s) for p, s in keys if not s.startswith('ps-t') or not any(r == hint(p, s) and n < int(s[4:]) for n, r in lower)}
        if hinted := (held | {n for _, s in keys for n in ROLE_RESOURCES.get(s, ())}) & set(own):return hinted, True
        # Next the role the file has elsewhere on the mesh.
        if told := {n for s in slots[filename, mesh] for n in ROLE_RESOURCES.get(s, ())} & set(own):return told, True
        fits = {n for n, t in own.items() if t['rd_format_name'] == blob.rd_format_name and shaped(blob, t)}
        if keys and program_hints(source, mesh, hints):
            guessed.add(filename)
            named = {r for n, r in lower if r} | {r for p, s in keys if s.startswith('ps-t') and (r := hint(p, s))}
            passes = [{r['names'][0] for r in d['resources'] if r['names']} for d in source['draws'] if d['mesh'] == mesh]
            fits &= set().union(*(p for p in passes if named <= p))
        # A resource kept unchanged under another original hash in each of its materials is not the one this hash replaces.
        fits -= {n for n in fits if all(other_hash(mesh, (m, n), h) for m in kinds(mesh)[n])}
        return {n for n in fits if sized(blob, own[n])} or fits, False
    def free(place, name, blob):
        return [(m, name) for m in fitting(kinds(*place[::2])[name], blob) if (m, name) not in assigned.get(place, {})]
    def place_key(place):return place[0], place[1] is not None, place[1] or (), place[2:]
    def unread(filename, mesh):
        named = program_hints(source, mesh, hints)
        table = {s for s in named if s.startswith('ps-t')}
        bound = slots.get((filename, mesh), set())
        if bound and all(s.startswith('filter:') for s in bound):return not hashed(filename, mesh)
        def dead(s):
            program, _, own = s.rpartition('|')
            if program:return not programmed(bound, (mesh, None, program))
            if s.startswith(('hash:', 'filter:')):return True
            if s.startswith('ps-t'):return s not in table and slot_key(source, mesh, s) not in known and int(s[4:]) >= efmi_mod.TEMPLATE_REGISTERS
            return s in ROLE_RESOURCES and not set(ROLE_RESOURCES[s]) & set(kinds(mesh)) and s not in named and slot_key(source, mesh, s) not in known
        return bool((table or any('|' in s for s in bound)) and bound) and not hashes.get(filename) and not hashed(filename, mesh) and \
            all(dead(s) for s in bound)
    warnings += [('texture_unbound:' if all(unread(f, p[0]) for p in places) else 'texture_unsupported:')+f for f, places in unsupported.items()]
    rows, assigned, placing, guessed, short = [], {}, [], set(), {}
    for i, filename in enumerate(sorted(targets)):
        places = sorted(targets[filename], key=place_key)
        # A hash override or a filter replaces a texture only on the meshes whose template has it, also where the file equals it.
        if any(hashed(filename, p[0]) for p in places):
            places = [p for p in places if hashed(filename, p[0]) or
                      any('ps-t' in s for s in slots.get((filename, p[0]), ()))]
        places = [p for p in places if p[0] not in unchanged.get(filename, {})]
        dead = [p for p in places if len(p) > 2 and not programmed(slots[filename, p], p)]
        places = [p for p in places if p not in dead]
        meshes = sorted({p[0] for p in places})
        row = dict(file=filename, meshes=meshes, resource=None); rows.append(row)
        if filename in unchanged:row['unchanged'] = dict(sorted(unchanged[filename].items()))
        if not places:
            if dead:warnings.append('texture_unbound:'+filename)
            continue
        blob = blobs[filename]
        own = {p: own_of(p, blob) for p in places}
        if all(unread(filename, m) for m in meshes):warnings.append('texture_unbound:'+filename); continue
        found = [(programmed(slots[filename, p], p), True) if len(p) > 2 else candidates(filename, p, own[p], blob) for p in places]
        found = [(p, c-shadowed(filename, p), named) for p, (c, named) in zip(places, found) if not c or c-shadowed(filename, p)]
        if not found:warnings.append('texture_unbound:'+filename); continue
        places, fits = [p for p, _, _ in found], [c for _, c, _ in found]; row['meshes'] = sorted({p[0] for p in places})
        rank = 1 if all(named for _, _, named in found) else 2 if all(any(sized(blob, own[p][n]) for n in c) for p, c in zip(places, fits)) else 3
        first = min((int(s[4:]) for m in meshes for s in slots.get((filename, m), ()) if s.startswith('ps-t')), default=0) if rank == 1 else 0
        placing.append((rank, first, i, row, places, blob, own, fits))
    guesses = [(row['file'], {(p, n) for p, c in zip(places, fits) for n in c})
               for _, _, _, row, places, _, _, fits in placing if row['file'] in guessed]
    contested = {f for f, keys in guesses for g, other in guesses if f != g and keys & other}
    for rank, _, i, row, places, blob, own, fits in sorted(placing, key=lambda p: p[:3]):
        filename = row['file']
        if filename in contested:warnings.append('texture_unbound:'+filename); continue
        apart = {}
        left = [{n for n in c if free(p, n, blob)} for p, c in zip(places, fits)]
        names = set.intersection(*left)
        # A place read by its program or by a role of RabbitFX takes its own resource, whatever the file is elsewhere.
        told = [len(p) > 2 or not slots[filename, p].isdisjoint(RABBITFX_SLOTS) for p in places]
        if not names and any(told) and all(len(r) == 1 for r, t in zip(left, told) if t):
            apart = {p: next(iter(r)) for p, r, t in zip(places, left, told) if t}
            shared = [r for r, t in zip(left, told) if not t]
            names = set.intersection(*shared) if shared else {max(sorted(set(apart.values())), key=list(apart.values()).count)}
        lost = any(c and not rest for c, rest in zip(fits, left))
        if not names and rank == 1 and all(c and not rest for c, rest in zip(fits, left)):
            warnings.append('texture_unbound:'+filename); continue
        if not names and (lost or len({p[0] for p in targets[filename]}) > 1 and hashes.get(filename)) and not all(
                any(sized(blob, own[p][n]) for n in c) for p, c in zip(places, fits)):
            warnings.append('texture_unbound:'+filename); continue
        by_hash = [hashed(filename, p[0]) for p in places]
        if len(names) != 1 and not (names and all(names <= h for h in by_hash)):
            if filename in guessed:warnings.append('texture_unbound:'+filename); continue
            raise ValueError(f'texture_mismatch:{i}:{filename}: candidates '+'; '.join(
                f'{p[0]}: {", ".join(n+(" (taken)" if n not in rest else "") for n in sorted(c)) or "none"}' for p, c, rest in zip(places, fits, left)))
        chosen = sorted(names)
        row['resource'] = chosen[0]
        for name, p in [(n, p) for n in chosen for p in places if apart.get(p, n) == n]+[(n, p) for p, n in apart.items() if n not in chosen]:
            keys = free(p, name, blob)
            if not keys:raise ValueError(f'texture_mismatch:{i}:{filename}: {name} of {p[0]} is taken')
            assigned.setdefault(p, {}).update(dict.fromkeys(keys, blob))
            if len(blob.mips) == 1:
                held = short.setdefault(filename, [1, []])
                for key in keys:
                    held[0] = max(held[0], kinds(*p[::2])[name][key[0]]['mip_count']); held[1].append((assigned[p], key))
        if filename in guessed:warnings.append(f'texture_guessed:{filename}->{chosen[0]}')
        tag = re.search(r'bc7-srgb|bc7-linear|bc5-linear', Path(filename).name, re.IGNORECASE)
        if tag and FORMAT_TAGS[tag.group(0).lower()] != blob.rd_format_name:warnings.append('format_tag:'+filename)
    fill_mips({(f, n): held for f, (n, held) in short.items() if n > 1}, blobs.get, warnings, filled)
    return rows, assigned, warnings


def bc7_mips(blob, count):
    """Each run of equal 8x8 BC7 tiles needs just one decode, filter and encode for its first mip."""
    w, h, fmt = blob.width, blob.height, blob.rd_format_name
    blocks = np.frombuffer(blob.data, 'V16').reshape(h//4, w//4)
    linear = (np.arange(256)/255).astype(np.float32)
    color = texture_mips.CODECS[fmt][4]
    rgb = texture_mips.LINEAR.astype(np.float32) if color else linear
    # A strip stays independent down to its last whole row of 4x4 blocks.
    mips = texture_mips.chain(fmt, w, h, count)
    rows = 32
    depth = min(count-1, rows.bit_length()-1)
    while h % (1 << depth):depth -= 1
    last = np.empty((mips[depth]['height'], mips[depth]['width'], 4), np.float32)
    encoded = [np.empty(m['size'], np.uint8) for m in mips[1:depth+1]]
    lib = images.library()
    def compress(level, dst):
        pixels = np.rint(texture_mips.values(fmt, level) if color else level*255).astype(np.uint8, order='C')
        height, width = pixels.shape[:2]
        lib.image_bc7(pixels.ctypes.data, width, height, 0, (height+3)//4, dst.ctypes.data)

    def strip(first):
        # Four source blocks give one whole block of the first mip.
        tiles = blocks[first:first+rows].reshape(-1, 2, w//8, 2).swapaxes(1, 2).copy().reshape(-1, 4).view('V64').ravel()
        start = np.empty(len(tiles), bool); start[0] = True; start[1:] = tiles[1:] != tiles[:-1]
        pixels = images.bc7_pixels(tiles[start].view(np.uint8).reshape(-1, 16))
        light = rgb[pixels]
        if color:light[..., 3] = linear[pixels[..., 3]]
        # Stack the 4x4 blocks vertically to filter them, then reassemble each tile's four quarters.
        half = images.halved(light.reshape(-1, 4, 4)).reshape(-1, 2, 2, 2, 2, 4).swapaxes(2, 3).reshape(-1, 4, 4, 4)
        compressed = np.empty(len(half), 'V16')
        compress(half.reshape(-1, 4, 4), compressed)
        at = 2*first; offset = at//4*(w//8); ids = start.cumsum()-1
        encoded[0].view('V16')[offset:offset+len(tiles)] = compressed[ids]
        level = half[ids].reshape(-1, w//8, 4, 4, 4).swapaxes(1, 2).reshape(-1, w//2, 4)
        for dst in encoded[1:]:
            level = images.halved(level); at //= 2
            offset = at//4*((level.shape[1]+3)//4)*16
            compress(level, dst[offset:])
        last[at:at+len(level)] = level
    with ThreadPoolExecutor(16) as pool:list(pool.map(strip, range(0, h//4, rows)))
    smaller = []
    for _ in range(depth+1, count):
        last = images.halved(last); smaller.append(np.rint(texture_mips.values(fmt, last)).astype(np.uint8))
    data = b''.join([blob.data, *encoded, *images.compressed(smaller)])
    return outfit_compose.TextureBlob(data, w, h, fmt, mips)


def fill_mips(short, blob_of, warnings, filled):
    """`short`: (file, levels) -> the (dict, key) pairs that hold its one-level texture; `filled`: (file, levels) -> its texture
    with all its levels, once made."""
    warnings += ['needs_mips:'+f for f in dict.fromkeys(f for f, _ in short) if blob_of(f).rd_format_name not in texture_mips.CODECS]
    jobs = [k for k in short if k not in filled and blob_of(k[0]).rd_format_name in texture_mips.CODECS]
    # A texture smaller than its slot's template has fewer levels than the template's chain, down to 1x1.
    for f, n in jobs:
        blob = blob_of(f); count = min(n, max(blob.width, blob.height).bit_length())
        whole = blob.rd_format_name.startswith('BC7_') and not (blob.width % 8 or blob.height % 8)
        filled[f, n] = bc7_mips(blob, count) if whole else texture_mips.filled(blob, count)
    for k in short:
        for held, key in short[k] if k in filled else ():held[key] = filled[k]


def has_geometry(mod, component):
    vb0 = next((s for s in component.streams if s.slot == 'vb0'), None)
    return (component.ib or {}).get('file') in mod.files and vb0 is not None and (vb0.rw or vb0.file in mod.files)


def partly_replaced(mod, component):
    """Whether `component` binds indices or vertex data beside the positions without all that has_geometry needs."""
    return component is not None and not has_geometry(mod, component) and \
        not mod.files.keys().isdisjoint([(component.ib or {}).get('file'), *(s.file for s in component.streams if s.slot != 'vb0')])


def hung(mod, copy, name, components, bones):
    """`mod` with those bones its compute shader makes that are panels that can swing hung in the rig and the cloth document."""
    used = {cid: set(np.unique(ids[weights > 0]).tolist()) for cid, (_, ids, weights) in mod.worn.items()}
    made = efmi_geometry.made_bones(mod, [*set().union(*used.values())])
    if not made or not pack_rows.listed(copy.pack, 'interaction', Path(outfit_cloth.FILE).name):return mod
    node = {n['source_id']: n['index'] for n in copy.rig['nodes'] if n.get('source_id') is not None}
    def body(g, bone):
        cid = next(c for c, ids in used.items() if g in ids and bone in ids)
        return efmi_geometry.component_bones(SimpleNamespace(elements={}, mesh=None), mod, components[cid], copy.palette, local_bones(mod, cid, bones))(bone)['source_transform_id']
    found = outfit_cloth.panels([*mod.worn.values()], made)
    bodies = {g: body(g, p.body) for g, p in found.items() if p.body is not None}
    if not bodies or not node.keys() >= set(bodies.values()):return mod
    binds = {node[b['source_transform_id']]: np.array(b['bindpose_row_major'], float).reshape(4, 4) for m in copy.palette['meshes'] for b in m['bones'] if b['source_transform_id'] in node}
    found = {g: dataclasses.replace(p, body=node[bodies[g]]) if g in bodies else p for g, p in found.items()}
    at = {n['path']: n['index'] for n in copy.rig['nodes']}; slots = {s: at[p] for s, p in read_json(copy.root/'animation/humanoid.json')['bones'].items()}
    document = read_json(copy.root/outfit_cloth.FILE); stand_ins = outfit_cloth.hang(found, name, copy.rig, slots, binds, document)
    if not stand_ins:return mod
    copy.rig_ids |= {b['source_transform_id'] for b in stand_ins.values()}
    copy.write(copy.rig_name, copy.rig); copy.write(outfit_cloth.FILE, document)
    return dataclasses.replace(mod, hung=stand_ins)


def geometries(mod, rows, components, source, palette, read_blob, rig_ids, bones):
    """Component id -> GeometryResult, None for the template's own geometry, of each drawn component."""
    results = {}
    for row in rows:
        cid = row.get('component')
        if row['action'] == 'kept' and cid is not None and cid not in results and cid in components:
            results[cid] = efmi_geometry.component_geometry(mod, components[cid], row['mesh'], source, palette, read_blob, rig_ids, local_bones(mod, cid, bones)) \
                if has_geometry(mod, components[cid]) else None
    return results


def switch_geometry(mod, component, extra, result, mesh, source, palette, read_blob, rig_ids, bones):
    """`result` with groups of the `extra` segments after its own, or None when they would change one of its groups."""
    union = efmi_geometry.component_geometry(mod, dataclasses.replace(component, segments=component.segments+extra), mesh, source,
                                             palette, read_blob, rig_ids, bones)
    old = result.replacement; new = union.replacement if union else None
    if new is None or (new.submesh, new.vertex_count) != (old.submesh, old.vertex_count) or \
            [b['source_transform_id'] for b in new.extra_bones] != [b['source_transform_id'] for b in old.extra_bones] or \
            [(g.indices, g.index_bytes) for g in new.groups[:len(old.groups)]] != [(g.indices, g.index_bytes) for g in old.groups]:
        return None
    used = np.unique(np.concatenate([mesh_codec.widen_indices(g.indices, g.index_bytes) for g in old.groups]))
    channels = {}
    for c, raw in new.channels.items():
        mine = old.channels.get(c, raw)
        if mine == raw or len(mine) != len(raw):channels[c] = mine; continue
        # Normals recomputed over every group differ where an added group shares a vertex.
        out = np.frombuffer(bytearray(raw), np.uint8).reshape(new.vertex_count, -1)
        out[used] = np.frombuffer(mine, np.uint8).reshape(new.vertex_count, -1)[used]
        channels[c] = out.tobytes()
    return efmi_geometry.GeometryResult(dataclasses.replace(new, channels=channels, extra_bones=old.extra_bones), union.group_textures,
                                        list(dict.fromkeys(result.warnings+union.warnings)), union.group_states)


def joined(result, other, bones):
    """`result` with the vertices and groups of `other` after its own, or None when their channels differ or it would be too large."""
    a, b = result.replacement, other.replacement
    if (a.mesh, a.submesh) != (b.mesh, b.submesh) or set(a.channels) != set(b.channels):return None
    n, extra = a.vertex_count+b.vertex_count, list(a.extra_bones)
    if n > efmi_geometry.MAX_VERTICES or sum(len(g.indices)//g.index_bytes for g in a.groups+b.groups) > efmi_geometry.MAX_INDICES:return None
    index = {x['source_transform_id']: i for i, x in enumerate(extra)}
    channels = {}
    for c, raw in b.channels.items():
        if c == 13 and b.extra_bones and len(raw) == efmi_geometry.WRITTEN[13][1]*b.vertex_count:
            ids = np.frombuffer(raw, np.uint32)
            places = np.arange(bones+len(b.extra_bones), dtype=np.uint32)
            for i in dict.fromkeys(ids[ids >= bones].tolist()):
                bone = b.extra_bones[i-bones]
                if bone['source_transform_id'] not in index:index[bone['source_transform_id']] = len(extra); extra.append(bone)
                places[i] = bones+index[bone['source_transform_id']]
            raw = places[ids].tobytes()
        channels[c] = a.channels[c]+raw
    width = 2 if n <= 0xFFFF else 4
    def moved(g, offset):
        items = mesh_codec.widen_indices(g.indices, g.index_bytes)+np.uint32(offset)
        return dataclasses.replace(g, indices=items.astype(np.uint16 if width == 2 else np.uint32).tobytes(), index_bytes=width)
    groups = [moved(g, 0) for g in a.groups]+[moved(g, a.vertex_count) for g in b.groups]
    return efmi_geometry.GeometryResult(dataclasses.replace(a, vertex_count=n, channels=channels, groups=groups, extra_bones=extra),
                                        result.group_textures+other.group_textures, list(dict.fromkeys(result.warnings+other.warnings)),
                                        result.group_states+other.group_states)


def stated(segment):
    return dataclasses.replace(segment, split=segment.split+(('state', segment.state),)) if segment.state else segment


def blend_template(source, graph, mesh):
    """The template mesh whose transparent material draws a group of `mesh` under a blending custom shader, or None."""
    scheduled = {i for p in graph['passes'] for i in p.get('draws', [])}
    forward = [(i, d) for i, d in enumerate(source['draws']) if i in scheduled and d['pass_name'] == 'ForwardLit']
    own = next((d for _, d in forward if d['mesh'] == mesh), None)
    if own is None:return None
    def family(d):return {Path(s['source_spirv']).parent.name for s in d.get('stages', []) if 'source_spirv' in s}
    def attributes(d):return sorted((a['source_channel'], a['format'], a['stride']) for a in d['attributes'])
    def names(d):return {r['names'][0] for r in d['resources'] if r['category'] == 'separate_images' and r.get('file')}
    found = [(len(names(d) & names(own)), -i, d['mesh']) for i, d in forward
             if d['mesh'] != mesh and not d['mesh'].startswith('outfit:') and d.get('native_state', {}).get('blend', {}).get('rtBlend0', {}).get('destBlend', 0)
             and family(d) == family(own) and attributes(d) == attributes(own)]
    return max(found)[2] if found else None


def bind_programs(source, graph, clone, textures, put):
    for n in clone['draws']:
        d = source['draws'][n]; own = textures(d)
        for r in d['resources']:
            blob = next((own[d['material'], x] for x in r['names'] if (d['material'], x) in own), None) if r['category'] == 'separate_images' else None
            if blob is None:continue
            outfit_compose.set_texture(d['mesh'], r, blob, put)
            # A replaced slot gets no binding, so the draw samples its own new blob.
            for schedule in graph['passes']:schedule.get('texture_bindings', {}).pop(f"draw:{n}:separate_images:{r['set']}:{r['binding']}", None)


def glow_draws(source, graph, mesh, mine, blob, scale, put):
    """Light the draws of `mesh` that `mine` accepts with the texture's colour times its alpha and `scale`: in place of the colour of an opaque draw, over that of a
    blended one, whose own part of what it left there is not known. False for no such draw."""
    draws = [(n, d) for n, d in enumerate(source['draws']) if d['pass_name'] == 'ForwardLit' and mine(d)]
    if not draws:return False
    record = dict(**put(blob.data, outfit_compose.entries(mesh)+'.glow.tex'), scale=scale,
                  texture=dict(width=blob.width, height=blob.height, rd_format_name=blob.rd_format_name, mip_count=len(blob.mips), mips=deepcopy(blob.mips)))
    for n, d in draws:
        state = next((o['native_state'] for o in graph['frame_inputs']['state_overrides'] if o['draw_index'] == n), d['native_state'])
        d['glow'] = dict(record, replaces=state['blend']['rtBlend0']['destBlend'] == 0)
    return True


def draw_effects(source, graph, parts, texture, put, program_of=lambda d: ''):
    """Cut out and light the (mesh, block, slot -> file) `parts` as RabbitFX does; the files drawn: not one in a format without a reader.
    program_of(draw): the program whose `<program>|<slot>` files the draw takes, '' for the plain slots."""
    drawn = set()
    for mesh, block, files in parts:
        for slot, f in files.items():
            program, _, own = slot.rpartition('|')
            if not own.startswith('rabbitfx:'):continue
            def mine(d):return d['mesh'] == mesh and d['indices']['file'] == block and program_of(d) == program
            try:blob = texture(f)
            except ValueError:continue
            if own == efmi_mod.CUTOUT_SLOT:done = material_look.cut(source, graph, mine, lambda: material_look.mask(blob, mesh, 3, 1., put))
            else:done = glow_draws(source, graph, mesh, mine, blob, float(own[len(efmi_mod.GLOW_SLOT):]), put)
            if done:drawn.add(f)
    return drawn


def discards(code):
    """Whether a SPIR-V program can drop a pixel: OpKill, OpTerminateInvocation or OpDemoteToHelperInvocation."""
    words, at = struct.unpack(f'<{len(code)//4}I', code), 5
    while at < len(words):
        if words[at] & 0xffff in (252, 4416, 5380):return True
        at += max(words[at] >> 16, 1)
    return False


def mark_discarding(source, code):
    """Mark the cutouts of the draws whose shader may drop pixels itself: the depth of those must not be laid before the draw.
    code(program): its SPIR-V, None for one not known."""
    for d in source['draws']:
        if 'cutout' not in d:continue
        spirv = code(next((s.get('program') for s in d['stages'] if s['stage'] == 1), None))
        if spirv is None or discards(spirv):d['cutout'] = dict(d['cutout'], marked=True)


def variant_blocks(source, graph, mesh, new, resource, block, read_blob, default, variant):
    """The index blocks of clone `new` of `mesh` where the texture `variant` takes the place of the mod's `default`, None for every one: a pass of theirs that
    kept the template's takes the mod's too, for a variant has to fit every slot it covers."""
    level = default.mips[0]; pixels = default.data[level['offset']:level['offset']+level['size']]
    template = {(d['material'], r.get('file')) for d in source['draws'] if d['mesh'] == mesh for r in d['resources'] if resource in r['names']}
    rows = [(n, d, r) for n, d in enumerate(source['draws']) if d['mesh'] == new and block in (None, d['indices']['file'])
            for r in d['resources'] if resource in r['names'] and r.get('file')]
    own = {}
    for _, d, r in rows:
        if (d['material'], r['file']) not in template:own.setdefault(d['indices']['file'], r)
    # Another block may hold another texture of the mod.
    same = {f for f in {r['file'] for _, _, r in rows} if read_blob(dict(file=f))[:len(pixels)] == pixels}
    own = {d['indices']['file']: r for _, d, r in reversed(rows) if r['file'] in same} or own
    def size(r):return [r['texture'].get(k) for k in ('rd_format_name', 'width', 'height', 'mip_count')]
    for n, d, r in rows:
        given = own.get(d['indices']['file'])
        if given is None or r['file'] in same or (d['material'], r['file']) not in template or size(r) == size(given) or \
                size(given)[:3] != [variant.rd_format_name, variant.width, variant.height]:continue
        r.update(file=given['file'], texture=deepcopy(given['texture']))
        for schedule in graph['passes']:schedule.get('texture_bindings', {}).pop(f"draw:{n}:separate_images:{r['set']}:{r['binding']}", None)
    return [block] if block is not None or len(own) in (0, len({d['indices']['file'] for _, d, _ in rows})) else sorted(own)


def mixed_files(source, mesh, clone, resource, block=None):
    template = {(d['material'], r.get('file')) for d in source['draws'] if d['mesh'] == mesh for r in d['resources'] if resource in r['names']}
    held = {}
    for d in source['draws']:
        if d['mesh'] != clone or block not in (None, d['indices']['file']):continue
        for r in d['resources']:
            if resource in r['names'] and r.get('file') and (d['material'], r['file']) not in template:
                held.setdefault((d['material'], d['indices']['file']), set()).add(r['file'])
    return any(len(s) > 1 for s in held.values())


class Copy:

    def __init__(self, package):
        self.package, self.root, self.stage = package, package.root, package.overlay
        self.native_name = package.native_ref['file']
        self.entry = read_json(self.root/self.native_name)
        self.source_name, self.graph_name, self.pack_name = (self.entry[k]['file'] for k in ('source', 'graph', 'presentation'))
        self.source, self.graph, self.pack = (read_json(self.root/n) for n in (self.source_name, self.graph_name, self.pack_name))
        self.palette_name = pack_rows.single(self.pack, 'animation', 'palette_contract')
        self.palette = read_json(pack_rows.resolve(self.root, self.palette_name))
        self.rig_name = read_json(self.root/self.entry['actor_archive']['file'])['rig']['file']; self.rig = read_json(self.root/self.rig_name)
        self.rig_ids = {n['source_id'] for n in self.rig['nodes'] if n.get('source_id') is not None}
        entries = Entries(package); self.put, self.read_blob = entries.put, lambda r: entries.read(r['file'])

    def write(self, name, value):write_json(self.stage/relative(name), value)


def new_appearance(pack, name, fmt, mod_name, folder):
    ids, names = {a['id'].casefold() for a in pack['appearances']}, {a['name'] for a in pack['appearances']}
    return dict(id=unique('mod_'+slug(folder, 'outfit'), lambda i: i.casefold() in ids), name=unique(name, names.__contains__, ' '), kind='imported',
                source=dict(format=fmt, folder=folder, **(dict(mod_name=mod_name) if mod_name else {}),
                            imported_at=datetime.now(timezone.utc).isoformat(timespec='seconds')))


def is_eff(root):
    path = Path(root)/'mod.ini'
    if not path.is_file():return False
    if path.stat().st_size > efmi_mod.MAX_FILE_BYTES:raise ValueError('mod_too_large')
    return any(s.name.lower() == 'mod' and s.get('format') is not None for s in efmi_mod.parse_ini(path.read_text(encoding='utf-8-sig', errors='replace')))


def rig_bones(rig):
    """EFF's bone name hash, the CRC-32 of a rig node's path from its `Root` on -> (the node's source id, that path)."""
    out = {}
    for n in rig['nodes']:
        names = n['path'].split('/')
        if 'Root' not in names or n.get('source_id') is None:continue
        path = '/'.join(names[names.index('Root'):])
        out.setdefault(zlib.crc32(path.encode()), (n['source_id'], path))
    return out


# EFF mesh channel -> (Parts semantic, Unity VertexFormat, components, numpy type, element format). Channel 1 is the game's
# packed TBN word as float bits; of channel 6 (f32×4) xy is the template's ch6 outline normal, zw zero.
EFF_ELEMENTS = {0: ('POSITION0', 0, 3, 'f', 'R32G32B32_FLOAT'), 1: ('ENCODEDDATA0', 0, 1, 'I', 'R32_UINT'),
                4: ('TEXCOORD0', 0, 2, 'f', 'R32G32_FLOAT'), 6: ('OUTLINE0', 0, 4, 'f', 'R32G32_FLOAT'),
                12: ('BLENDWEIGHTS0', 4, 4, 'H', 'R16G16B16A16_UNORM'), 13: ('BLENDINDICES0', 6, 4, 'B', 'R32G32B32A32_UINT')}
# Part k's u8 bone index b is BLENDINDICES id k*EFF_BONE_STRIDE+b.
EFF_BONE_STRIDE = 256
EFF_COMBINATIONS = 4096


def eff_plan(mod, parts):
    """(Plan, part name -> its condition: None where every value draws it, False where none does)."""
    reads = {p.name: efmi_mod.VARIABLE.findall(p.visible.lower()) for p in parts}
    keys = {}
    for s in mod.switches:keys.setdefault(s.variable, []).append(s)
    named = dict.fromkeys(v for found in reads.values() for v in found)
    settings, values, taken = [], {}, set()
    for variable in [*(v for v in keys if v in named), *(v for v in named if v not in keys)]:
        default, found = mod.defaults.get(variable, 0.0), keys.get(variable, [])
        states = list(dict.fromkeys([default, *(v for s in found for v in s.values)] if found else [default, 0.0, 1.0]))[:mod_settings.MAX_VALUES]
        if len(states) < 2:continue
        sid = mod_settings.setting_id(variable, taken); taken.add(sid)
        name = mod_settings.label(found[0].label if found else '') or mod_settings.label(variable.lstrip('$')) or sid
        origin = dict(section=found[0].section, variable=variable, **({'type': found[0].type} if found[0].type else {})) if found else dict(variable=variable)
        settings.append(mod_settings.Setting(sid, name, origin, [{}]+[{variable: v} for v in states[1:]]))
        values[sid] = (variable, states)
    plan = mod_settings.Plan(settings)
    def conditions(active):
        out = {}
        for p in parts:
            used = [sid for sid in active if values[sid][0] in reads[p.name]]
            grid = math.prod(len(values[sid][1]) for sid in used)
            shown = [] if grid > EFF_COMBINATIONS else [
                g for g in itertools.product(*(range(len(values[sid][1])) for sid in used))
                if eff_mod.visible(p, dict(mod.defaults, **{values[sid][0]: values[sid][1][i] for sid, i in zip(used, g)}))]
            axes = [sorted({g[k] for g in shown}) for k in range(len(used))]
            if grid <= EFF_COMBINATIONS and not shown:out[p.name] = False
            elif len(shown) == grid:out[p.name] = None
            elif grid <= EFF_COMBINATIONS and len(shown) == math.prod(map(len, axes)):
                out[p.name] = {sid: a for sid, a in zip(used, axes) if len(a) < len(values[sid][1])}
            else:
                plan.warn('condition_unsupported:'+p.name)
                out[p.name] = None if eff_mod.visible(p, mod.defaults) else False
        return out
    active, first = [s.id for s in settings], None
    while True:
        found = conditions(active)
        live = [sid for sid in active if any(c and sid in c for c in found.values())]
        first = live if first is None else first
        if len(live) > mod_settings.MAX_SETTINGS:active = live[:mod_settings.MAX_SETTINGS]
        elif sum(bool(c) for c in found.values()) > mod_settings.MAX_SEGMENTS:active = live[:-1]
        else:break
    for sid in first:
        if sid not in live:plan.fixed.append(sid); plan.warn('setting_fixed:'+sid)
    return plan, found


def packed_tbn(m):
    normal, tangent = m.channels.get(1), m.channels.get(2)
    if not (normal and tangent and (normal.format, normal.dimension & 0xF, tangent.format, tangent.dimension & 0xF) == (0, 3, 0, 4)):return m.channels
    n, t = (np.frombuffer(c.data, np.float32).reshape(-1, width).astype(float) for c, width in ((normal, 3), (tangent, 4)))
    # encode_tbn divides by the normal's length.
    if not n.any(1).all():return m.channels
    words = mesh_codec.encode_tbn(n.T, t[:, :3].T, np.where(t[:, 3] >= 0, 1, -1))
    return {**m.channels, 1: eff_mod.Channel(0, 1, words.tobytes())}


def eff_geometry(mesh, meshes, source, palette, read_blob, rig_ids, bones):
    meshes = [(name, dataclasses.replace(m, channels=packed_tbn(m))) for name, m in meshes]
    used = [c for c in EFF_ELEMENTS if c in meshes[0][1].channels]
    for name, m in meshes:
        if 0 not in m.channels or [c for c in EFF_ELEMENTS if c in m.channels] != used or \
                any((m.channels[c].format, m.channels[c].dimension & 0xF) != EFF_ELEMENTS[c][1:3] for c in used):
            raise ValueError('unsupported_geometry:buffer_layout:'+name)
    if sum(m.vertex_count for _, m in meshes) > efmi_geometry.MAX_VERTICES or sum(len(s) for _, m in meshes for s in m.submeshes) > efmi_geometry.MAX_INDICES:
        raise ValueError('geometry_too_large:'+mesh)
    found, groups, n = {c: [np.frombuffer(m.channels[c].data, EFF_ELEMENTS[c][3]) for _, m in meshes] for c in used}, [], 0
    if 13 in found:found[13] = [k*EFF_BONE_STRIDE+ids.astype(np.uint32) for k, ids in enumerate(found[13])]
    arrays = {c: np.concatenate(parts) for c, parts in found.items()}
    for _, m in meshes:groups.append((np.concatenate([np.empty(0, np.uint32), *m.submeshes])+np.uint32(n), {})); n += m.vertex_count
    if 6 in arrays:arrays[6] = arrays[6].reshape(-1, 4)[:, :2].ravel()
    draws = [d for d in source['draws'] if d['mesh'] == mesh]
    if not draws:raise ValueError('absent_template_mesh')
    template, positions, uvs, outline = efmi_geometry.template_of(mesh, draws, read_blob)
    parts = efmi_geometry.Parts(mesh, None, n, {EFF_ELEMENTS[c][0]: (arrays[c], EFF_ELEMENTS[c][4]) for c in used}, False, groups, template,
                                positions, uvs, outline, False, [])
    def bone(g):
        k, b = divmod(g, EFF_BONE_STRIDE)
        name, m = meshes[k]
        if b >= min(len(m.bone_hashes), len(m.bindposes)):raise ValueError(f'unsupported_geometry:bone_unresolved:{name}:{b}')
        h = m.bone_hashes[b]
        if h not in bones:raise ValueError(f'unsupported_geometry:unknown_bone:{h}')
        sid, path = bones[h]
        return dict(source_transform_id=sid, path=path, bindpose_row_major=list(m.bindposes[b]))
    return efmi_geometry.build(parts, palette, read_blob, rig_ids, bone)


def compose_eff(mod, copy, name):
    """(appearance, cloned meshes, hidden meshes, warnings)."""
    source, palette, pack, read_blob = copy.source, copy.palette, copy.pack, copy.read_blob
    plain, plain_graph = outfit_compose.without_effects(source, copy.graph)
    meshes = [m['mesh'] for m in palette['meshes'] if not m['mesh'].startswith('outfit:')]
    bones = rig_bones(copy.rig)
    warnings = list(mod.warnings)
    results, looks, hidden, placed, blobs, short = {}, {}, set(), set(), {}, {False: {}, True: {}}
    def texture(t):
        if (t.dds, t.linear) not in blobs:
            blobs[t.dds, t.linear] = efmi_mod.read_dds(t.dds, 'linear' if t.linear else 'srgb')
        return blobs[t.dds, t.linear]
    drawn = {p.name: p for r in mod.replaces if r.target_asset in meshes and not r.skip for p in r.parts}
    plan, conditions = eff_plan(mod, list(drawn.values()))
    for target in dict.fromkeys(r.target_asset for r in mod.replaces):
        if target not in meshes:
            warnings.append('eff_target_absent:'+target); continue
        parts = [p for r in mod.replaces if r.target_asset == target and not r.skip for p in r.parts if conditions[p.name] is not False]
        # A target with nothing to draw is empty in the game.
        if not parts:hidden.add(target); continue
        found = [(p, eff_mod.read_mesh(p.mesh)) for p in parts]
        if any(m.shape_count for _, m in found):warnings.append('shapekey_ignored')
        result = eff_geometry(target, [(p.name, m) for p, m in found], plain, palette, read_blob, copy.rig_ids, bones)
        groups, looks[target] = [], []
        for (p, _), g in zip(found, result.replacement.groups):
            look = material_look.look(plain, plain_graph, target, p.material, read_blob) if p.material else None
            partial = p.material and (look is None or look.partial)
            if partial:warnings.append('eff_material_other:'+p.name)
            look = look or material_look.Look(target, material_look.in_slot(plain, target, p.slot))
            looks[target].append((p.name, look))
            bound = {(m, slot): blob for m in look.materials for slot, blob in (look.textures or {}).items()}
            variants = material_variants(plain, look.mesh)
            for slot, t in (p.material.textures if p.material else {}).items():
                file = t.dds.relative_to(mod.root).as_posix()
                held = {m: v for m, v in variants.get(slot, {}).items() if m in look.materials}
                if not held:
                    if not partial:warnings.append('texture_unbound:'+file)
                    continue
                placed.add(file)
                # The part's material has the map's feature off, and the borrowed program has it.
                if slot in (look.textures or {}):continue
                try:blob = texture(t)
                except ValueError:warnings.append('texture_unsupported:'+file); continue
                for m in held:
                    bound[m, slot] = blob
                    if len(blob.mips) == 1 and held[m]['mip_count'] > 1:short[t.linear].setdefault((file, held[m]['mip_count']), []).append((bound, (m, slot)))
            groups.append(dataclasses.replace(g, textures=bound, condition=conditions[p.name], materials=look.materials, without=look.without,
                                              draws=None if look.mesh == target else look.mesh, casts='ShadowCaster' not in look.without))
        results[target] = dataclasses.replace(result.replacement, groups=groups)
        warnings += [w for w in result.warnings if w not in warnings]
    if not results and not hidden:raise ValueError('unsupported_mod:nothing_to_import')
    for linear, pending in short.items():
        fill_mips(pending, {t.dds.relative_to(mod.root).as_posix(): blobs[t.dds, linear] for t in mod.textures.values() if (t.dds, linear) in blobs}.get, warnings, {})
    warnings = [w for w in warnings if not (w.startswith('texture_unbound:') and w[16:] in placed)]
    appearance = new_appearance(pack, name or mod.id or mod.root.name, 'eff', mod.id, mod.root.name)
    clones = [outfit_compose.clone_mesh(source, copy.graph, palette, pack, copy.put, read_blob, mesh, [results[mesh]], appearance['id'])
              for mesh in meshes if mesh in results]
    for c in clones:
        for (part, look), block in zip(looks[c['mesh']], c['blocks'][0]):
            if not material_look.apply(source, copy.graph, c['new_mesh'], block, look, copy.put, read_blob):warnings.append('eff_material_other:'+part)
    table = mod_settings.entry(plan, [s for c in clones for s in c['segments']], [])
    if table['settings']:write_settings(copy, appearance, table)
    warnings += [w for w in plan.warnings if w.split(':', 1)[0] in mod_settings.REPORTED]
    return appearance, set(results), hidden, list(dict.fromkeys(warnings))


def write_settings(copy, appearance, table):
    name = 'interaction/'+mod_settings.FILE
    listed = pack_rows.listed(copy.pack, 'interaction', mod_settings.FILE)
    document = read_json(copy.root/name) if listed else dict(schema=mod_settings.SCHEMA, appearances={})
    document['appearances'][appearance['id']] = table; copy.write(name, document)
    if not listed:copy.pack.setdefault('interaction', {}).setdefault('data', []).append(dict(file=name))


def write_package(package, copy, appearance, cloned, hidden, warnings, progress):
    pack, palette = copy.pack, copy.palette
    others = [a['id'] for a in pack['appearances']]; pack['appearances'].append(appearance)
    for m in palette['meshes']:
        if m['mesh'].startswith('outfit:') or m['mesh'] in cloned:continue
        if m['mesh'] in hidden:
            if m.get('appearances') is None:m['appearances'] = others
        elif others[0] in (m.get('appearances') or ()):m['appearances'] = m['appearances']+[appearance['id']]
    progress('compose', 1); progress('write', 0)
    frame_ref, programs = copy.entry.get(package_format.VULKAN[0]), {}
    if frame_ref:
        _, t = package_format.read_table((copy.root/frame_ref['file']).read_bytes())
        programs = {n.rsplit('/', 1)[1][:-4]: n for b in t['blobs'] if (n := package_format.text(t['strings'], b['file'])).endswith('.spv')}
    mark_discarding(copy.source, lambda program: (copy.root/programs[program]).read_bytes() if program in programs else None)
    for name, document in ((copy.source_name, copy.source), (copy.graph_name, copy.graph), (copy.palette_name, palette), (copy.pack_name, pack)):
        copy.write(name, document)
    if frame_ref:
        table = vulkan_frame.rebuild(copy.root, copy.entry, copy.put)
        target = copy.stage/relative(frame_ref['file']); target.parent.mkdir(parents=True, exist_ok=True); target.write_bytes(table)
    report = dict(schema='endfield-outfit-import/v1', character=package.id, version=package.version,
                  appearance=dict(id=appearance['id'], name=appearance['name']), source=appearance['source'], warnings=warnings)
    copy.write('provenance/outfit-'+appearance['id']+'.json', report)
    progress('write', 1)
    return report


def import_outfit(package, mod_dir, name=None, progress=None):
    """`package`'s overlay must be a package_copy.overlay_stage; progress(stage, fraction) is told read, compose and write."""
    progress = progress or (lambda stage, fraction: None)
    progress('read', 0)
    mod = eff_mod.load_eff(mod_dir) if (eff := is_eff(mod_dir)) else efmi_mod.load_mod(mod_dir)
    progress('read', 1); progress('compose', 0)
    copy = Copy(package)
    # A character made from the user's own model: a mod replaces draws of the game's frame, which her graph has none of.
    if 'frame_inputs' not in copy.graph:raise ValueError('not_this_character:'+package.id)
    if eff:return write_package(package, copy, *compose_eff(mod, copy, name), progress)
    source, graph, pack, palette = copy.source, copy.graph, copy.pack, copy.palette
    read_blob, rig_ids, put = copy.read_blob, copy.rig_ids, copy.put
    plain, plain_graph = outfit_compose.without_effects(source, graph)
    switches = mod_settings.Switches(mod)
    values = efmi_mod.with_values(mod.defaults, LOD0)
    tables = copy.root, pack
    hints = config_table(HINTS_FILE, *tables)['characters'].get(package.id, {})
    base, programs = efmi_mod.components(mod, LOD0), config_table(PASS_FILE, *tables).get('programs', {})
    # Only a stream override with no draw needs to look for a switch that draws it.
    switched = functools.cache(lambda: switches.drawing(LOD0))
    rows, hidden, by_component = match_components(mod, plain, palette, read_blob, values, base, switched)
    components = evaluate(mod, plain, by_component, hints, base, LOD0, programs)
    if any(base[c].pass_dependent for c in by_component):
        rows, hidden, by_component = match_components(mod, plain, palette, read_blob, values, components, switched)
    bones = bone_sources(components, by_component, rows, config_table(LOD1_FILE, *tables)['characters'].get(package.id, {}))
    shown = {r['component']: r['mesh'] for r in rows if (r['action'] == 'kept' or r.get('reason') == 'switch_only') and r.get('component') is not None}
    templates = {cid: by_component[cid] for cid in shown}
    plan = switches.plan(LOD0, components, shown, lambda v: evaluate(mod, plain, templates, hints, efmi_mod.components(mod, v, cids=shown), v, programs))
    planned = set(plan.used())
    for cid in {c for c, _ in plan.split}:
        components[cid] = dataclasses.replace(components[cid], segments=[dataclasses.replace(s, split=plan.split.get((cid, (s.first, s.count)), ()))
                                                                         for s in components[cid].segments])
    components = {cid: dataclasses.replace(c, segments=[stated(s) for s in c.segments]) for cid, c in components.items()}
    added = {}
    def marked(segment, when):
        return stated(dataclasses.replace(segment, condition=(mod_settings.MARK, tuple((i, tuple(v)) for i, v in when.items())), custom_shader=None))
    for (cid, *_), (when, segment) in plan.extras.items():added.setdefault(cid, []).append(marked(segment, when))
    for row in rows:
        if row.get('reason') == 'switch_only' and row['component'] in added:
            components[row['component']] = dataclasses.replace(components[row['component']], segments=added.pop(row['component']))
            row['action'] = 'kept'; hidden.discard(row['mesh'])
    cut_blocks = {m: b for m, b in hidden_blocks(rows).items() if b and m not in hidden}
    appearance = new_appearance(pack, name or mod.name or mod.root.name, 'efmi', mod.name, mod.root.name)
    if 'compute' in mod.custom_shaders.values():mod.worn = efmi_geometry.own_meshes(mod, {cid: components[cid] for cid in shown if cid in components})
    mod = hung(mod, copy, appearance['id'], components, bones)
    results = geometries(mod, rows, components, plain, palette, read_blob, rig_ids, bones)
    geometry_warnings = [r.warnings for r in results.values() if r is not None]
    own = {c: len(r.replacement.groups) for c, r in results.items() if r is not None}
    drawn_with = dict(components)
    bone_counts = {m['mesh']: len(m['bones']) for m in palette['meshes']}
    later = {}
    for cid, (sid, found) in sorted(plan.shapes.items()):
        values = range(next(len(s.states) for s in plan.settings if s.id == sid))
        def drawn_at(segments, here):
            out = []
            for s in segments:
                when = dict(s.condition[1]) if s.condition[:1] == (mod_settings.MARK,) else plan.controlled.get((cid, (s.first, s.count)), {})
                if kept := [v for v in when.get(sid, values) if v in here]:out.append(marked(s, {**when, sid: kept}))
            return out
        plain_segments, extra, rest = efmi_geometry.kept_segments(mod, components[cid]), added.get(cid, []), set(values)-set(found)
        parts = [dataclasses.replace(components[cid], segments=drawn_at(plain_segments, rest)),
                 *(dataclasses.replace(c, segments=drawn_at(plain_segments+extra, {v})) for v, c in sorted(found.items()))]
        parts = [p for p in parts if p.segments]
        try:shapes = [efmi_geometry.component_geometry(mod, p, shown[cid], plain, palette, read_blob, rig_ids, local_bones(mod, cid, bones)) for p in parts] \
            if results.get(cid) and cid not in plan.moved else []
        except ValueError:shapes = []
        if not shapes or None in shapes or not all(joined(shapes[0], g, bone_counts[shown[cid]]) for g in shapes[1:]):
            plan.warn('segment_unmappable:'+components[cid].section); continue
        results[cid], drawn_with[cid], later[cid], own[cid] = shapes[0], parts[0], [*zip(parts, shapes)][1:], len(shapes[0].replacement.groups)
        if extra:added[cid] = drawn_at(extra, rest)
    for cid, extra in sorted((c, e) for c, e in added.items() if e):
        union = results.get(cid) and switch_geometry(mod, drawn_with[cid], extra, results[cid], shown[cid], plain, palette, read_blob, rig_ids,
                                                    local_bones(mod, cid, bones))
        if union is None:
            plan.warn('segment_unmappable:'+components[cid].section)
            plan.extras = {k: e for k, e in plan.extras.items() if k[0] != cid}; continue
        results[cid] = union; drawn_with[cid] = dataclasses.replace(drawn_with[cid], segments=drawn_with[cid].segments+extra)
    for cid, found in later.items():
        for _, shape in found:results[cid] = joined(results[cid], shape, bone_counts[shown[cid]])
    later = {cid: [g for p, _ in found for g in mod_settings.groups(mod, p, {}, plan.warn)] for cid, found in later.items()}
    for cid, (sid, found) in sorted(plan.moved.items()):
        union, parts = results.get(cid), []
        for v, c in sorted(found.items()):
            part = dataclasses.replace(c, segments=[marked(s, {sid: [v]}) for s in efmi_geometry.kept_segments(mod, c)])
            try:own_geometry = union and efmi_geometry.component_geometry(mod, part, shown[cid], plain, palette, read_blob, rig_ids, local_bones(mod, cid, bones))
            except ValueError:own_geometry = None
            union = own_geometry and joined(union, own_geometry, bone_counts[shown[cid]]); parts.append(part)
        if union is None:
            plan.warn('segment_unmappable:'+components[cid].section); plan.unmove(cid)
            continue
        results[cid] = union
        # Their spans are of another index buffer.
        later[cid] = [(when, runs, []) for p in parts for when, runs, _ in mod_settings.groups(mod, p, {}, plan.warn)]
    geometric = {c: r for c, r in results.items() if r is not None}
    filled = {}
    texture_rows, assigned, warnings = match_textures(mod, plain, read_blob, hidden, by_component, hints, filled,
                                                      components, {c: r.group_textures[:own[c]] for c, r in geometric.items()}, programs)
    warnings = mod.warnings+warnings
    cloned = {p[0] for p in assigned} | {r.replacement.mesh for r in geometric.values()}
    for row in rows:
        if row['action'] == 'kept' and row.get('component') in geometric:row['action'] = 'geometry'
        elif row['action'] == 'kept' and row.get('mesh') in cloned:row['action'] = 'textures'
        if row.get('component') not in geometric and (row.get('geometry') in ('subset_of_original', 'modified') or
                                                      'geometry' in row and partly_replaced(mod, components.get(row['component']))):
            warnings.append('geometry_not_applied:'+row['section'])
        if row.get('matched_by'):warnings.append('stale_hash:'+row['section'])
        if row.get('reason') == 'stream_only':warnings.append('stream_only_ignored:'+row['section'])
    for found in geometry_warnings:warnings += [w for w in found if w not in warnings]
    registers, folded, own_shader = {}, {}, []
    for slot, f in mod.slot_textures:registers.setdefault(f, set()).add(int(slot[4:]) if slot.startswith('ps-t') else -1)
    for w in warnings:
        read = w.startswith('texture_unbound:') and registers.get(w[16:])
        if not read:continue
        patch = next((n for n, own_registers in mod.shader_patches.items() if read <= own_registers), None)
        if patch:folded.setdefault(patch, []).append(w[16:])
        # Past the template programs' registers only a shader of the mod's own reads it.
        elif min(read) >= efmi_mod.TEMPLATE_REGISTERS:own_shader.append(w[16:])
    gone = {'texture_unbound:'+f for f in itertools.chain(own_shader, *folded.values())}
    warnings = [':'.join(['shader_patch_ignored', w[21:], *folded[w[21:]]]) if w.startswith('shader_patch_ignored:') and w[21:] in folded else w
                for w in warnings if w not in gone]
    if own_shader:warnings.append(':'.join(['shader_textures_ignored', *own_shader]))
    row_of = {r['file']: r for r in texture_rows}
    def resource_of(filename, mesh):
        row = row_of.get(filename)
        return row and (row['resource'] if mesh in row['meshes'] else row.get('unchanged', {}).get(mesh))
    controlled = {}
    for (cid, span), when in plan.controlled.items():controlled.setdefault(cid, {})[span] = when
    layouts = {c: mod_settings.groups(mod, drawn_with[c], controlled.get(c, {}), plan.warn)+later.get(c, []) for c in geometric}
    # The group whose textures a group is drawn with: a shape's is that of the defaults' vertices.
    like = {c: [next((j for j in range(own[c]) if set(layouts[c][j][2]) & set(spans) and r.group_textures[j] == r.group_textures[k]), k)
                for k, (_, _, spans) in enumerate(layouts[c])] for c, r in geometric.items()}
    blobs = {}
    def texture(filename):
        if filename not in blobs:blobs[filename] = efmi_mod.read_dds(mod.files[filename], mod.color_spaces.get(filename))
        return blobs[filename]
    def added_textures(c, mesh, k):
        out, files = {}, {}
        def placed(filename):return filename in row_of and mesh in row_of[filename]['meshes']
        for slot, filename in results[c].group_textures[k].items():
            if 'rabbitfx:' in slot:continue
            if resource := resource_of(filename, mesh):
                if placed(filename):out[resource] = texture(filename); files[resource] = filename
                continue
            before = dict.fromkeys(g[slot] for g in results[c].group_textures[:own[c]] if slot in g)
            at = {b: r for b in before if (r := resource_of(b, mesh))}
            # A hash override is global: one of a texture this mesh does not sample changes nothing here.
            if not at and slot.startswith('hash:'):continue
            if before and not at:continue
            if len(set(at.values())) != 1:plan.warn('variant_unplaced:'+filename); continue
            resource = next(iter(at.values()))
            default_file = next((b for b in at if placed(b)), next(iter(at)))
            fmt = texture(default_file).rd_format_name if placed(default_file) else material_textures(plain, mesh)[resource]['rd_format_name']
            try:blob = texture(filename)
            except ValueError:blob = None
            if blob is not None and fmt == blob.rd_format_name:out[resource] = blob; files[resource] = filename
            else:plan.warn('variant_unplaced:'+filename)
        levels, short, unfilled = material_textures(plain, mesh), {}, []
        for resource, blob in out.items():
            if len(blob.mips) == 1 and (n := levels[resource]['mip_count']) > 1:short.setdefault((files[resource], n), []).append((out, resource))
        fill_mips(short, texture, unfilled, filled)
        for w in unfilled:plan.warn(w)
        return out
    wanted = [(sid, value, shown[cid], default_file, filename, None) for (cid, _), (default_file, changes) in plan.slots.items()
              for sid, value, filename in changes]
    for default_file, changes in plan.this.items():
        row = row_of.get(default_file)
        meshes = sorted({*row['meshes'], *row.get('unchanged', {})}) if row else []
        for sid, value, filename in changes:
            if not meshes:plan.warn('variant_unplaced:'+filename)
            wanted += [(sid, value, mesh, default_file, filename, None) for mesh in meshes]
    for (cid, _), changes in plan.partial.items():
        for sid, value, default_file, filename, spans in changes:
            if cid in geometric:wanted.append((sid, value, shown[cid], default_file, filename, (cid, set(spans))))
            else:plan.warn('variant_unplaced:'+(filename or default_file))
    cloned |= {mesh for _, _, mesh, default_file, _, _ in wanted if resource_of(default_file, mesh) is not None}
    template_runs = {}
    for cid, spans in sorted(controlled.items()):
        if cid in geometric:continue
        mesh, section = shown[cid], components[cid].section
        first_index = next((o.keys.get('match_first_index') for o in mod.overrides if o.section == section), None) or '0'
        found = mod_settings.block_runs(mod, components[cid], int(first_index) if first_index.isdigit() else 0,
                                        [d for d in plain['draws'] if d['mesh'] == mesh], read_blob, spans, plan.warn)
        if found is not None:template_runs[cid] = found; cloned.add(mesh)
    if not cloned and not hidden and not cut_blocks:raise ValueError('unsupported_mod:nothing_to_import')
    if not cloned and not any(r.get('geometry') in ('subset_of_original', 'modified') for r in rows):
        raise ValueError('nothing_to_import:只隐藏了组件 '+', '.join(sorted(hidden | cut_blocks.keys()))+'，贴图都没套上')
    cloned |= cut_blocks.keys()
    clones, group_blocks, approximated = [], {}, []
    for mesh in [m['mesh'] for m in palette['meshes'] if m['mesh'] in cloned]:
        textures = assigned.get((mesh, None), {})
        replacements, owners, other = [], [], None
        for c, r in sorted(geometric.items()):
            if r.replacement.mesh != mesh:continue
            owners.append(c)
            groups = []
            for k, g in enumerate(r.replacement.groups):
                bound = assigned.get((mesh, (c, like[c][k])), {}) if like[c][k] < own[c] else added_textures(c, mesh, k)
                shared = textures if like[c][k] < own[c] else {key: b for key, b in textures.items() if key[1] not in bound}
                bound, state = {**shared, **bound}, mod.shader_states.get(r.group_states[k])
                if state == 'blend':
                    other = other or blend_template(plain, plain_graph, mesh)
                    approximated.append(('blend' if other else 'none', r.group_states[k]))
                if state == 'blend' and other:
                    program = pass_program(programs, next(d for d in plain['draws'] if d['mesh'] == mesh and d['pass_name'] == 'ForwardLit'))
                    bound = {(key[1] if isinstance(key, tuple) else key): b for key, b in
                             {**bound, **assigned.get((mesh, None, program), {}), **assigned.get((mesh, (c, like[c][k]), program), {})}.items()}
                groups.append(dataclasses.replace(g, textures=bound, condition=layouts[c][k][0], runs=layouts[c][k][1],
                                                  draws=other if state == 'blend' else None))
            replacements.append(dataclasses.replace(r.replacement, groups=groups))
        clones.append(outfit_compose.clone_mesh(source, graph, palette, pack, put, read_blob, mesh, replacements, appearance['id'], textures,
                                                cut_blocks.get(mesh, frozenset())))
        group_of = {block: (c, like[c][k]) for c, blocks in zip(owners, clones[-1]['blocks']) for k, block in enumerate(blocks)}
        group_blocks.update({(c, k): block for c, blocks in zip(owners, clones[-1]['blocks']) for k, block in enumerate(blocks)})
        def by_program(d):
            program = pass_program(programs, d)
            return {**assigned.get((mesh, None, program), {}), **assigned.get((mesh, group_of.get(d['indices']['file']), program), {})} \
                if program else {}
        bind_programs(source, graph, clones[-1], by_program, put)
    segments = [s for c in clones for s in c['segments']]
    def clone_of(c):return 'outfit:'+appearance['id']+'/'+results[c].replacement.mesh
    def cut_out(c, k, block, slot, channel, threshold):
        if not (mask := next((f for s, f in results[c].group_textures[k].items() if s.rpartition('|')[2] == slot), None)):return False
        try:blob = texture(mask)
        except ValueError:return False
        return material_look.cut(source, graph, lambda d: d['mesh'] == clone_of(c) and d['indices']['file'] == block, lambda: material_look.mask(blob, clone_of(c), channel, threshold, put))
    cut = set()
    for patch, (register, *mask) in mod.cutouts.items():
        for (c, k), block in group_blocks.items():
            if cut_out(c, k, block, f'ps-t{register}', *mask):cut.add(patch)
    @functools.cache
    def own_programs(mesh):
        """(the programs of the template mesh's draws, that of its lit one)."""
        found = [(d['pass_name'], pass_program(programs, d)) for d in plain['draws'] if d['mesh'] == mesh]
        return {p for _, p in found}, next((p for name, p in found if name == 'ForwardLit'), None)
    def program_of(d):
        found, lit = own_programs(d['mesh'].split('/', 1)[1]); program = pass_program(programs, d)
        # A draw lent by another mesh stands for the lit one.
        return (program if program in found else lit) or ''
    effects = draw_effects(source, graph, [(clone_of(c), block, results[c].group_textures[k]) for (c, k), block in group_blocks.items()], texture, put, program_of)
    for (c, k), block in group_blocks.items():
        if mod.shader_states.get(name := results[c].group_states[k]) == 'clip':
            register, *mask = mod.clip_masks.get(name, (None,))
            approximated.append(('clip' if mask and cut_out(c, k, block, f'ps-t{register}', *mask) else 'none', name))
    warnings = [w for w in warnings if not (w.startswith('shader_patch_ignored:') and w.split(':')[1] in cut) and w.removeprefix('external_namespace:') not in effects]
    warnings += [f'custom_shader_approximated:{how}:{name}' for how, name in dict.fromkeys(approximated)]
    blocks = {(d['mesh'], d['indices']['file']) for d in source['draws']}
    for cid, (block, runs) in sorted(template_runs.items()):
        new = 'outfit:'+appearance['id']+'/'+shown[cid]
        # Another component's geometry on the mesh moves the template's indices.
        if (new, block) not in blocks:plan.warn('segment_unmappable:'+components[cid].section)
        else:segments += [dict(mesh=new, indices=block, first=f, count=n, visible_when=w) for f, n, w in runs]
    def template_texture(mesh, resource, default_file):
        """None for a resource of no encoded template texture."""
        records = [r for d in plain['draws'] if d['mesh'] == mesh for r in d['resources'] if r['category'] == 'separate_images'
                   and r.get('file') and r.get('texture', {}).get('rd_format_name') and resource in r['names']]
        if not records:return None
        want = texture(default_file)
        r = next((r for r in records if (r['texture']['rd_format_name'], r['texture']['width'], r['texture']['height']) ==
                  (want.rd_format_name, want.width, want.height)), records[0])
        name = 'template:'+mesh+'/'+r['file']
        blobs[name] = outfit_compose.TextureBlob(read_blob(r), r['texture']['width'], r['texture']['height'], r['texture']['rd_format_name'],
                                                 [dict(m) for m in r['texture']['mips']])
        return name
    items, program_meshes = [], {p[0] for p in assigned if len(p) > 2}
    for sid, value, mesh, default_file, filename, part in wanted:
        resource = resource_of(default_file, mesh)
        # A value leaving the slot to the template binds the template's texture as its variant.
        if resource is not None and filename is None:filename = template_texture(mesh, resource, default_file)
        if resource is None or filename is None:plan.warn('variant_unplaced:'+(filename or default_file)); continue
        new = 'outfit:'+appearance['id']+'/'+mesh
        found = [None] if part is None else [group_blocks[part[0], k] for k, layout in enumerate(layouts[part[0]])
                                             if like[part[0]][k] < own[part[0]] and part[1] & set(layout[2])]
        if mesh in program_meshes and any(mixed_files(source, mesh, new, resource, b) for b in found):plan.warn('variant_unplaced:'+filename); continue
        try:blob = texture(filename)
        except ValueError:plan.warn('variant_unplaced:'+filename); continue
        items += [(sid, value, new, resource, filename, b) for f in found for b in variant_blocks(source, graph, mesh, new, resource, f, read_blob, texture(default_file), blob)]
    order = {s.id: i for i, s in enumerate(plan.settings)}
    variants, variant_textures = mod_settings.place_variants(appearance['id'], source, sorted(items, key=lambda i: order[i[0]]),
                                                             texture, put, plan.warn)
    settings = mod_settings.entry(plan, segments, variant_textures)
    if settings['settings']:
        write_settings(copy, appearance, settings)
        if variants:source['texture_variants'] = source.get('texture_variants', [])+variants
    for w in switches.ignored(plan, {s['id'] for s in settings['settings']}, planned):plan.warn(w)
    warnings += [w for w in plan.warnings if w.split(':', 1)[0] in mod_settings.REPORTED and w not in warnings]
    return write_package(package, copy, appearance, cloned, hidden, warnings, progress)
