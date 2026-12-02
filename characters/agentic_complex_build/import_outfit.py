#!/usr/bin/env python3
"""Import an EFMI mod as a new imported appearance of one character and emit a validated package.

Each mod component is matched to a template mesh by the CRC-32C of the mesh's index bytes, and drawn as efmi_mod evaluates
the mod's command lists at their defaults: a component that brings its own index and vertex buffers and differs from the
template replaces the draws of its submesh with its geometry (efmi_geometry), one draw per group of its segments, and every
other mesh that gets a mod texture is cloned with the template's own index and vertex bytes. The mod's switches become
interaction/mod-settings.json (mod_settings): the segments and texture variants the runtime switches. None of the mod's shaders or
scripts runs. An EFF (Endfield Framework) format 3 mod instead replaces each template mesh it names with its parts (compose_eff).
The output is a NEW directory; the input package is never modified. Standard library only: this module ships in the app's
content.
"""
from array import array
from pathlib import Path
import argparse
import dataclasses
from datetime import datetime, timezone
from functools import partial
import itertools
import json
import math
import re
import struct
import zlib

import numpy as np

from character import pack_rows
from character_library import Package, read_json, write_json, need
import native_bundle
import pool_codec
import vulkan_outfit
from .common import canonical_json, reference as ref, sha256_bytes, sha256_file
from . import eff_mod, efmi_geometry, efmi_mod, mesh_codec, mod_settings, outfit_compose, texture_dhash, texture_mips
from .package_copy import bump_patch, bundle_files, cloned_ref, finish, new_output, staged

# skins-R1 LAYOUT.json (endfield-efmi-layout/v1) without its per-sample measurements and evidence pointers.
LAYOUT = {'schema': 'endfield-efmi-layout/v1',
          'date': '2026-11-15',
          'scope': 'skins-R1 samples A (si103) and B (maid) vs birch package persona-20261115; metadata only (no mesh/texture/ini '
                   'content).',
          'template_channels': {'0': [{'format': 'R32G32B32_SFLOAT', 'stride': 12}],
                                '1': [{'format': 'R32G32B32_SFLOAT', 'stride': 12}, {'format': 'R32_SFLOAT', 'stride': 4}],
                                '2': [{'format': 'R32G32B32A32_SFLOAT', 'stride': 16}],
                                '3': [{'format': 'R32G32B32A32_SFLOAT', 'stride': 16}],
                                '4': [{'format': 'R32G32_SFLOAT', 'stride': 8}],
                                '5': [{'format': 'R32G32B32A32_SFLOAT', 'stride': 16}, {'format': 'R32G32_SFLOAT', 'stride': 8}],
                                '6': [{'format': 'R32G32_SFLOAT', 'stride': 8}],
                                '8': [{'format': 'R32G32B32A32_SFLOAT', 'stride': 16}],
                                '9': [{'format': 'R32G32B32_SFLOAT', 'stride': 12}],
                                '10': [{'format': 'R32G32B32_SFLOAT', 'stride': 12}],
                                '11': [{'format': 'R32G32B32A32_SFLOAT', 'stride': 16}],
                                '12': [{'format': 'R32G32B32A32_SFLOAT', 'stride': 16}],
                                '13': [{'format': 'R32G32B32A32_UINT', 'stride': 16}]},
          'semantic_to_source_channel': [{'buffer': 'VB0',
                                          'semantic': 'POSITION0',
                                          'format': 'R32G32B32_FLOAT',
                                          'source_channel': 0,
                                          'convert': 'copy',
                                          'status': 'ok'},
                                         {'buffer': 'VB0',
                                          'semantic': 'ENCODEDDATA0',
                                          'format': 'R32_UINT',
                                          'source_channel': 1,
                                          'convert': 'copy_bits',
                                          'status': 'ok: normal+flag bits equal T9 ch1, tangent bits re-encoded (R1a Q4)'},
                                         {'buffer': 'VB0',
                                          'semantic': 'UNKNOWN0',
                                          'format': 'R8G8B8A8_UINT',
                                          'source_channel': None,
                                          'convert': 'use_original_channel_if_unmodified',
                                          'status': 'unresolved encoding (R1a Q4)'},
                                         {'buffer': 'VB0',
                                          'semantic': 'NORMAL0',
                                          'format': 'R32G32B32_FLOAT',
                                          'source_channel': 1,
                                          'convert': 'pack_octahedral_10_10_10_2',
                                          'status': 'not implemented'},
                                         {'buffer': 'VB1',
                                          'semantic': 'TEXCOORD0',
                                          'format': 'R32G32_FLOAT',
                                          'source_channel': 4,
                                          'convert': 'copy',
                                          'status': 'ok: no V flip'},
                                         {'buffer': 'VB1',
                                          'semantic': 'TEXCOORD1',
                                          'format': 'R32G32_FLOAT',
                                          'source_channel': 5,
                                          'convert': 'copy',
                                          'status': 'ok'},
                                         {'buffer': 'VB1',
                                          'semantic': 'UNKNOWN0',
                                          'format': 'R32G32_UINT',
                                          'source_channel': 5,
                                          'convert': 'use_original_channel_if_unmodified',
                                          'status': 'unresolved: all zero in B C0/C12'},
                                         {'buffer': 'VB1',
                                          'semantic': 'COLOR0',
                                          'format': 'R8G8B8A8_SNORM',
                                          'source_channel': 3,
                                          'convert': 'ignore',
                                          'status': 'unresolved: T9 has no ch3; template uses ch3 only in vfx materials'},
                                         {'buffer': 'VB1_LOD1',
                                          'semantic': 'TEXCOORD0',
                                          'format': 'R32G32_FLOAT',
                                          'source_channel': 4,
                                          'convert': 'lod1_only',
                                          'status': 'ignored for lod0'},
                                         {'buffer': 'VB1_LOD1',
                                          'semantic': 'TEXCOORD1',
                                          'format': 'R32G32_FLOAT',
                                          'source_channel': 5,
                                          'convert': 'lod1_only',
                                          'status': 'ignored for lod0'},
                                         {'buffer': 'VB1_LOD1',
                                          'semantic': 'TEXCOORD4',
                                          'format': 'R32G32_FLOAT',
                                          'source_channel': 8,
                                          'convert': 'lod1_only',
                                          'status': 'ignored for lod0'},
                                         {'buffer': 'VB2',
                                          'semantic': 'BLENDWEIGHTS0',
                                          'format': 'R16G16B16A16_UNORM',
                                          'source_channel': 12,
                                          'convert': 'unorm16_to_f32',
                                          'status': 'ok'},
                                         {'buffer': 'VB2',
                                          'semantic': 'BLENDWEIGHTS0',
                                          'format': 'R32G32B32A32_FLOAT',
                                          'source_channel': 12,
                                          'convert': 'copy',
                                          'status': 'cpu_posed component only'},
                                         {'buffer': 'VB2',
                                          'semantic': 'BLENDINDICES0',
                                          'format': 'R16G16B16A16_UINT',
                                          'source_channel': 13,
                                          'convert': 'merged_skeleton_remap_u16_to_u32',
                                          'status': 'ok (Q6)'},
                                         {'buffer': 'IB',
                                          'semantic': 'INDEX0',
                                          'format': 'R16_UINT',
                                          'source_channel': 'indices',
                                          'convert': 'copy_u16',
                                          'status': 'ok'},
                                         {'buffer': 'IB',
                                          'semantic': 'INDEX0',
                                          'format': 'R32_UINT',
                                          'source_channel': 'indices',
                                          'convert': 'copy_u32',
                                          'status': 'ok'}],
          'fill_rules': [{'channels': [2, 8, 9, 10, 11],
                          'rule': 'replicate the template constant from source/manifest.json missing_channels for the same (mesh, '
                                  'material, pass) to the mod vertex count',
                          'template_constants': [{'channel': 2, 'value': [0.0, 0.0, 0.0, 1], 'entries': 25},
                                                 {'channel': 6, 'value': [0.0, 0.0], 'entries': 1},
                                                 {'channel': 8, 'value': [0.0, 0.0, 0.0, 1], 'entries': 31},
                                                 {'channel': 9, 'value': [0.0, 0.0, 0.0], 'entries': 11},
                                                 {'channel': 10, 'value': [0.0, 0.0, 0.0], 'entries': 11},
                                                 {'channel': 11, 'value': [0.0, 0.0, 0.0, 1], 'entries': 3}]},
                         {'channels': [1],
                          'rule': 'VB0 ENCODEDDATA0 bits copied as-is; if the field is UNKNOWN0 (B C2/C8) or the component is unmodified, '
                                  'use the original channel01 buffer'},
                         {'channels': [12], 'rule': 'UNORM16/65535 -> float4; VB2 stride 8 (indices only) -> (1,0,0,0)'},
                         {'channels': [13], 'rule': 'merged-skeleton remap (mapping_rules.bone_index) then widen u16 -> u32'},
                         {'channels': [6], 'rule': 'unresolved: CharacterOutline uses generated channel6-f32.bin; generation not found'},
                         {'channels': [3], 'rule': 'unresolved: mod COLOR0 vs template constant (vfx materials only)'}],
          'mapping_rules': {'component_to_mesh': ['look up ib_hash in the region-hash table of all original Mesh submeshes',
                                                  'several hits: prefer most POSITION-equal vertices, then non-vfxpart (cloth_05/06/08/09 '
                                                  'share IB with vfxpart_03/01/04/02)',
                                                  'TextureOverride with empty draw list or Hide section -> hidden',
                                                  'cpu_posed components (B C15/C16, brow) are not drawn from mod buffers'],
                            'bone_index': ['g = BLENDINDICES value (merged skeleton id)',
                                           'find c with vg_offset[c] <= g < vg_offset[c]+vg_count[c] (ini '
                                           '$Pool_MergedSkeleton_Component_VertexGroupOffsets/Counts)',
                                           'bone = original mesh of c, bone l = g - vg_offset[c]; palette order == original m_BindPose '
                                           'order (verified 23/23 meshes)',
                                           'target index = position of that bone path in the target palette; append missing bones '
                                           '(bindpose from any palette mesh; cross-mesh max diff 2.5e-6)',
                                           'never use g - own vg_offset (naive): errors up to 1561 mm in a synthetic pose'],
                            'index_width': 'R16 or R32 per Components.buf / ini format; >65535 vertices (A cloth_01 86663, B C3 304571) '
                                           'need 32-bit indices'},
          'ib_hash': {'usable': True,
                      'algorithm': 'CRC-32C (Castagnoli, init 0) over m_IndexBuffer[firstByte : firstByte + 2*indexCount] of one submesh '
                                   '(raw u16 LE); no D3D11_BUFFER_DESC',
                      'hits': {'A': 20, 'B': 28},
                      'whole_buffer_plus_desc_hits': 0,
                      'caveats': ['identical IB in cloth_05/06/08/09 and vfxpart_03/01/04/02',
                                  'face/iris/eyeshadow/brow lod0 == lod1, cloth_09 lod1 == lod2',
                                  'A TextureOverrideSiFreePlayablePosition_* hashes are not IB hashes',
                                  'A LOD1 entries map to *_lod1 meshes that are not in our palette']},
          'textures': {'all_mips': 1,
                       'size_check': 'header-derived size == file size for 63/63',
                       'note': 'see R1b-mapping.md Q7 for per-file template resource names'}}
MAP_SCHEMA = 'endfield-outfit-map/v1'
VERTEX_STREAMS = ('ib', 'vb0', 'vb1', 'vb2', 'vb3')
# EFMI-Tools texture file names: `Components-<ids> t=<original texture hash> <format tag>.dds`.
TEXTURE_HASH = re.compile(r'\bt=([0-9a-f]{8})\b', re.IGNORECASE)
FORMAT_TAGS = {'bc7-srgb': 'BC7_SRGB_BLOCK', 'bc7-linear': 'BC7_UNORM_BLOCK', 'bc5-linear': 'BC5_UNORM_BLOCK'}
# A texture handed to another mod's namespace (RabbitFx): `<IB hash>-<index count>-<first index>-<semantic>Map.dds`.
EXTERNAL_NAME = re.compile(r'([0-9a-f]{8})-\d+-\d+-(diffuse|light|normal)map\.dds', re.IGNORECASE)
# The semantic a `this` texture's resource or file is named by (`Resource_Component4_LightMap`, `Components-4-8 Light.dds`).
SEMANTIC_NAME = re.compile(r'(?<![a-z])(diffuse|light|normal)(?:map)?(?![a-z])', re.IGNORECASE)
# The slots RabbitFX's rewritten character shaders read the material's maps from (its SetTextures: Diffuse, Lightmap, Normalmap).
RABBITFX_SLOTS = {'ps-t70': 'diffusemap', 'ps-t71': 'lightmap', 'ps-t72': 'normalmap'}
HINTS_FILE = 'efmi-slot-hints.json'
HINTS_SCHEMA = 'endfield-efmi-slot-hints/v1'
# The variables the mod's command lists are evaluated with: the game draws level 0.
LOD0 = {'$lod_level': 0}
DXGI_CODES = {name: code for code, name in outfit_compose.DXGI_FORMATS.items()}
# A filter's match_format (a DXGI name without DXGI_FORMAT_) -> rd_format_name.
DXGI_NAMES = {'BC7_UNORM': 'BC7_UNORM_BLOCK', 'BC7_UNORM_SRGB': 'BC7_SRGB_BLOCK', 'BC5_UNORM': 'BC5_UNORM_BLOCK', 'BC6H_UF16': 'BC6H_UFLOAT_BLOCK',
              'BC3_UNORM': 'BC3_UNORM_BLOCK', 'BC3_UNORM_SRGB': 'BC3_SRGB_BLOCK', 'R8G8B8A8_UNORM': 'R8G8B8A8_UNORM',
              'R8G8B8A8_UNORM_SRGB': 'R8G8B8A8_SRGB'}
LOD1_FILE = 'efmi-lod1-bones.json'
LOD1_SCHEMA = 'endfield-efmi-lod1-bones/v1'
PASS_FILE = 'efmi-pass-table.json'
PASS_SCHEMA = 'endfield-efmi-pass-table/v1'
# A draw stage's SPIR-V file: <family>/lod0-p<platform>-e<entry>-slot<stage>.spv.
PROGRAM_ENTRY = re.compile(r'-e(\d+)-slot\d+\.spv$')


# Slicing-by-4 folded into two 16-bit tables: one step takes a little-endian word into the register.
_T = [np.array(efmi_geometry.CRC32C_TABLE, np.uint32)]
for _ in range(3):_T.append((_T[-1] >> 8) ^ _T[0][_T[-1] & 0xFF])
_X = np.arange(1 << 16, dtype=np.uint32)
CRC32C_LO, CRC32C_HI = _T[3][_X & 0xFF] ^ _T[2][_X >> 8], _T[1][_X & 0xFF] ^ _T[0][_X >> 8]
del _T, _X
# Inputs of at least LANES*LANE_MIN bytes run as LANES equal segments at once.
CRC32C_LANES, CRC32C_LANE_MIN = 1024, 64


def gf2_apply(cols, x):
    """The 32-bit linear map whose image of bit i is cols[i], applied to x."""
    out, i = 0, 0
    while x:
        if x & 1:out ^= cols[i]
        x >>= 1; i += 1
    return out


def zero_bytes(n):
    """The map of the CRC register over n zero bytes (without the pre/post inversion), as images of its 32 bits."""
    step, out = [efmi_geometry.CRC32C_TABLE[(1 << i) & 0xFF] ^ ((1 << i) >> 8) for i in range(32)], [1 << i for i in range(32)]
    while n:
        if n & 1:out = [gf2_apply(step, c) for c in out]
        n >>= 1
        if n:step = [gf2_apply(step, c) for c in step]
    return out


def crc32c_lanes(data, crc):
    """(register after the longest prefix of `data` that splits into CRC32C_LANES segments of whole words, the rest of `data`)
    from register `crc`. Without the inversion the register is linear in its start and the bytes: over A then B it is
    zero_bytes(len B)(register over A) ^ (register over B from 0). Segment 0 starts from `crc`, the others from 0; segments are
    then joined in pairs, each pair a segment twice as long, until one is left."""
    m = len(data)//CRC32C_LANES//4
    s = np.zeros(CRC32C_LANES, np.uint32); s[0] = crc
    words = np.frombuffer(data, '<u4', CRC32C_LANES*m).reshape(CRC32C_LANES, m)
    for j in range(m):
        s ^= words[:, j]; s = CRC32C_LO[s & 0xFFFF] ^ CRC32C_HI[s >> 16]
    bits = (np.arange(256)[:, None] >> np.arange(8) & 1).astype(bool)
    shift = zero_bytes(4*m)
    while len(s) > 1:
        t = np.bitwise_xor.reduce(np.where(bits, np.array(shift, np.uint32).reshape(4, 1, 8), np.uint32(0)), axis=2)
        a = s[0::2]
        s = t[0][a & 0xFF] ^ t[1][a >> 8 & 0xFF] ^ t[2][a >> 16 & 0xFF] ^ t[3][a >> 24] ^ s[1::2]
        shift = [gf2_apply(shift, c) for c in shift]
    return int(s[0]), data[CRC32C_LANES*m*4:]


def crc32c(data, crc=0):
    """Standard CRC-32C (Castagnoli) continued from `crc`, which XXMI calls with seed 0 as the hash of one submesh's index range."""
    if len(data) >= CRC32C_LANES*CRC32C_LANE_MIN:
        crc, data = crc32c_lanes(data, crc ^ 0xFFFFFFFF)
        crc ^= 0xFFFFFFFF
    return efmi_geometry.crc32c(data, crc)


def positions(raw, stride):
    """The float3 at offset 0 of each `stride`-byte vertex."""
    return [struct.unpack_from('<3f', raw, i) for i in range(0, len(raw)-stride+1, stride)]


def choose(candidates, equal):
    """The candidate with the most POSITION-equal vertices, then the one that is not a vfxpart; None while still tied."""
    best = max(equal.get(m, 0) for m in candidates)
    top = [m for m in candidates if equal.get(m, 0) == best]
    plain = [m for m in top if 'vfxpart' not in m]
    if len(top) == 1:return top[0]
    return plain[0] if len(plain) == 1 else None


def geometry(points, template):
    if points is None:return 'unknown'
    if len(points) == len(template) and points == template:return 'unmodified'
    return 'subset_of_original' if set(points) <= set(template) else 'modified'


def visible_in(appearances, base, appearance_id):
    """A kept mesh's appearance list once `appearance_id` shows it wherever `base` does; None (every appearance) stays None."""
    if appearances is None or base not in appearances:return appearances
    return appearances+[appearance_id]


def fingerprint(mod):
    """sha256 over the (path, sha256) list of the inis and every file they name, sorted by path."""
    return file_fingerprint(mod.root, {*mod.inis, *mod.files.values()})


def file_fingerprint(root, paths):
    """sha256 over the (path relative to `root`, sha256) list of `paths`, sorted by path."""
    rows = sorted([p.relative_to(root).as_posix(), sha256_file(p)] for p in paths)
    return sha256_bytes(canonical_json(rows))


def bound_buffer(mod, override, values, stream):
    """The mod buffer `override` binds to `stream` (ib, vb0, ...), or None when it binds none of the mod's buffers there."""
    for e in override.lines:
        if e.key != stream or not efmi_mod.active(e, values):continue
        name = efmi_mod.target(e.value)
        key = next((k for k in mod.buffers if name in (('resource_'+k).lower(), ('resource'+k).lower())), None)
        return key if key is not None and mod.buffers[key].filename in mod.files else None
    return None


def mod_positions(mod, override, values, component=None):
    """The POSITION of each vertex in the vb0 buffer `override` (or its evaluated `component`) binds, or None when it binds none
    of the mod's buffers."""
    if component is not None:
        s = next((s for s in component.streams if s.slot == 'vb0'), None)
        name = s and (s.base_file if s.rw else s.file)
        if name not in mod.files or s.stride < 12:return None
        raw = mod.files[name].read_bytes()
        return positions(raw, s.stride) if len(raw) % s.stride == 0 else None
    key = bound_buffer(mod, override, values, 'vb0')
    if key is None:return None
    raw, stride, _, _ = efmi_mod.read_buffer(mod, key)
    return positions(raw, stride) if stride >= 12 else None


def mod_regions(mod, override, values, draws, component=None):
    """The CRC-32C a template region would hash to of each index range `draws` take from the mod's own index buffer, the one
    `override` (or its evaluated `component`) binds."""
    if component is not None:
        ib = component.ib or {}
        if ib.get('file') not in mod.files:return []
        width, raw = efmi_geometry.INDEX_FORMATS.get(ib.get('format')), mod.files[ib['file']].read_bytes()
    else:
        key = bound_buffer(mod, override, values, 'ib')
        if key is None:return []
        # An index buffer's format sets its width; exporters often write no stride for it.
        width = {'DXGI_FORMAT_R16_UINT': 2, 'DXGI_FORMAT_R32_UINT': 4}.get(mod.buffers[key].format.upper(), mod.buffers[key].stride)
        raw = mod.files[mod.buffers[key].filename].read_bytes()
    if width not in (2, 4) or len(raw) % width:return []
    indices = struct.unpack(f'<{len(raw)//width}{"H" if width == 2 else "I"}', raw)
    crcs = []
    for d in draws:
        part = indices[d.first:d.first+d.count]
        # Template regions hash their u16 index bytes.
        if part and max(part) < 65536:crcs.append('%08x' % crc32c(struct.pack(f'<{len(part)}H', *part)))
    return crcs


def material_variants(source, mesh, draws=None):
    """Resource name -> material -> texture record of every encoded texture `mesh`'s draws (of `draws`, by default the
    source's) sample, in draw order."""
    out = {}
    for d in source['draws'] if draws is None else draws:
        if d['mesh'] != mesh:continue
        for r in d['resources']:
            if r['category'] == 'separate_images' and r.get('file') and r.get('texture', {}).get('rd_format_name'):
                out.setdefault(r['names'][0], {}).setdefault(d['material'], r['texture'])
    return out


def material_textures(source, mesh):
    """Resource name -> texture record of every encoded texture `mesh`'s draws sample, its first material's of a shared name."""
    return {n: next(iter(m.values())) for n, m in material_variants(source, mesh).items()}


def sized(blob, texture):return (texture['width'], texture['height']) == (blob.width, blob.height)


def shaped(blob, texture):return texture['width']*blob.height == texture['height']*blob.width


def fitting(materials, blob):
    """The materials (material -> texture of one resource name) whose texture `blob` replaces: those of its size, else of its
    aspect, else all."""
    return [m for m, t in materials.items() if sized(blob, t)] or [m for m, t in materials.items() if shaped(blob, t)] or list(materials)


def match_components(mod, source, palette, read_blob, mapping, values, components=None, switched=()):
    """(receipt rows, mesh -> its drawn override, hidden meshes, component id -> mesh) of the mod's level-0 overrides.

    The hash of a level-0 override is a template region's CRC; a stale one, which the game no longer draws, is level 0 when its
    match_index_count is a template region's index count, and is placed by the CRC of the mod's own index buffer, then by the
    template mesh holding most of its positions. What a component draws and binds is its evaluated Component of `components`
    (efmi_mod.components; the mod's own by default); an override without a component id is read by `values` alone. A component
    of mod geometry that draws nothing at the defaults and is in `switched` (drawn at a switch's value) hides its mesh, its row
    marked switch_only."""
    components = mod.components if components is None else components
    meshes = [m['mesh'] for m in palette['meshes'] if not m['mesh'].startswith('outfit:')]
    regions, crcs, counts = {}, {}, {}
    for d in source['draws']:
        if d['mesh'] not in meshes or d['index_component_bytes'] != 2:continue
        key = d['indices']['sha256']
        if key not in crcs:crcs[key] = '%08x' % crc32c(read_blob(d['indices']))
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
    def evaluated(o):return components.get(o.component) if o.component is not None else None
    def calls_of(o):
        c = evaluated(o)
        return c.segments if c is not None else [d for d in o.draws if efmi_mod.active(d.entry, values)]
    def ranges(o):return [d for d in calls_of(o) if d.count is not None and d.first is not None]
    if mod.overrides and not any(o.hash in regions or set(mod_regions(mod, o, values, ranges(o), evaluated(o))) & set(regions) for o in mod.overrides):
        everywhere = set().union(*map(point_set, drawable))
        if not any(p in everywhere for o in mod.overrides for p in mod_positions(mod, o, values, evaluated(o)) or ()):
            raise ValueError('not_this_character:没有一个组件的哈希或顶点位置属于这个角色')
    files = {s.name.lower() for s in mod.sections if s.get('filename')}
    top = {}
    for o in mod.overrides:
        if o.component is not None and o.index_count is not None:top[o.component] = max(top.get(o.component, 0), o.index_count)
    rows, drawn, hidden, by_component = [], {}, set(), {}
    for o in mod.overrides:
        row = dict(section=o.section, component=o.component, hash=o.hash); rows.append(row)
        # A stale hash is level 0 only with a template region's index count, the largest of its component's sections.
        if o.hash not in regions and o.index_count is not None and (o.index_count not in counts or o.index_count < top.get(o.component, 0)):
            row['action'] = 'skipped_lod'; continue
        component = evaluated(o)
        calls = calls_of(o)
        real = ranges(o)
        chosen = mapping.get('components', {}).get(str(o.component)) if o.component is not None else None
        if chosen is not None and chosen not in meshes:raise ValueError('unmapped_component:'+o.section)
        candidates = [chosen] if chosen else regions.get(o.hash, [])
        if not candidates and real:
            pool = sorted(counts[o.index_count]) if o.index_count is not None else drawable
            if found := sorted({m for crc in mod_regions(mod, o, values, real, component) for m in regions.get(crc, []) if m in pool}):
                candidates = found; row['matched_by'] = 'index_buffer'
            elif found := set(mod_positions(mod, o, values, component) or ()):
                overlap = {m: len(found & point_set(m)) for m in pool}
                if (mesh := choose(pool, overlap)) and overlap[mesh]:candidates = [mesh]; row['matched_by'] = 'positions'
        # Without a draw call of its own, a component that binds mod buffers replaces only some vertex streams.
        streams_only = not real and (any(s.file or s.base_file for s in component.streams) or (component.ib or {}).get('file') if component is not None
                                     else any(e.key in VERTEX_STREAMS and efmi_mod.target(e.value) in files for e in o.lines))
        if not candidates:
            if real:raise ValueError('unmapped_component:'+o.section)
            # A stale hash without a draw is one the game no longer matches, so in the game its streams replace nothing.
            row['action'] = 'ignored'
            if streams_only:row['reason'] = 'stream_only'
            continue
        switch_only = streams_only and o.component in switched and has_geometry(mod, component)
        if streams_only and not switch_only:raise ValueError('unsupported_geometry:stream_only:'+o.section)
        if calls and not real:row['action'] = 'skipped_cpu_posed'; continue
        reaches = any(e.key == 'run' or e.value.lower().startswith('ref commandlist') for e in o.lines)
        if not real and not switch_only and (o.keys.get('handling') or '').lower() != 'skip' and not reaches:row['action'] = 'ignored'; continue
        found = mod_positions(mod, o, values, component) if real or switch_only else None
        equal = {m: sum(a == b for a, b in zip(found, points(m))) for m in candidates} if found and len(candidates) > 1 else {}
        mesh = choose(candidates, equal)
        if mesh is None:raise ValueError('unmapped_component:'+o.section)
        row['mesh'] = mesh
        if o.component is not None:by_component.setdefault(o.component, mesh)
        if real:
            row.update(action='kept', geometry=geometry(found, points(mesh))); drawn.setdefault(mesh, o)
        else:
            row['action'] = 'hidden'; hidden.add(mesh)
            if switch_only:row['reason'] = 'switch_only'
    return rows, drawn, hidden-set(drawn), by_component


def program(source, mesh, family=False):
    """The programs `mesh` is drawn with, or with `family` the shader folders they come from; its materials when no draw names one."""
    draws = [d for d in source['draws'] if d['mesh'] == mesh]
    stages = {s['source_spirv'] for d in draws for s in d.get('stages', []) if s.get('source_spirv')}
    if not stages:return tuple(sorted({d['material'] for d in draws}))
    return tuple(sorted({Path(s).parent.name for s in stages} if family else stages))


def slot_key(source, mesh, slot):
    # A ps-t register belongs to one compiled program; a semantic holds across the variants of a shader.
    return program(source, mesh, family=not slot.startswith('ps-t')), slot


def hint_name(programs):
    """The slot hint table's name of a slot_key program tuple."""
    return '|'.join(programs)


def config_table(name, schema, reason, presentation_dir=None, pack=None):
    """The config table in presentation_dir/interaction that `pack` (the presentation document there) lists; without one
    no hints."""
    path = None if pack is None else pack_rows.find(presentation_dir, pack, 'interaction', name)
    if path is None:return dict(characters={})
    table = json.loads(path.read_bytes())
    if table.get('schema') != schema:raise ValueError(reason)
    return table


def slot_hints(character, presentation_dir=None, pack=None):
    """Program (or shader family) name -> slot -> resource that sample mods showed for `character` (efmi_slot_hints.py)."""
    return config_table(HINTS_FILE, HINTS_SCHEMA, 'invalid_slot_hints', presentation_dir, pack)['characters'].get(character, {})


def lod1_bones(character, presentation_dir=None, pack=None):
    """LOD1 submesh region hash -> {lod1_mesh, lod0_mesh, index_count, bones} of `character`, bone i of the lod1 mesh being
    bone bones[i] of the lod0 mesh's palette."""
    return config_table(LOD1_FILE, LOD1_SCHEMA, 'invalid_lod1_bones', presentation_dir, pack)['characters'].get(character, {})


def pass_table(presentation_dir=None, pack=None):
    """Program (<family>/e<entry>) -> the D3D11 facts EFMI mods test of it (efmi_pass): its pass, ps_cb, vs_cb and ps_t; {}
    without a table."""
    return config_table(PASS_FILE, PASS_SCHEMA, 'invalid_efmi_pass_table', presentation_dir, pack).get('programs', {})


def pass_program(table, draw):
    """The `table` program `draw` runs: the row of its stages' SPIR-V digests, else the <family>/e<entry> their files name;
    None for one the table does not hold."""
    stages = draw.get('stages', [])
    digests = sorted(s['source_spirv_sha256'] for s in stages if s.get('source_spirv_sha256'))
    found = [k for k, row in table.items() if digests and sorted(row.get('source_spirv_sha256', ())) == digests]
    if len(found) == 1:return found[0]
    names = {Path(s['source_spirv']).parent.name+'/e'+m.group(1) for s in stages if (m := PROGRAM_ENTRY.search(s.get('source_spirv') or ''))}
    return names.pop() if len(names) == 1 and next(iter(names)) in table else None


def pass_facts(source, mesh, table):
    """Program -> (ps-tN -> DXGI code of the template texture its row names there, None for one of no known format; the
    efmi_mod.Run cb_sizes of its row) of each `table` program `mesh`'s draws run."""
    out = {}
    for d in source['draws']:
        program = pass_program(table, d) if d['mesh'] == mesh else None
        if program is None or program in out:continue
        own = {r['names'][0]: DXGI_CODES.get(r.get('texture', {}).get('rd_format_name')) for r in d['resources']
               if r['category'] == 'separate_images' and r.get('file')}
        row = table[program]
        out[program] = ({'ps-t'+n: own.get(name) for n, name in row['ps_t'].items()},
                        {stage: {int(n): size for n, size in row[stage+'_cb'].items()} for stage in ('ps', 'vs')})
    return out


def pass_segments(component, passes, plain):
    """`component` whose segments also hold the ps-t slots each program's evaluation (program -> Component) binds at the same
    draw call, the n-th of its (first, count), as `<program>|ps-tN`; their own ps-t slots stay only where `plain`, a draw of
    the mesh running no program of the table."""
    calls = {p: {} for p in passes}
    for p, c in passes.items():
        for s in c.segments:calls[p].setdefault((s.first, s.count), []).append(s)
    seen, segments = {}, []
    for s in component.segments:
        n = seen[s.first, s.count] = seen.get((s.first, s.count), -1)+1
        textures = {slot: c for slot, c in s.textures.items() if plain or not slot.startswith('ps-t')}
        for p, found in calls.items():
            if n < len(found.get((s.first, s.count), ())):
                textures.update({p+'|'+slot: c for slot, c in found[s.first, s.count][n].textures.items() if slot.startswith('ps-t')})
        segments.append(dataclasses.replace(s, textures=textures))
    return dataclasses.replace(component, segments=segments)


def bone_sources(components, by_component, lod1):
    """Component id -> its template mesh, or (lod0 mesh, bone order) for a LOD1 component that `lod1` (lod1_bones) knows, for
    merged-skeleton bone ids; a LOD1 component is never drawn."""
    out = dict(by_component)
    for cid, c in components.items():
        if cid not in out and c.hash in lod1:out[cid] = (lod1[c.hash]['lod0_mesh'], lod1[c.hash]['bones'])
    return out


def program_hints(source, mesh, hints):
    """Slot -> resource that `hints` names for `mesh`'s shader family and, over it, for its programs."""
    return {**hints.get(hint_name(program(source, mesh, family=True)), {}), **hints.get(hint_name(program(source, mesh)), {})}


def slot_formats(source, mesh, hints):
    """ps-tN -> DXGI code of the template texture that `hints` puts in each ps-t slot of `mesh`'s programs, other slots
    unbound; None when the table names no ps-t slot of them, which leaves every slot's format unknown."""
    own = material_textures(source, mesh)
    found = {s: DXGI_CODES[own[r]['rd_format_name']] for s, r in program_hints(source, mesh, hints).items()
             if s.startswith('ps-t') and r in own and own[r]['rd_format_name'] in DXGI_CODES}
    return found or None


def dds_format(path):
    """The rd_format_name a DDS header names, by read_dds's rules, or None for a file it refuses by its header."""
    with Path(path).open('rb') as f:head = f.read(148)
    if len(head) < 128 or head[:4] != b'DDS ':return None
    fourcc = head[84:88]
    if fourcc == b'DX10':return outfit_compose.DXGI_FORMATS.get(struct.unpack_from('<I', head, 128)[0]) if len(head) == 148 else None
    if fourcc in efmi_mod.FOURCC_FORMATS:return efmi_mod.FOURCC_FORMATS[fourcc]
    if fourcc == b'\0\0\0\0' and struct.unpack_from('<I', head, 80)[0] & 0x40 and struct.unpack_from('<5I', head, 88) == efmi_mod.RGBA_MASKS:
        return 'R8G8B8A8_UNORM'
    return None


def evaluate(mod, source, by_component, hints, base, values=LOD0, table=None):
    """Component id -> Component at the defaults with `values` over them, each component of a mesh in `by_component` with the
    slot formats of its mesh, the others as in `base` (evaluated with no slot format known); one of a mesh whose draws run
    programs of `table` (pass_table) also binds what each program's evaluation with its row's facts binds (pass_segments)."""
    out = dict(base)
    formats = {cid: slot_formats(source, mesh, hints) for cid, mesh in by_component.items()}
    for key in {tuple(sorted(f.items())) for f in formats.values() if f}:
        found = efmi_mod.components(mod, values, dict(key))
        out.update({cid: found[cid] for cid, f in formats.items() if f and tuple(sorted(f.items())) == key})
    runs = {}
    for cid, mesh in by_component.items():
        facts = pass_facts(source, mesh, table or {})
        if not facts or cid not in out:continue
        passes = {}
        for program, (slots, sizes) in facts.items():
            key = json.dumps([sorted(slots.items()), sizes], sort_keys=True)
            if key not in runs:runs[key] = efmi_mod.components(mod, values, slots, sizes)
            if cid in runs[key]:passes[program] = runs[key][cid]
        out[cid] = pass_segments(out[cid], passes, any(pass_program(table, d) is None for d in source['draws'] if d['mesh'] == mesh))
    return out


def texture_targets(mod, drawn, hidden, by_component, values, components=None, groups=None):
    """(file -> places it is bound to, (file, mesh) -> slots, file -> original texture hash, warnings) of the mod's textures.

    A place is (mesh, None) for every draw of the mesh, or (mesh, (component, group)) for one group of a component whose geometry
    is imported, which `groups` (component id -> slot -> file of each of its groups) lists, and of a `<program>|ps-tN` slot
    (pass_segments) the place with the program after it, for the draws running it; a slot binding is the one file that holds the
    slot at a draw of the evaluated `components` (the mod's own by default)."""
    components = mod.components if components is None else components
    groups = groups or {}
    shown = {c: m for c, m in by_component.items() if m not in hidden}
    targets, slots, hashes, warnings = {}, {}, {}, []
    masks = {f'ps-t{register}' for register, _, _ in [*mod.cutouts.values(), *mod.clip_masks.values()]}
    def bind(filename, place, slot):
        program, _, own = slot.rpartition('|')
        # A cutout patch's or clipping custom shader's mask is its own resource, no texture of the template.
        if own in masks:return
        place = (*place, program) if program else place
        targets.setdefault(filename, set()).add(place); slots.setdefault((filename, place[0]), set()).add(slot)
        if slot in RABBITFX_SLOTS:slots[filename, place[0]].add(RABBITFX_SLOTS[slot])
    for c, mesh in shown.items():
        if c in groups:
            for g, bound in enumerate(groups[c]):
                for slot, filename in bound.items():bind(filename, (mesh, (c, g)), slot)
        elif c in components:
            for s in efmi_geometry.kept_segments(mod, components[c]):
                for slot, filename in efmi_geometry.slot_files(s.textures).items():bind(filename, (mesh, None), slot)
    resources = {}
    for s in mod.sections:
        if s.get('filename'):resources.setdefault(s.get('filename').replace('\\', '/'), s.name)
    # A `this` file is placed where a texture check binds it, by the segments' `hash:` slots.
    for h, filename in mod.textures:
        hashes.setdefault(filename, h)
        # The semantic stands in for a slot, as an external namespace texture's does.
        if semantic := SEMANTIC_NAME.search(resources.get(filename, '')) or SEMANTIC_NAME.search(Path(filename).stem):
            for p in targets.get(filename, ()):slots.setdefault((filename, p[0]), set()).add(semantic.group(1).lower()+'map')
    by_hash = {}
    for o in mod.overrides:
        if o.component in shown:by_hash.setdefault(o.hash, shown[o.component])
    for _, filename in mod.external_textures:
        name = EXTERNAL_NAME.fullmatch(Path(filename).name)
        if filename in targets or not name or name.group(1).lower() not in by_hash:continue
        mesh = by_hash[name.group(1).lower()]
        # The semantic stands in for the slot that the other mod binds it to.
        targets[filename] = {(mesh, None)}; slots[filename, mesh] = {name.group(2).lower()+'map'}
    warnings += ['external_namespace:'+f for _, f in mod.external_textures if f not in targets]
    warnings += ['texture_unbound:'+f for f in dict.fromkeys(f for _, f in mod.textures) if f not in targets]
    for filename in targets:
        if filename not in hashes and (match := TEXTURE_HASH.search(Path(filename).name)):hashes[filename] = match.group(1).lower()
    return targets, slots, hashes, warnings


def hashed_textures(source, mesh):
    """The resource of each template texture file of `mesh` that the runtime hashes, its first in draw order."""
    seen = set()
    for d in source['draws']:
        if d['mesh'] != mesh:continue
        for r in d['resources']:
            t = r.get('texture', {})
            if r['category'] != 'separate_images' or not r.get('file') or not t.get('mips') or t['rd_format_name'] not in DXGI_CODES or \
                    r['file'] in seen:continue
            seen.add(r['file'])
            yield r


def texture_hashes(source, mesh, read_blob):
    """3DMigoto hash -> resource names of `mesh`'s template textures: the CRC-32C of level 0 continued over the
    D3D11_TEXTURE2D_DESC the game creates the texture with (one slice, no multisampling, default usage, shader resource)."""
    out = {}
    for r in hashed_textures(source, mesh):
        t = r['texture']; m = t['mips'][0]
        # EFMI's texture_hash = 0 keeps 3DMigoto 1.2's length, width*height bytes, when level 0 is not shorter.
        size = t['width']*t['height'] if t['width']*t['height'] <= m['size'] else m['size']
        desc = struct.pack('<11I', t['width'], t['height'], t['mip_count'], 1, DXGI_CODES[t['rd_format_name']], 1, 0, 0, 8, 0, 0)
        out.setdefault('%08x' % crc32c(desc, crc32c(read_blob(r)[m['offset']:m['offset']+size])), set()).add(r['names'][0])
    return out


def texture_dhashes(source, mesh, read_blob, cache):
    """(resource name, rd_format_name, dHash) of each of `mesh`'s template textures that texture_hashes reads and
    texture_dhash decodes; `cache` keeps a file's dHash across meshes."""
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
    """The resources a `filter:<dHash>:<match_format>:<max distance>` slot binds of `dhashes` (texture_dhashes): those of the
    format with the least distance to the filter's dHash, all ties, none when that is above the max distance."""
    _, dhash, fmt, most = key.split(':')
    found = [(texture_dhash.distance(int(dhash, 16), h), n) for n, f, h in dhashes if not fmt or f == DXGI_NAMES.get(fmt)]
    best = min((d for d, _ in found), default=None)
    return set() if best is None or best > int(most) else {n for d, n in found if d == best}


def learn_textures(mod, source, read_blob, targets, slots, hashes):
    """(file -> TextureBlob of each file not unchanged on all its meshes, unchanged: file -> {mesh: resource},
    known: original hash or slot_key -> resources, claimed: mesh -> {(material, resource): hash}) from the files equal to a
    template texture; `targets` maps a file to its (mesh, group) places."""
    refs = {(d['mesh'], d['material'], r['names'][0]): r for d in source['draws'] for r in d['resources']
            if r['category'] == 'separate_images' and r.get('file') and r.get('texture', {}).get('rd_format_name')}
    level0 = {}
    def template_level0(r):
        if r['file'] not in level0:
            m = r['texture']['mips'][0]; level0[r['file']] = read_blob(r)[m['offset']:m['offset']+m['size']]
        return level0[r['file']]
    blobs, unchanged, known, claimed = {}, {}, {}, {}
    for filename in sorted(targets):
        if not targets[filename]:continue
        blob = efmi_mod.read_dds(mod.files[filename], mod.color_spaces.get(filename)); m0 = blob.mips[0]; data = blob.data[m0['offset']:m0['offset']+m0['size']]
        meshes = sorted({p[0] for p in targets[filename]})
        for mesh in meshes:
            same = [(m, n) for n, materials in material_variants(source, mesh).items() for m, t in materials.items()
                    if (t['rd_format_name'], t['width'], t['height']) == (blob.rd_format_name, blob.width, blob.height) and template_level0(refs[mesh, m, n]) == data]
            if not same:continue
            unchanged.setdefault(filename, {})[mesh] = same[0][1]
            for key in same:claimed.setdefault(mesh, {})[key] = hashes.get(filename)
            for k in [hashes.get(filename), *(slot_key(source, mesh, s) for s in slots.get((filename, mesh), ()))]:
                if k is not None:known.setdefault(k, set()).update(n for _, n in same)
        if set(unchanged.get(filename, {})) != set(meshes):blobs[filename] = blob
    return blobs, unchanged, known, claimed


def match_textures(mod, source, read_blob, drawn, hidden, by_component, mapping, values, hints, components=None, groups=None, programs=None):
    """(receipt rows, place -> {(material, resource name): TextureBlob}, warnings) for every texture file the mod binds.

    A file whose level 0 equals a template texture of a mesh is that texture unchanged there and is not applied; it teaches this
    mod's tables of original texture hash and of (program, slot) -> resource, which place the other files before the shape rule.
    `hints` (slot_hints) places by its slot a file that this mod's tables do not. Places are texture_targets'; of a resource
    name that several materials of a mesh sample, a file replaces the materials it fits (fitting). At a place of a program of
    `programs` (pass_table) a file takes the resources the program's row names at its registers there."""
    targets, slots, hashes, warnings = texture_targets(mod, drawn, hidden, by_component, values, components, groups)
    # A slot of a mod shader's own may hold a format no template texture has.
    unsupported = {f: targets.pop(f) for f in sorted(targets) if dds_format(mod.files[f]) is None}
    blobs, unchanged, known, claimed = learn_textures(mod, source, read_blob, targets, slots, hashes)
    variants = {}
    def kinds(mesh, program=None):
        """material_variants of `mesh`'s draws, of those running `program` when one is given."""
        if (mesh, program) not in variants:
            variants[mesh, program] = material_variants(source, mesh, None if program is None else
                                                        [d for d in source['draws'] if d['mesh'] == mesh and pass_program(programs, d) == program])
        return variants[mesh, program]
    def own_of(place, blob):
        """Resource name -> the texture of the first material at `place` whose texture `blob` would replace."""
        return {n: materials[fitting(materials, blob)[0]] for n, materials in kinds(*place[::2]).items()}
    def programmed(filename, place):
        """The resources of `place`'s draws that its program's row names at the registers the file is bound to there."""
        return {programs[place[2]]['ps_t'].get(own[4:]) for s in slots.get((filename, place[0]), ())
                for program, _, own in [s.rpartition('|')] if program == place[2]} & set(kinds(*place[::2]))
    def other_hash(mesh, key, h):
        found = claimed.get(mesh, {}).get(key)
        return bool(h and found and found != h)
    template_hashes, template_dhashes, dhash_cache = {}, {}, {}
    def hashed(filename, mesh):
        """The resources whose template texture of `mesh` has the hash of one of the file's `hash:` slots there, and those its
        `filter:` slots there name by dHash (filtered) or, where a filter names none, by the original hash in the file name."""
        bound = slots.get((filename, mesh), ())
        found, named = {s[5:] for s in bound if s.startswith('hash:')}, set()
        for s in bound:
            if not s.startswith('filter:'):continue
            if mesh not in template_dhashes:template_dhashes[mesh] = texture_dhashes(source, mesh, read_blob, dhash_cache)
            if near := filtered(template_dhashes[mesh], s):named |= near
            elif match := TEXTURE_HASH.search(Path(filename).name):found.add(match.group(1).lower())
        if found and mesh not in template_hashes:template_hashes[mesh] = texture_hashes(source, mesh, read_blob)
        return named | {n for h in found for n in template_hashes[mesh].get(h, ())}
    def candidates(filename, mesh, own, blob):
        """(resources, whether this mod's tables or the hints name them rather than the shape rule)."""
        if named := hashed(filename, mesh) & set(own):return named, True
        h = hashes.get(filename); keys = [slot_key(source, mesh, s) for s in slots.get((filename, mesh), ())]
        seen = set().union(*(known.get(k, set()) for k in [h, *keys] if k is not None)) & set(own)
        if seen:return seen, True
        family = hint_name(program(source, mesh, family=True))
        def hint(p, s):return hints.get(hint_name(p), {}).get(s) or hints.get(family, {}).get(s)
        # One program binds a resource at one register: where another file holds a lower register the table gives the same
        # resource, that register is the program's and this one is a slot the table does not know.
        lower = {(int(s[4:]), hint(*slot_key(source, mesh, s))) for (f, m), bound in slots.items() if m == mesh and f != filename
                 for s in bound if s.startswith('ps-t')}
        held = {hint(p, s) for p, s in keys if not s.startswith('ps-t') or not any(r == hint(p, s) and n < int(s[4:]) for n, r in lower)}
        if hinted := held & set(own):return hinted, True
        fits = {n for n, t in own.items() if t['rd_format_name'] == blob.rd_format_name and shaped(blob, t)}
        if keys and program_hints(source, mesh, hints):
            guessed.add(filename)
            # The register is one program's: of the passes that sample what the table names at the registers bound here.
            named = {r for n, r in lower if r} | {r for p, s in keys if s.startswith('ps-t') and (r := hint(p, s))}
            passes = [{r['names'][0] for r in d['resources'] if r['names']} for d in source['draws'] if d['mesh'] == mesh]
            fits &= set().union(*(p for p in passes if named <= p))
        # A resource kept unchanged under another original hash in each of its materials is not the one this hash replaces.
        fits -= {n for n in fits if all(other_hash(mesh, (m, n), h) for m in kinds(mesh)[n])}
        return {n for n in fits if sized(blob, own[n])} or fits, False
    def free(place, name, blob):
        """The (material, name) keys `blob` would replace at `place` that no other file took."""
        return [(m, name) for m in fitting(kinds(*place[::2])[name], blob) if (m, name) not in assigned.get(place, {})]
    def place_key(place):return place[0], place[1] is not None, place[1] or (), place[2:]
    def unread(filename, mesh):
        """Whether the file is bound at `mesh` only to ps-t registers that the hint table, which knows the slots of the mesh's
        programs, leaves out and this mod teaches nothing about: a patched shader's own, which the template programs never read;
        to RabbitFX semantics the mesh's shader has no resource for; to hashes of textures that `mesh` does not have; and to
        registers of a program whose row names no texture of its draws there.
        A file bound only by filters is unread where they name no template texture, whatever the table."""
        named = program_hints(source, mesh, hints)
        table = {s for s in named if s.startswith('ps-t')}
        bound = slots.get((filename, mesh), set())
        if bound and all(s.startswith('filter:') for s in bound):return not hashed(filename, mesh)
        def dead(s):
            program, _, own = s.rpartition('|')
            if program:return programs[program]['ps_t'].get(own[4:]) not in kinds(mesh, program)
            if s.startswith(('hash:', 'filter:')):return True
            # A register past the template programs' own is a shader patch's.
            if s.startswith('ps-t'):return s not in table and slot_key(source, mesh, s) not in known and int(s[4:]) >= efmi_mod.TEMPLATE_REGISTERS
            return s in RABBITFX_SLOTS.values() and s not in named and slot_key(source, mesh, s) not in known
        return bool((table or any('|' in s for s in bound)) and bound) and not hashes.get(filename) and not hashed(filename, mesh) and \
            all(dead(s) for s in bound)
    # Of a format nothing here reads, a file only a mod shader samples is unused whatever its format.
    warnings += [('texture_unbound:' if all(unread(f, p[0]) for p in places) else 'texture_unsupported:')+f for f, places in unsupported.items()]
    rows, assigned, placing, guessed, short = [], {}, [], set(), {}
    for i, filename in enumerate(sorted(targets)):
        places = sorted(targets[filename], key=place_key)
        # A hash override or a filter replaces a texture only on the meshes whose template has it, also where the file equals it.
        if any(hashed(filename, p[0]) for p in places):
            places = [p for p in places if hashed(filename, p[0]) or
                      any(not s.startswith(('hash:', 'filter:')) for s in slots.get((filename, p[0]), ()))]
        places = [p for p in places if p[0] not in unchanged.get(filename, {})]
        # At a program's draws, a register its row names no texture of them at is a mod shader's own.
        dead = [p for p in places if len(p) > 2 and not programmed(filename, p)]
        places = [p for p in places if p not in dead]
        meshes = sorted({p[0] for p in places})
        row = dict(index=i, file=filename, meshes=meshes, resource=None); rows.append(row)
        if filename in unchanged:row['unchanged'] = dict(sorted(unchanged[filename].items()))
        if not places:
            if dead:warnings.append('texture_unbound:'+filename)
            continue
        blob = blobs[filename]
        own = {p: own_of(p, blob) for p in places}
        name = mapping.get('textures', {}).get(str(i))
        if name is None and all(unread(filename, m) for m in meshes):warnings.append('texture_unbound:'+filename); continue
        if name is not None:
            if not all(name in own[p] for p in places):raise ValueError(f'texture_mismatch:{i}:{filename}')
            placing.append((0, 0, i, row, places, blob, own, name)); continue
        found = [(programmed(filename, p), True) if len(p) > 2 else candidates(filename, p[0], own[p], blob) for p in places]
        fits = [c for c, _ in found]
        # Two files cannot replace one resource; a table's word, then the template's size, decides which file is placed first.
        rank = 1 if all(named for _, named in found) else 2 if all(any(sized(blob, own[p][n]) for n in c) for p, c in zip(places, fits)) else 3
        # A draw's program reads one of two slots the tables name for one resource; the lower register is placed first.
        first = min((int(s[4:]) for m in meshes for s in slots.get((filename, m), ()) if s.startswith('ps-t')), default=0) if rank == 1 else 0
        placing.append((rank, first, i, row, places, blob, own, fits))
    # Guesses that could take one texture of a mesh have nothing but their order to choose between them: none is placed.
    guesses = [(row['file'], {(p[0], n) for p, c in zip(places, fits) for n in c})
               for rank, _, _, row, places, _, _, fits in placing if rank and row['file'] in guessed]
    contested = {f for f, keys in guesses for g, other in guesses if f != g and keys & other}
    for rank, _, i, row, places, blob, own, choice in sorted(placing, key=lambda p: p[:3]):
        filename = row['file']
        if filename in contested:warnings.append('texture_unbound:'+filename); continue
        apart = {}
        if rank == 0:chosen = [choice]
        else:
            fits = choice
            left = [{n for n in c if free(p, n, blob)} for p, c in zip(places, fits)]
            # Only a unique match is accepted, the same resource in every place the texture is bound to.
            names = set.intersection(*left)
            # Except that a program's draws read the file where its own row puts it, which another pass's row may name apart: the
            # row's resource is then the one of the other places, or the one most programs read.
            if not names and any(len(p) > 2 for p in places) and all(len(r) == 1 for p, r in zip(places, left) if len(p) > 2):
                apart = {p: next(iter(r)) for p, r in zip(places, left) if len(p) > 2}
                shared = [r for p, r in zip(places, left) if len(p) == 2]
                names = set.intersection(*shared) if shared else {max(sorted(set(apart.values())), key=list(apart.values()).count)}
            lost = any(c and not rest for c, rest in zip(fits, left))
            if not names and rank == 1 and all(c and not rest for c, rest in zip(fits, left)):
                warnings.append('texture_unbound:'+filename); continue
            if not names and (lost or len({p[0] for p in targets[filename]}) > 1 and hashes.get(filename)) and not all(
                    any(sized(blob, own[p][n]) for n in c) for p, c in zip(places, fits)):
                # An original texture with none of its size in one of its meshes, which several components share or whose
                # candidates other files took, is one that no slot of this character holds (a global one of the game).
                warnings.append('texture_unbound:'+filename); continue
            # Several resources only when hashes name them all: one file the mod puts in place of several original textures.
            by_hash = [hashed(filename, p[0]) for p in places]
            if len(names) != 1 and not (names and all(names <= h for h in by_hash)):
                # A register the table does not hold is placed only where its format leaves one texture.
                if filename in guessed:warnings.append('texture_unbound:'+filename); continue
                raise ValueError(f'texture_mismatch:{i}:{filename}: candidates '+'; '.join(
                    f'{p[0]}: {", ".join(n+(" (taken)" if n not in rest else "") for n in sorted(c)) or "none"}' for p, c, rest in zip(places, fits, left)))
            chosen = sorted(names)
        row['resource'] = chosen[0]
        if len(chosen) > 1:row['resources'] = chosen
        for name, p in [(n, p) for n in chosen for p in places if apart.get(p, n) == n]+[(n, p) for p, n in apart.items() if n not in chosen]:
            keys = free(p, name, blob)
            if not keys:raise ValueError(f'texture_mismatch:{i}:{filename}: {name} of {p[0]} is taken')
            assigned.setdefault(p, {}).update(dict.fromkeys(keys, blob))
            # Every slot a file is placed in gets the one chain the longest of them needs: a setting's texture variants
            # must find the file's slots alike.
            if len(blob.mips) == 1:
                held = short.setdefault(filename, [1, []])
                for key in keys:
                    held[0] = max(held[0], kinds(*p[::2])[name][key[0]]['mip_count']); held[1].append((assigned[p], key))
        if rank and filename in guessed:warnings.append(f'texture_guessed:{filename}->{chosen[0]}')
        tag = re.search(r'bc7-srgb|bc7-linear|bc5-linear', Path(filename).name, re.IGNORECASE)
        if tag and FORMAT_TAGS[tag.group(0).lower()] != blob.rd_format_name:warnings.append('format_tag:'+filename)
    fill_mips({(f, n): held for f, (n, held) in short.items() if n > 1}, blobs.get, warnings)
    return rows, assigned, warnings


def mip_limit(blob):
    """The most mip levels a texture of `blob`'s size has, down to 1x1."""
    return max(blob.width, blob.height).bit_length()


def fill_mips(short, blob_of, warnings):
    """Give the one-level texture of each (file, levels) of `short` the levels its template slots have, wherever it is held
    (short's (dict, key) pairs); blob_of(file) is its TextureBlob. A format texture_mips cannot encode keeps its one level,
    warned needs_mips."""
    warnings += ['needs_mips:'+f for f in dict.fromkeys(f for f, _ in short) if blob_of(f).rd_format_name not in texture_mips.CODECS]
    jobs = [k for k in short if blob_of(k[0]).rd_format_name in texture_mips.CODECS]
    # A texture smaller than its slot's template has fewer levels than the template's chain.
    for k, blob in zip(jobs, texture_mips.fill_all([(blob_of(f), min(n, mip_limit(blob_of(f)))) for f, n in jobs])):
        for held, key in short[k]:held[key] = blob


def has_geometry(mod, component):
    """Whether a component draws an index buffer and a vb0 of its own, the geometry efmi_geometry reads; one drawing the game's
    buffers keeps the template's geometry."""
    vb0 = next((s for s in component.streams if s.slot == 'vb0'), None)
    return (component.ib or {}).get('file') in mod.files and vb0 is not None and (vb0.rw or vb0.file in mod.files)


def geometries(mod, rows, components, source, palette, read_blob, rig_ids, bones):
    """(component id -> GeometryResult, or None for the template's own geometry, report rows) of each drawn component;
    `bones` is bone_sources'."""
    results, report = {}, []
    for row in rows:
        cid = row.get('component')
        if row['action'] != 'kept' or cid is None or cid in results or cid not in components:continue
        component, mesh, own = components[cid], row['mesh'], has_geometry(mod, components[cid])
        result = efmi_geometry.component_geometry(mod, component, mesh, source, palette, read_blob, rig_ids, bones) if own else None
        results[cid] = result
        if result is None:
            change = 'unmodified' if own or row.get('geometry') in ('unmodified', 'unknown') else row['geometry']
            report.append(dict(component=cid, section=row['section'], mesh=mesh, submesh=None, change=change, applied=own,
                               vertices=next(d['vertex_count'] for d in source['draws'] if d['mesh'] == mesh), groups=0, bones_appended=0, warnings=[]))
            continue
        r = result.replacement
        report.append(dict(component=cid, section=row['section'], mesh=mesh, submesh=r.submesh,
                           change=row['geometry'] if row.get('geometry') in ('subset_of_original', 'modified') else 'modified', applied=True,
                           vertices=r.vertex_count, groups=len(r.groups), bones_appended=len(r.extra_bones), warnings=result.warnings))
    return results, report


def switch_geometry(mod, component, extra, result, mesh, source, palette, read_blob, rig_ids, bones):
    """`result` with groups of the `extra` segments, which only other switch values draw, after its own, or None when they would
    change one of its groups; a vertex its own groups index keeps its channel bytes."""
    union = efmi_geometry.component_geometry(mod, dataclasses.replace(component, segments=component.segments+extra), mesh, source,
                                             palette, read_blob, rig_ids, bones)
    old = result.replacement; new = union.replacement if union else None
    if new is None or (new.submesh, new.vertex_count, len(new.extra_bones)) != (old.submesh, old.vertex_count, len(old.extra_bones)) or \
            [(g.indices, g.index_bytes) for g in new.groups[:len(old.groups)]] != [(g.indices, g.index_bytes) for g in old.groups]:
        return None
    used = set()
    for g in old.groups:used.update(memoryview(g.indices).cast('H' if g.index_bytes == 2 else 'I'))
    channels = {}
    for c, raw in new.channels.items():
        mine = old.channels.get(c, raw)
        if mine == raw or len(mine) != len(raw):channels[c] = mine; continue
        # Normals recomputed over every group differ where an added group shares a vertex.
        stride, out = len(raw)//new.vertex_count, bytearray(raw)
        for i in used:out[i*stride:(i+1)*stride] = mine[i*stride:(i+1)*stride]
        channels[c] = bytes(out)
    return efmi_geometry.GeometryResult(dataclasses.replace(new, channels=channels, extra_bones=old.extra_bones), union.group_textures,
                                        list(dict.fromkeys(result.warnings+union.warnings)), union.group_states)


def resource_of(texture_rows, filename, mesh):
    """The resource the texture match placed `filename` in at `mesh`, also one it left unchanged, or None."""
    row = next((r for r in texture_rows if r['file'] == filename), None)
    if row is None:return None
    return row['resource'] if mesh in row['meshes'] else row.get('unchanged', {}).get(mesh)


def stated(segment):
    """`segment` with its Segment.state in its split, so that it is drawn in a group of its own."""
    return dataclasses.replace(segment, split=segment.split+(('state', segment.state),)) if segment.state else segment


def blend_template(source, graph, mesh):
    """The template mesh whose transparent material draws a group of `mesh` under a blending custom shader, or None: of the
    meshes with a ForwardLit draw a pass draws that blends into its first target, of the shader family and vertex attributes
    of `mesh`'s ForwardLit draw, the one sampling most of that draw's texture names, the first in draw order of a tie."""
    scheduled = {i for p in graph['passes'] for i in p.get('draws', [])}
    forward = [(i, d) for i, d in enumerate(source['draws']) if i in scheduled and d['pass_name'] == 'ForwardLit']
    own = next((d for _, d in forward if d['mesh'] == mesh), None)
    if own is None:return None
    def family(d):return {Path(s['source_spirv']).parent.name for s in d.get('stages', [])}
    def attributes(d):return sorted((a['source_channel'], a['format'], a['stride']) for a in d['attributes'])
    def names(d):return {r['names'][0] for r in d['resources'] if r['category'] == 'separate_images' and r.get('file')}
    found = [(len(names(d) & names(own)), -i, d['mesh']) for i, d in forward
             if d['mesh'] != mesh and not d['mesh'].startswith('outfit:') and d.get('native_state', {}).get('blend', {}).get('rtBlend0', {}).get('destBlend', 0)
             and family(d) == family(own) and attributes(d) == attributes(own)]
    return max(found)[2] if found else None


def bind_programs(source, graph, clone, textures, put):
    """Give each draw of `clone` (clone_mesh's result) the textures(draw) ({(material, resource name): TextureBlob}) over those
    clone_mesh gave it, as clone_mesh binds them."""
    for n in clone['draws']:
        d = source['draws'][n]; own = textures(d)
        for r in d['resources']:
            blob = next((own[d['material'], x] for x in r['names'] if (d['material'], x) in own), None) if r['category'] == 'separate_images' else None
            if blob is None:continue
            if blob.rd_format_name not in outfit_compose.TEXTURE_FORMATS:raise ValueError('unsupported_texture_format')
            r.update(put(blob.data))
            r['texture'].update(width=blob.width, height=blob.height, mip_count=len(blob.mips), rd_format_name=blob.rd_format_name, mips=[dict(m) for m in blob.mips])
            # A replaced slot gets no binding, so the draw samples its own new blob.
            for schedule in graph['passes']:schedule.get('texture_bindings', {}).pop(f"draw:{n}:separate_images:{r['set']}:{r['binding']}", None)


def mixed_files(source, mesh, clone, resource, block=None):
    """Whether draws of one material and index block of `clone` (of block `block`) sample different files as `resource`, of
    those that are not template `mesh`'s own."""
    template = {(d['material'], r.get('sha256')) for d in source['draws'] if d['mesh'] == mesh for r in d['resources'] if resource in r['names']}
    held = {}
    for d in source['draws']:
        if d['mesh'] != clone or block not in (None, d['indices']['sha256']):continue
        for r in d['resources']:
            if resource in r['names'] and r.get('sha256') and (d['material'], r['sha256']) not in template:
                held.setdefault((d['material'], d['indices']['sha256']), set()).add(r['sha256'])
    return any(len(s) > 1 for s in held.values())


def store(*folders):
    """put(raw): `raw` stored as Files/<sha256>.bytes in each of `folders`, and its reference."""
    def put(raw):
        sha = sha256_bytes(raw)
        for folder in set(folders):
            p = folder/'Files'/(sha+'.bytes'); p.parent.mkdir(exist_ok=True)
            if not p.exists():p.write_bytes(raw)
        return dict(file='Files/'+sha+'.bytes', sha256=sha, byte_count=len(raw))
    return put


class Copy:
    """The documents an import rewrites of the package copied to `tmp`, and the blob stores beside its source and frame graph."""

    def __init__(self, tmp, native_file):
        self.tmp = tmp
        self.definition = read_json(tmp/'character.json')
        self.native_path = tmp/native_file; self.runtime = self.native_path.parent
        self.native = read_json(self.native_path); self.entry = self.native['characters'][0]
        self.source_path, self.graph_path, self.pack_path = (self.runtime/self.entry[k]['file'] for k in ('source', 'graph', 'presentation'))
        self.source, self.graph, self.pack = read_json(self.source_path), read_json(self.graph_path), read_json(self.pack_path)
        self.animation = self.pack_path.parent/'animation'
        self.palette_path = pack_rows.resolve(self.animation, pack_rows.single(self.pack, 'animation', 'palette_contract')); self.palette = read_json(self.palette_path)
        archive_path = self.runtime/self.entry['actor_archive']['file']
        self.rig = read_json(archive_path.parent/read_json(archive_path)['rig']['file'])
        self.rig_ids = {n['source_id'] for n in self.rig['nodes'] if n.get('source_id') is not None}
        self.put, self.put_graph = store(self.source_path.parent), store(self.graph_path.parent)

    def read_blob(self, r):
        stored = (self.source_path.parent/r['file']).read_bytes()
        return stored if len(stored) == r['byte_count'] else pool_codec.decode(stored)


def new_appearance(pack, fp, name, fmt, mod_name):
    """The imported appearance of mod fingerprint `fp`, refused when `pack` lists its id."""
    appearance = dict(id='mod_'+fp[:8], name=name, kind='imported',
                      source=dict(format=fmt, fingerprint=fp, **(dict(mod_name=mod_name) if mod_name else {}),
                                  imported_at=datetime.now(timezone.utc).isoformat(timespec='seconds')))
    if appearance['id'] in {a['id'] for a in pack['appearances']}:raise ValueError('duplicate_appearance')
    return appearance


def is_eff(root):
    """Whether `root` is an EFF mod: its mod.ini has a [Mod] section with format=."""
    path = Path(root)/'mod.ini'
    if not path.is_file():return False
    if path.stat().st_size > efmi_mod.MAX_FILE_BYTES:raise ValueError('mod_too_large')
    return any(s.name.lower() == 'mod' and s.get('format') is not None for s in efmi_mod.parse_ini(path.read_text(encoding='utf-8-sig')))


def rig_bones(rig):
    """EFF's bone name hash, the CRC-32 of a rig node's path from its `Root` on -> (the node's source id, that path)."""
    out = {}
    for n in rig['nodes']:
        names = n['path'].split('/')
        if 'Root' not in names or n.get('source_id') is None:continue
        path = '/'.join(names[names.index('Root'):])
        out.setdefault(zlib.crc32(path.encode()), (n['source_id'], path))
    return out


# EFF mesh channel -> (Parts semantic, Unity VertexFormat, components, array typecode, element format). Channel 1 is the game's
# packed TBN word as float bits; of channel 6 (f32×4) xy is the template's ch6 outline normal, zw zero.
EFF_ELEMENTS = {0: ('POSITION0', 0, 3, 'f', 'R32G32B32_FLOAT'), 1: ('ENCODEDDATA0', 0, 1, 'I', 'R32_UINT'),
                4: ('TEXCOORD0', 0, 2, 'f', 'R32G32_FLOAT'), 6: ('OUTLINE0', 0, 4, 'f', 'R32G32_FLOAT'),
                12: ('BLENDWEIGHTS0', 4, 4, 'H', 'R16G16B16A16_UNORM'), 13: ('BLENDINDICES0', 6, 4, 'B', 'R32G32B32A32_UINT')}
# Part k's u8 bone index b is BLENDINDICES id k*EFF_BONE_STRIDE+b.
EFF_BONE_STRIDE = 256
EFF_SCOPE = ('the parts of each Replace that some switch value draws, one after another, replace every draw of its target mesh, one draw '
             'per part with the textures of its material, each drawn under the switch values that show it, at the defaults first; a '
             'skipped target is hidden; other LODs, shape keys and material settings are not applied')
# The most switch value combinations a part's `visible` is evaluated at.
EFF_COMBINATIONS = 4096


def eff_plan(mod, parts):
    """(Plan of the switches of `parts`, part name -> its condition: None where every value draws it, False where none does, else
    the endfield-mod-settings/v1 condition of the values that do).

    A switch is a variable a part's `visible` reads; its value 0 is its default, the others its keys' values, or 0 and 1 where no
    key of the controls sets it. A part drawn under no condition of each switch apart is drawn as at the defaults. Past
    MAX_SETTINGS switches, and then while the conditions pass MAX_SEGMENTS, the last switches stay at their defaults."""
    reads = {p.name: mod_settings.VARIABLE.findall(p.visible.lower()) for p in parts}
    keys = {}
    for s in mod.switches:keys.setdefault(s.variable, []).append(s)
    named = dict.fromkeys(v for found in reads.values() for v in found)
    settings, values, taken = [], {}, set()
    for variable in [*(v for v in keys if v in named), *(v for v in named if v not in keys)]:
        default, found = mod.defaults.get(variable, 0.0), keys.get(variable, [])
        states = list(dict.fromkeys([default, *(v for s in found for v in s.values)] if found else [default, 0.0, 1.0]))[:mod_settings.MAX_VALUES]
        # As in mod_settings, a switch named like underwear is no setting: its parts draw as at its default.
        if len(states) < 2 or any(mod_settings.adult(t) for t in (found[0].label if found else '', variable)):continue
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
    """EffMesh `m`'s channels, a float normal (channel 1) and tangent (channel 2, w the bitangent sign) as the packed ch1 word."""
    normal, tangent = m.channels.get(1), m.channels.get(2)
    if not (normal and tangent and (normal.format, normal.dimension & 0xF, tangent.format, tangent.dimension & 0xF) == (0, 3, 0, 4)):return m.channels
    n, t = array('f', normal.data), array('f', tangent.data)
    # encode_tbn divides by the normal's length.
    if not all(n[k] or n[k+1] or n[k+2] for k in range(0, len(n), 3)):return m.channels
    words = mesh_codec.encode_tbn(n, [v for k, v in enumerate(t) if k % 4 != 3], [1 if w >= 0 else -1 for w in t[3::4]])
    return {**m.channels, 1: eff_mod.Channel(0, 1, words.tobytes())}


def eff_geometry(mesh, meshes, source, palette, read_blob, rig_ids, bones):
    """The GeometryResult replacing every draw of template `mesh` with `meshes` ((part name, EffMesh) each), one group each;
    `bones` is rig_bones'."""
    meshes = [(name, dataclasses.replace(m, channels=packed_tbn(m))) for name, m in meshes]
    used = [c for c in EFF_ELEMENTS if c in meshes[0][1].channels]
    for name, m in meshes:
        if 0 not in m.channels or [c for c in EFF_ELEMENTS if c in m.channels] != used or \
                any((m.channels[c].format, m.channels[c].dimension & 0xF) != EFF_ELEMENTS[c][1:3] for c in used):
            raise ValueError('unsupported_geometry:buffer_layout:'+name)
    arrays, groups, n = {c: array(EFF_ELEMENTS[c][3] if c != 13 else 'I') for c in used}, [], 0
    for k, (name, m) in enumerate(meshes):
        for c in used:
            values = array(EFF_ELEMENTS[c][3], m.channels[c].data)
            arrays[c] += array('I', (k*EFF_BONE_STRIDE+b for b in values)) if c == 13 else values
        indices = array('I')
        for s in m.submeshes:indices += s
        groups.append((array('I', (i+n for i in indices)) if n else indices, {})); n += m.vertex_count
    if n > efmi_geometry.MAX_VERTICES:raise ValueError('geometry_too_large:'+mesh)
    if 6 in arrays:
        xy = array('f', bytes(8*n)); xy[0::2], xy[1::2] = arrays[6][0::4], arrays[6][1::4]; arrays[6] = xy
    draws = [d for d in source['draws'] if d['mesh'] == mesh]
    if not draws:raise ValueError('absent_template_mesh')
    template = {}
    for d in draws:
        for a in d['attributes']:template.setdefault(a['source_channel'], a)
    def written(c):return template.get(c, {}).get('format'), template.get(c, {}).get('stride')
    if written(0) != efmi_geometry.WRITTEN[0]:raise ValueError(f'channel_unresolved:{mesh}:0')
    uvs = efmi_geometry.floats_of(read_blob(template[4])) if written(4) == efmi_geometry.WRITTEN[4] else None
    parts = efmi_geometry.Parts(mesh, None, n, {EFF_ELEMENTS[c][0]: (arrays[c], EFF_ELEMENTS[c][4]) for c in used}, False, groups, template,
                                efmi_geometry.floats_of(read_blob(template[0])), uvs, any(d['pass_name'] == 'CharacterOutline' for d in draws), False, [])
    def bone(g):
        k, b = divmod(g, EFF_BONE_STRIDE)
        name, m = meshes[k]
        if b >= len(m.bone_hashes):raise ValueError(f'unsupported_geometry:bone_unresolved:{name}:{b}')
        h = m.bone_hashes[b]
        if h not in bones:raise ValueError(f'unsupported_geometry:unknown_bone:{h}')
        sid, path = bones[h]
        return dict(source_transform_id=sid, path=path, bindpose_row_major=list(m.bindposes[b]))
    return efmi_geometry.build(parts, palette, read_blob, rig_ids, bone)


def compose_eff(mod, copy, name):
    """(appearance, cloned meshes, hidden meshes, report fields) of EffMod `mod` in `copy`, whose documents get its clones."""
    source, palette, pack, read_blob = copy.source, copy.palette, copy.pack, copy.read_blob
    meshes = [m['mesh'] for m in palette['meshes'] if not m['mesh'].startswith('outfit:')]
    bones = rig_bones(copy.rig)
    warnings = []
    rows, geometry, results, hidden, placed, blobs, short = [], [], {}, set(), {}, {}, {}
    def texture(t):
        if t.dds not in blobs:
            if t.dds.stat().st_size > efmi_mod.MAX_FILE_BYTES:raise ValueError('mod_too_large')
            blobs[t.dds] = efmi_mod.read_dds(t.dds, 'linear' if t.linear else 'srgb')
        return blobs[t.dds]
    drawn = {p.name: p for r in mod.replaces if r.target_asset in meshes and not r.skip for p in r.parts}
    plan, conditions = eff_plan(mod, list(drawn.values()))
    for r in mod.replaces:
        row = dict(section=r.name, component=None, mesh=r.target_asset); rows.append(row)
        if r.target_asset not in meshes:
            warnings.append('eff_target_absent:'+r.target_asset); row['action'] = 'ignored'; continue
        parts = [p for p in r.parts if not r.skip and conditions[p.name] is not False]
        # A Replace with nothing to draw leaves its target empty in the game.
        if r.skip or not parts:hidden.add(r.target_asset); row['action'] = 'hidden'; continue
        found = [(p, eff_mod.read_mesh(p.mesh)) for p in parts]
        if any(m.shape_count for _, m in found):warnings.append('shapekey_ignored')
        result = eff_geometry(r.target_asset, [(p.name, m) for p, m in found], source, palette, read_blob, copy.rig_ids, bones)
        materials = {d['material'] for d in source['draws'] if d['mesh'] == r.target_asset}
        variants = material_variants(source, r.target_asset)
        groups = []
        for (p, _), g in zip(found, result.replacement.groups):
            bound = {}
            if p.material is not None:
                other = p.material.source_asset not in materials
                unbound = other and not p.material.textures
                for slot, t in p.material.textures.items():
                    file = t.dds.relative_to(mod.root).as_posix(); meshes_of, resources = placed.setdefault(file, (set(), set()))
                    # The part draws in each of the mesh's materials; the texture replaces only its own material's, or of a
                    # material of another mesh, the slot of each of them.
                    held = variants.get(slot, {})
                    fits = [m for m in (held if other else [p.material.source_asset]) if m in held and texture(t).rd_format_name == held[m]['rd_format_name']]
                    if not fits:
                        if other:unbound = True
                        else:warnings.append('texture_unbound:'+file)
                        continue
                    meshes_of.add(r.target_asset); resources.add(slot)
                    for m in fits:
                        bound[(m, slot)] = texture(t)
                        if len(texture(t).mips) == 1 and held[m]['mip_count'] > 1:short.setdefault((file, held[m]['mip_count']), []).append((bound, (m, slot)))
                if unbound:warnings.append('eff_material_other:'+p.name)
            groups.append(dataclasses.replace(g, textures=bound, condition=conditions[p.name]))
        results[r.target_asset] = dataclasses.replace(result.replacement, groups=groups)
        warnings += [w for w in result.warnings if w not in warnings]
        row.update(action='geometry', geometry='modified')
        geometry.append(dict(component=None, section=r.name, mesh=r.target_asset, submesh=None, change='modified', applied=True,
                             vertices=result.replacement.vertex_count, groups=len(groups), bones_appended=len(result.replacement.extra_bones),
                             warnings=result.warnings))
    if not results and not hidden:raise ValueError('unsupported_mod:nothing_to_import')
    fill_mips(short, {t.dds.relative_to(mod.root).as_posix(): blobs[t.dds] for t in mod.textures.values() if t.dds in blobs}.get, warnings)
    # A file another part binds is used, whatever slot this part's target lacks.
    warnings = [w for w in warnings if not (w.startswith('texture_unbound:') and placed[w[16:]][0])]
    files = {mod.root/'mod.ini', *(f for t in mod.textures.values() for f in (t.effres, t.dds)), *(m.effres for m in mod.materials.values()),
             *(p.mesh for p in mod.parts.values()), *([mod.controls_path] if mod.controls_path else [])}
    appearance = new_appearance(pack, file_fingerprint(mod.root, files), name or mod.id or mod.root.name, 'eff', mod.id)
    clones = []
    for mesh in [m for m in meshes if m in results]:
        # clone_mesh appends the appearance and refuses one already listed, so each later mesh starts without it.
        if clones:pack['appearances'].pop()
        clones.append(outfit_compose.clone_mesh(source, copy.graph, palette, pack, copy.put, [results[mesh]], appearance, read_blob=read_blob,
                                                put_graph=copy.put_graph, rig_ids=copy.rig_ids, mesh=mesh))
    if not clones:pack['appearances'].append({k: appearance[k] for k in ('id', 'name', 'kind', 'source')})
    textures = []
    for i, (file, (meshes_of, resources)) in enumerate(sorted(placed.items())):
        textures.append(dict(index=i, file=file, meshes=sorted(meshes_of), resource=min(resources, default=None),
                             **(dict(resources=sorted(resources)) if len(resources) > 1 else {})))
    referenced = {t.dds for t in mod.textures.values()}
    unused = sorted(p.relative_to(mod.root).as_posix() for p in mod.root.rglob('*') if p.suffix.lower() == '.dds' and p.resolve() not in referenced)
    table = mod_settings.entry(plan, [s for c in clones for s in c['segments']], [])
    if table['settings']:
        folder = copy.pack_path.parent/'interaction'
        listed = pack_rows.listed(pack, 'interaction', mod_settings.FILE)
        document = read_json(folder/mod_settings.FILE) if listed else dict(schema=mod_settings.SCHEMA, appearances={})
        document['appearances'][appearance['id']] = table; write_json(folder/mod_settings.FILE, document)
        if not listed:pack['interaction']['data'].append(dict(file=mod_settings.FILE))
    named = {s['id'] for s in table['settings']}
    warnings += [w for w in plan.warnings if w.split(':', 1)[0] in mod_settings.REPORTED]
    settings = dict(settings=len(named), fixed=plan.fixed, unused=[s.id for s in plan.settings if s.id not in named and s.id not in plan.fixed],
                    segments=len(table['segments']), variants=0, variant_bytes=0, warnings=plan.warnings)
    return appearance, set(results), hidden, dict(scope=EFF_SCOPE, components=rows, geometry=geometry, textures=textures, unused_textures=unused,
                                                  warnings=list(dict.fromkeys(warnings)), clones=clones, settings=settings)


def write_package(package, copy, output, appearance, cloned, hidden, fields, progress):
    """Show the new `appearance`, whose clones of the meshes `cloned` `copy` already holds, wherever the default appearance shows
    a mesh it neither clones nor hides (`hidden`); write the documents it changed, the Windows frame table, the native and package
    inventories and the import report (its head, then `fields`); rename the copy to `output` and return the report."""
    tmp, definition, native, native_path, runtime, entry = copy.tmp, copy.definition, copy.native, copy.native_path, copy.runtime, copy.entry
    source_path, graph_path, pack_path, animation, palette_path = copy.source_path, copy.graph_path, copy.pack_path, copy.animation, copy.palette_path
    source, graph, pack, palette, rig = copy.source, copy.graph, copy.pack, copy.palette, copy.rig
    others = [a['id'] for a in pack['appearances'] if a['id'] != appearance['id']]
    for m in palette['meshes']:
        if m['mesh'].startswith('outfit:') or m['mesh'] in cloned:continue
        if m['mesh'] in hidden:
            if m.get('appearances') is None:m['appearances'] = others
        elif m.get('appearances') is not None:m['appearances'] = visible_in(m['appearances'], entry['default_appearance'], appearance['id'])
    progress('compose', 1); progress('write', 0)
    write_json(source_path, source)
    frame_ref = entry.get(native_bundle.VULKAN[0])
    graph.pop('manifest_sha256', None); native_bundle.write_neutral(runtime, entry, graph)
    write_json(palette_path, palette); pack['animation']['palette_contract'] = dict(file=pack_rows.single(pack, 'animation', 'palette_contract'))
    if (animation/'supplemental-clips.json').exists():
        clips = read_json(animation/'supplemental-clips.json'); clips.pop('base_contract_sha256', None)
        write_json(animation/'supplemental-clips.json', clips)
    # The pack names its documents by file alone.
    for section in ['animation', 'interaction']:pack[section]['data'] = [dict(file=x) for x in pack_rows.names(pack, section)]
    pack['render']['manifest'] = dict(file=pack_rows.single(pack, 'render', 'manifest')); write_json(pack_path, pack)
    for key, path in (('source', source_path), ('graph', graph_path), ('presentation', pack_path)):entry[key] = ref(path, runtime)
    if frame_ref:
        # The Windows frame table gets the clones from its own records; without one the character has no Windows section.
        frame_path = runtime/frame_ref['file']; character_dir = frame_path.parent.parent
        def read_any(r, where):
            path = (source_path.parent if where == 'source' else graph_path.parent)/r['file']
            if not path.is_file():path = source_path.parent/'Files'/(r['sha256']+'.bytes')
            stored = path.read_bytes(); raw = stored if len(stored) == r['byte_count'] else pool_codec.decode(stored)
            need(sha256_bytes(raw) == r['sha256'], 'file_sha_mismatch'); return raw
        table, written = vulkan_outfit.extend(character_dir, frame_path.read_bytes(), source, graph, palette, pack, rig, read_any)
        (character_dir/vulkan_outfit.OWN).mkdir(parents=True, exist_ok=True)
        for digest, raw in written.items():(character_dir/vulkan_outfit.OWN/digest).write_bytes(raw)
        frame_path.write_bytes(table); entry[native_bundle.VULKAN[0]] = ref(frame_path, runtime)
    native_bundle.prune(runtime, native)
    kept = {}; reference = partial(cloned_ref, package, tmp, kept=kept)
    roles = {x['file']: x.get('roles', ['runtime_imported_outfit']) for x in native['files']}
    native['files'] = [dict(**r, roles=roles.get(r['file'], ['runtime_imported_outfit'])) for r in bundle_files(runtime, native_path, reference)]
    # verify hashes only what reference did not take from the installed package's inventory.
    weapon = definition['components']['render'].get('weapon_visibility')
    required = {entry['id']: [weapon['shown_appearance'], weapon['hidden_appearance']]} if weapon else None
    write_json(native_path, native); native_bundle.verify(runtime, kept, required)
    definition['components']['render']['native_bundle'] = ref(native_path, tmp)
    definition['version'] = bump_patch(definition['version'])
    report = dict(schema='endfield-outfit-import/v1', character=package.id, version=definition['version'],
                  appearance=dict(id=appearance['id'], name=appearance['name']), source=appearance['source'], **fields)
    write_json(tmp/'provenance'/('outfit-'+appearance['id']+'.json'), report)
    finish(tmp, definition, output, reference)
    progress('write', 1)
    return report


def import_outfit(package_root, mod_dir, stage, name=None, mapping=None, progress=None):
    """progress(stage, fraction) is told the stages read, compose and write, each from 0 to 1."""
    progress = progress or (lambda stage, fraction: None)
    progress('read', 0)
    # reference checks the inventory's SHA-256 of each file this rewrites; the library checks the others when it publishes.
    package = Package(package_root, deep=False); output = new_output(package, stage)
    if eff := is_eff(mod_dir):
        mod = eff_mod.load_eff(mod_dir)
    else:mod = efmi_mod.load_mod(mod_dir)
    mapping = read_json(mapping) if mapping else dict(schema=MAP_SCHEMA)
    need(mapping.get('schema') == MAP_SCHEMA, 'invalid_mapping')
    progress('read', 1); progress('compose', 0)
    with staged(package, output, '.outfit-') as tmp:
        copy = Copy(tmp, package.native_ref['file'])
        if eff:return write_package(package, copy, output, *compose_eff(mod, copy, name), progress)
        values = dict(mod.constants, **{'$lod_level': '0'})
        source, graph, pack, palette, pack_path = copy.source, copy.graph, copy.pack, copy.palette, copy.pack_path
        read_blob, rig_ids, put, put_graph = copy.read_blob, copy.rig_ids, copy.put, copy.put_graph
        switches = mod_settings.Switches(mod)
        # An underwear switch is held where it draws most, for the defaults and every switch's values alike.
        lod0, pinned = switches.pin(LOD0)
        values.update(lod0)
        tables = pack_path.parent, pack
        hints, base, programs = slot_hints(package.id, *tables), efmi_mod.components(mod, lod0), pass_table(*tables)
        # The slot formats a component is evaluated with are its mesh's, so the mesh is found first.
        switched = switches.drawing(lod0)
        components = evaluate(mod, source, match_components(mod, source, palette, read_blob, mapping, values, base, switched)[3], hints, base, lod0,
                              programs)
        rows, drawn, hidden, by_component = match_components(mod, source, palette, read_blob, mapping, values, components, switched)
        bones = bone_sources(components, by_component, lod1_bones(package.id, *tables))
        shown = {r['component']: r['mesh'] for r in rows if (r['action'] == 'kept' or r.get('reason') == 'switch_only') and r.get('component') is not None}
        plan = switches.plan(lod0, components, shown, lambda v: evaluate(mod, source, by_component, hints, efmi_mod.components(mod, v), v, programs))
        # A segment a value textures apart from the others of its group is drawn in a group of its own.
        for cid in {c for c, _ in plan.split}:
            components[cid] = dataclasses.replace(components[cid], segments=[dataclasses.replace(s, split=plan.split.get((cid, (s.first, s.count)), ()))
                                                                             for s in components[cid].segments])
        components = {cid: dataclasses.replace(c, segments=[stated(s) for s in c.segments]) for cid, c in components.items()}
        added = {}
        for (cid, _), (sid, vals, segment) in plan.extras.items():
            added.setdefault(cid, []).append(stated(dataclasses.replace(segment, condition=(mod_settings.MARK, sid, tuple(vals)), custom_shader=None)))
        # A component only switch values draw is drawn of their segments alone; without one it stays hidden as at the defaults.
        for row in rows:
            if row.get('reason') == 'switch_only' and row['component'] in added:
                components[row['component']] = dataclasses.replace(components[row['component']], segments=added.pop(row['component']))
                row['action'] = 'kept'; hidden.discard(row['mesh'])
        results, geometry = geometries(mod, rows, components, source, palette, read_blob, rig_ids, bones)
        plan.fixed[:0] = pinned
        for sid in pinned:plan.warn('setting_fixed:'+sid)
        own = {c: len(r.replacement.groups) for c, r in results.items() if r is not None}
        drawn_with = dict(components)
        for cid, extra in sorted(added.items()):
            union = results.get(cid) and switch_geometry(mod, components[cid], extra, results[cid], shown[cid], source, palette, read_blob, rig_ids, bones)
            if union is None:
                plan.warn('segment_unmappable:'+components[cid].section)
                plan.extras = {k: e for k, e in plan.extras.items() if k[0] != cid}; continue
            results[cid] = union; drawn_with[cid] = dataclasses.replace(components[cid], segments=components[cid].segments+extra)
            next(g for g in geometry if g['component'] == cid)['groups'] = len(union.replacement.groups)
        geometric = {c: r for c, r in results.items() if r is not None}
        texture_rows, assigned, warnings = match_textures(mod, source, read_blob, drawn, hidden, by_component, mapping, values, hints,
                                                          components, {c: r.group_textures[:own[c]] for c, r in geometric.items()}, programs)
        warnings = mod.warnings+warnings
        if not assigned and not hidden and not geometric:raise ValueError('unsupported_mod:nothing_to_import')
        if not assigned and not geometric and not any(r.get('geometry') in ('subset_of_original', 'modified') for r in rows):
            raise ValueError('nothing_to_import:只隐藏了组件 '+', '.join(sorted(hidden))+'，贴图都没套上')
        cloned = {p[0] for p in assigned} | {r.replacement.mesh for r in geometric.values()}
        for row in rows:
            if row['action'] == 'kept' and row.get('component') in geometric:row['action'] = 'geometry'
            elif row['action'] == 'kept' and row.get('mesh') in cloned:row['action'] = 'textures'
            if row.get('geometry') in ('subset_of_original', 'modified') and row.get('component') not in geometric:
                warnings.append('geometry_not_applied:'+row['section'])
            # The game no longer draws this hash, so in the game the mod leaves this component as it is.
            if row.get('matched_by'):warnings.append('stale_hash:'+row['section'])
            if row.get('reason') == 'stream_only':warnings.append('stream_only_ignored:'+row['section'])
        for g in geometry:warnings += [w for w in g['warnings'] if w not in warnings]
        # A texture that only a skipped shader patch reads is that patch's loss, named in its warning.
        folded = {}
        for w in warnings:
            if not w.startswith('texture_unbound:'):continue
            f = w.split(':', 1)[1]
            read = [re.fullmatch(r'ps-t(\d+)', t.slot) for t in mod.slot_textures if t.filename == f]
            patch = next((n for n, ts in mod.shader_patches.items() if read and all(r and int(r.group(1)) in ts for r in read)), None)
            if patch:folded.setdefault(patch, []).append(f)
        warnings = [':'.join(['shader_patch_ignored', w[21:], *folded[w[21:]]]) if w.startswith('shader_patch_ignored:') and w[21:] in folded else w
                    for w in warnings if not (w.startswith('texture_unbound:') and any(w[16:] in fs for fs in folded.values()))]
        # Of the rest, a file bound only past the template programs' registers is read only by a shader of the mod's own.
        own_shader = [w[16:] for w in warnings if w.startswith('texture_unbound:') and (read := [
            re.fullmatch(r'ps-t(\d+)', t.slot) for t in mod.slot_textures if t.filename == w[16:]]) and
            all(r and int(r.group(1)) >= efmi_mod.TEMPLATE_REGISTERS for r in read)]
        if own_shader:warnings = [w for w in warnings if not (w.startswith('texture_unbound:') and w[16:] in own_shader)]+[
            ':'.join(['shader_textures_ignored', *own_shader])]
        referenced = set(mod.files.values())
        unused = sorted(p.relative_to(mod.root).as_posix() for p in mod.root.rglob('*') if p.suffix.lower() == '.dds' and p.resolve() not in referenced)
        appearance = new_appearance(pack, fingerprint(mod), name or mod.name or mod.root.name, 'efmi', mod.name)
        controlled = {}
        for (cid, span), when in plan.controlled.items():controlled.setdefault(cid, {})[span] = when
        layouts = {c: mod_settings.groups(mod, drawn_with[c], controlled.get(c, {}), plan.warn) for c in geometric}
        blobs = {}
        def texture(filename):
            if filename not in blobs:blobs[filename] = efmi_mod.read_dds(mod.files[filename], mod.color_spaces.get(filename))
            return blobs[filename]
        def added_textures(c, mesh, k):
            """Resource name -> TextureBlob of a group only other switch values draw: a file the match placed at the mesh, else one
            bound where the defaults bind a placed file of its format."""
            out, files = {}, {}
            def placed(filename):
                row = next((r for r in texture_rows if r['file'] == filename), None)
                return row is not None and mesh in row['meshes']
            for slot, filename in results[c].group_textures[k].items():
                if resource := resource_of(texture_rows, filename, mesh):
                    if placed(filename):out[resource] = texture(filename); files[resource] = filename
                    continue
                before = {g[slot] for g in results[c].group_textures[:own[c]] if slot in g}
                at = {b: r for b in before if (r := resource_of(texture_rows, b, mesh))}
                # A hash override is global: one of a texture this mesh does not sample changes nothing here.
                if not at and slot.startswith('hash:'):continue
                if len(set(at.values())) != 1:plan.warn('variant_unplaced:'+filename); continue
                resource = next(iter(at.values()))
                default_file = next((b for b in at if placed(b)), next(iter(at)))
                fmt = texture(default_file).rd_format_name if placed(default_file) else material_textures(source, mesh)[resource]['rd_format_name']
                try:blob = texture(filename)
                except ValueError:blob = None
                if blob is not None and fmt == blob.rd_format_name:out[resource] = blob; files[resource] = filename
                else:plan.warn('variant_unplaced:'+filename)
            # A one-level file gets the levels of its slot, as match_textures gives the defaults' files.
            levels, short, filled = material_textures(source, mesh), {}, []
            for resource, blob in out.items():
                if len(blob.mips) == 1 and (n := levels[resource]['mip_count']) > 1:short.setdefault((files[resource], n), []).append((out, resource))
            fill_mips(short, texture, filled)
            for w in filled:plan.warn(w)
            return out
        # The last item is None for every draw of the mesh, else (component, spans) of the segments it textures.
        wanted = [(sid, value, shown[cid], default_file, filename, None) for (cid, _), (default_file, changes) in plan.slots.items()
                  for sid, value, filename in changes]
        for default_file, changes in plan.this.items():
            row = next((r for r in texture_rows if r['file'] == default_file), None)
            meshes = sorted({*row['meshes'], *row.get('unchanged', {})}) if row else []
            for sid, value, filename in changes:
                if not meshes:plan.warn('variant_unplaced:'+filename)
                wanted += [(sid, value, mesh, default_file, filename, None) for mesh in meshes]
        for (cid, _), changes in plan.partial.items():
            for sid, value, default_file, filename, spans in changes:
                # Only mod geometry draws a segment in a block of its own.
                if cid in geometric:wanted.append((sid, value, shown[cid], default_file, filename, (cid, set(spans))))
                else:plan.warn('variant_unplaced:'+filename)
        # A mesh the defaults leave as the template gets a clone of the template's bytes, for its variants to replace a texture of
        # and its switches' segments to hide.
        cloned |= {mesh for _, _, mesh, default_file, _, _ in wanted if resource_of(texture_rows, default_file, mesh) is not None}
        template_runs = {}
        for cid, spans in sorted(controlled.items()):
            if cid in geometric:continue
            mesh, section = shown[cid], components[cid].section
            first_index = next((o.keys.get('match_first_index') for o in mod.overrides if o.section == section), None) or '0'
            found = mod_settings.block_runs(mod, components[cid], int(first_index) if first_index.isdigit() else 0,
                                            [d for d in source['draws'] if d['mesh'] == mesh], read_blob, spans, plan.warn)
            if found is not None:template_runs[cid] = found; cloned.add(mesh)
        clones, group_blocks, approximated = [], {}, []
        for mesh in [m['mesh'] for m in palette['meshes'] if m['mesh'] in cloned]:
            textures = assigned.get((mesh, None), {})
            # A group of mod geometry draws with the mesh's textures, then the ones bound at its own segments.
            replacements, owners, other = [], [], None
            for c, r in sorted(geometric.items()):
                if r.replacement.mesh != mesh:continue
                owners.append(c)
                groups = []
                for k, g in enumerate(r.replacement.groups):
                    bound = assigned.get((mesh, (c, k)), {}) if k < own[c] else added_textures(c, mesh, k)
                    shared = {key: b for key, b in textures.items() if (key[1] if isinstance(key, tuple) else key) not in bound} if k >= own[c] else textures
                    bound, state = {**shared, **bound}, mod.shader_states.get(r.group_states[k])
                    if state == 'blend':
                        other = other or blend_template(source, graph, mesh)
                        approximated.append(('blend' if other else 'none', r.group_states[k]))
                    if state == 'blend' and other:
                        # The files placed at the mesh's ForwardLit program go to the other material by resource name.
                        program = pass_program(programs, next(d for d in source['draws'] if d['mesh'] == mesh and d['pass_name'] == 'ForwardLit'))
                        bound = {(key[1] if isinstance(key, tuple) else key): b for key, b in
                                 {**bound, **assigned.get((mesh, None, program), {}), **assigned.get((mesh, (c, k), program), {})}.items()}
                    groups.append(dataclasses.replace(g, textures=bound, condition=layouts[c][k][0], runs=layouts[c][k][1],
                                                      draws=other if state == 'blend' else None))
                replacements.append(dataclasses.replace(r.replacement, groups=groups))
            # clone_mesh appends the appearance and refuses one already listed, so each later mesh starts without it.
            if clones:pack['appearances'].pop()
            clones.append(outfit_compose.clone_mesh(source, graph, palette, pack, put, replacements, appearance, read_blob=read_blob,
                                                    put_graph=put_graph, rig_ids=rig_ids, textures=textures, mesh=mesh))
            group_blocks.update({(c, k): sha for c, shas in zip(owners, clones[-1]['blocks']) for k, sha in enumerate(shas)})
            group_of = {sha: (c, k) for c, shas in zip(owners, clones[-1]['blocks']) for k, sha in enumerate(shas)}
            def by_program(d):
                program = pass_program(programs, d)
                return {**assigned.get((mesh, None, program), {}), **assigned.get((mesh, group_of.get(d['indices']['sha256']), program), {})} \
                    if program else {}
            bind_programs(source, graph, clones[-1], by_program, put)
        if not clones:pack['appearances'].append({k: appearance[k] for k in ('id', 'name', 'kind', 'source')})
        segments = [s for c in clones for s in c['segments']]
        def cut_out(c, k, sha, register, channel, threshold):
            """Whether group k of component c, drawn as index block `sha`, binds a mask at ps-t<register>, which then cuts its draws."""
            if not (mask := next((f for s, f in results[c].group_textures[k].items() if s.rpartition('|')[2] == f'ps-t{register}'), None)):return False
            blob = texture(mask); level = blob.mips[0]
            if blob.rd_format_name not in outfit_compose.TEXTURE_FORMATS:return False
            record = dict(**put(blob.data[level['offset']:level['offset']+level['size']]), channel=channel, threshold=threshold,
                          texture=dict(width=level['width'], height=level['height'], rd_format_name=blob.rd_format_name, mip_count=1,
                                       mips=[dict(level, offset=0)]))
            new = 'outfit:'+appearance['id']+'/'+results[c].replacement.mesh
            for d in source['draws']:
                if d['mesh'] == new and d['indices']['sha256'] == sha:d['cutout'] = record
            return True
        # A cutout patch is reproduced on the draws of each group of mod geometry that binds its mask.
        cut = set()
        for patch, mask in mod.cutouts.items():
            for (c, k), sha in group_blocks.items():
                if cut_out(c, k, sha, *mask):cut.add(patch)
        # So is a clipping custom shader on the groups drawn under it.
        for (c, k), sha in group_blocks.items():
            if mod.shader_states.get(name := results[c].group_states[k]) == 'clip':
                approximated.append(('clip' if name in mod.clip_masks and cut_out(c, k, sha, *mod.clip_masks[name]) else 'none', name))
        warnings = [w for w in warnings if not (w.startswith('shader_patch_ignored:') and w.split(':')[1] in cut)]
        warnings += [f'custom_shader_approximated:{how}:{name}' for how, name in dict.fromkeys(approximated)]
        blocks = {(d['mesh'], d['indices']['sha256']) for d in source['draws']}
        for cid, (sha, runs) in sorted(template_runs.items()):
            new = 'outfit:'+appearance['id']+'/'+shown[cid]
            # Another component's geometry on the mesh moves the template's indices.
            if (new, sha) not in blocks:plan.warn('segment_unmappable:'+components[cid].section)
            else:segments += [dict(mesh=new, indices_sha256=sha, first=f, count=n, visible_when=w) for f, n, w in runs]
        items, program_meshes = [], {p[0] for p in assigned if len(p) > 2}
        for sid, value, mesh, default_file, filename, part in wanted:
            resource = resource_of(texture_rows, default_file, mesh)
            if resource is None:plan.warn('variant_unplaced:'+filename); continue
            new = 'outfit:'+appearance['id']+'/'+mesh
            found = [None] if part is None else [group_blocks[part[0], k] for k, layout in enumerate(layouts[part[0]]) if part[1] & set(layout[2])]
            # A variant replaces its resource in every draw of its mesh or block, also where a program binds it to another file.
            if mesh in program_meshes and any(mixed_files(source, mesh, new, resource, b) for b in found):plan.warn('variant_unplaced:'+filename); continue
            items += [(sid, value, new, resource, filename, b) for b in found]
        order = {s.id: i for i, s in enumerate(plan.settings)}
        variants, variant_textures, variant_bytes = mod_settings.place_variants(appearance['id'], source, sorted(items, key=lambda i: order[i[0]]),
                                                                                 texture, put, plan.warn)
        settings = mod_settings.entry(plan, segments, variant_textures)
        if settings['settings']:
            folder = pack_path.parent/'interaction'
            listed = pack_rows.listed(pack, 'interaction', mod_settings.FILE)
            table = read_json(folder/mod_settings.FILE) if listed else dict(schema=mod_settings.SCHEMA, appearances={})
            table['appearances'][appearance['id']] = settings; write_json(folder/mod_settings.FILE, table)
            if not listed:pack['interaction']['data'].append(dict(file=mod_settings.FILE))
            if variants:source['texture_variants'] = source.get('texture_variants', [])+variants
        named = {s['id'] for s in settings['settings']}
        warnings += [w for w in plan.warnings if w.split(':', 1)[0] in mod_settings.REPORTED and w not in warnings]
        return write_package(package, copy, output, appearance, cloned, hidden,
                             dict(scope='default state, the mod\'s switches as a table of segments and texture variants: a component with '
                                        'geometry of its own replaces its submesh, other clones keep their template index and vertex bytes; '
                                        'shape keys, morphs and the mod\'s shaders are not applied',
                                  components=rows, geometry=geometry, textures=texture_rows, unused_textures=unused, warnings=warnings, clones=clones,
                                  settings=dict(settings=len(named), fixed=plan.fixed,
                                                unused=[s.id for s in plan.settings if s.id not in named and s.id not in plan.fixed],
                                                segments=len(settings['segments']), variants=len(variants) if named else 0,
                                                variant_bytes=variant_bytes if named else 0, warnings=plan.warnings)), progress)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--package', type=Path, required=True, help='character package directory (holds character.json)')
    p.add_argument('--source', type=Path, required=True, help='EFMI mod directory (holds its .ini files) or EFF mod directory (holds its mod.ini)')
    p.add_argument('--output', type=Path, required=True, help='NEW directory for the package with the imported appearance')
    p.add_argument('--name', help='display name of the appearance; default the mod name')
    p.add_argument('--map', type=Path, help=MAP_SCHEMA+' file whose components and textures override the automatic match')
    a = p.parse_args(argv)
    print(json.dumps(import_outfit(a.package, a.source, a.output, a.name, a.map), ensure_ascii=False))


if __name__ == '__main__':
    main()
