#!/usr/bin/env python3
"""The one definition of the Windows frame table (vulkan/frame.bin of a character directory, magic EFWVKP01).

vulkan/frame.bin is little-endian: a Header, then every table in TABLES order. Each
record is packed (no padding); the Header holds every table's byte offset and
record count. Strings live in the `strings` table (NUL-terminated UTF-8, for
logs only) and are referenced by byte offset. Index fields hold NONE where
there is no referent. The same struct list generates the Python layouts the
writer packs and private/renderer/windows/package_format.h for the C++ reader:
  --write-header <path>   write the C++ header
  --check-header <path>   exit 1 when <path> differs from the generated header
"""
import argparse
import json
from pathlib import Path
import re
import struct
import sys

# Formats and states hold Vulkan's own values.
MAGIC = b'EFWVKP01'
# Of the whole package, bundle.json's `format` too; ActorNativeBundle.format names it again.
VERSION = 7
NONE = 0xFFFFFFFF
# The frame table's field of a bundle entry and its path in the folder that holds graph/; its blob records name files of that folder.
VULKAN = ('vulkan_frame', 'vulkan/frame.bin')

# type -> (struct code, C++ type)
TYPES = {'u8': ('B', 'uint8_t'), 'u32': ('I', 'uint32_t'), 'i32': ('i', 'int32_t'), 'f32': ('f', 'float'), 'u64': ('Q', 'uint64_t')}


class Struct:
    """One packed record: fields are (name, type, count); count > 1 is an array."""
    def __init__(self, name, spec):
        self.name = name; self.fields = []
        for item in spec.split():
            field, kind = item.split(':')
            count = 1
            if '[' in kind:kind, n = kind[:-1].split('['); count = int(n)
            self.fields.append((field, kind, count))
        self.format = '<'+''.join((str(c) if c > 1 else '')+TYPES[k][0] for _, k, c in self.fields)
        self.size = struct.calcsize(self.format)

    def pack(self, record):
        unknown = set(record)-{f for f, _, _ in self.fields}
        if unknown:raise KeyError('%s has no field %s' % (self.name, ', '.join(sorted(unknown))))
        values = []
        for f, k, c in self.fields:
            v = record.get(f, bytes(c) if k == 'u8' and c > 1 else [0]*c if c > 1 else 0)
            if c > 1:
                v = list(v)
                if len(v) != c:raise ValueError('%s.%s needs %d values' % (self.name, f, c))
                values += v
            else:values.append(v)
        return struct.pack(self.format, *values)

    def unpack(self, data, offset=0):
        flat = list(struct.unpack_from(self.format, data, offset)); out = {}
        for f, k, c in self.fields:
            if c > 1:out[f] = bytes(flat[:c]) if k == 'u8' else flat[:c]; del flat[:c]
            else:out[f] = flat.pop(0)
        return out


# Tables in file order. `strings` is raw bytes (count = byte length).
TABLES = ['strings', 'blobs', 'targets', 'textures', 'subresources', 'programs', 'program_bindings', 'input_layouts', 'input_elements',
          'samplers', 'blend_states', 'depth_stencil_states', 'rasterizer_states', 'passes', 'color_attachments', 'pass_reads',
          'draws', 'vertex_buffers', 'bindings', 'dynamic_addresses', 'producers']

STRUCTS = {
    'Header': Struct('Header', 'magic:u8[8] version:u32 header_bytes:u32 file_bytes:u32 width:u32 height:u32 output_target:u32 ' + ' '.join('%s_offset:u32 %s_count:u32' % (t, t) for t in TABLES)),
    # `file` names the blob by its path in the character directory (blob_name_ok); C++ checks the size on load.
    'Blob': Struct('Blob', 'size:u64 file:u32'),
    'Target': Struct('Target', 'name:u32 width:u32 height:u32 format:u32 is_depth:u32 has_stencil:u32'),
    'Texture': Struct('Texture', 'name:u32 dimension:u32 width:u32 height:u32 depth:u32 mip_count:u32 array_size:u32 format:u32 blob:u32 '
                      'first_subresource:u32 subresource_count:u32'),
    # In the order mip + face * mip_count.
    'Subresource': Struct('Subresource', 'offset:u32 row_pitch:u32 slice_pitch:u32 byte_count:u32'),
    'InputLayout': Struct('InputLayout', 'program:u32 first_element:u32 element_count:u32'),
    'Sampler': Struct('Sampler', 'mag_filter:u32 min_filter:u32 mipmap_mode:u32 address_u:u32 address_v:u32 address_w:u32 compare_enable:u32 compare_op:u32 '
                      'min_lod:f32 max_lod:f32'),
    # attachments: a VkPipelineColorBlendAttachmentState for each color of the pass, then zeros.
    'BlendState': Struct('BlendState', 'alpha_to_coverage:u32 attachments:u32[64]'),
    # front and back: a VkStencilOpState each.
    'DepthStencilState': Struct('DepthStencilState', 'depth_test:u32 depth_write:u32 depth_compare:u32 stencil_test:u32 front:u32[7] back:u32[7]'),
    'RasterizerState': Struct('RasterizerState', 'cull_mode:u32 front_face:u32 depth_bias:f32 depth_bias_slope:f32'),
    # depth_target and stencil_target name the same target when both exist.
    'Pass': Struct('Pass', 'name:u32 phase:u32 kind:u32 first_color:u32 color_count:u32 depth_target:u32 depth_load:u32 depth_store:u32 depth_clear:f32 '
                   'stencil_target:u32 stencil_load:u32 stencil_store:u32 stencil_clear:u32 first_read:u32 read_count:u32 has_viewport:u32 '
                   'viewport:f32[4] first_draw:u32 draw_count:u32'),
    'ColorAttachment': Struct('ColorAttachment', 'target:u32 load:u32 store:u32 clear:f32[4]'),
    'PassRead': Struct('PassRead', 'source:u32 index:u32'),
    # Element i of the draw's layout reads vertex buffer first_vertex_buffer + i from its start; index_type a VkIndexType. `mesh` (here and in
    # DynamicAddress) is the string offset of the mesh name; source_draw is the source manifest draw, an auxiliary draw's the one it shows with,
    # -1 for none.
    'Draw': Struct('Draw', 'kind:u32 vs_program:u32 ps_program:u32 input_layout:u32 first_vertex_buffer:u32 vertex_buffer_count:u32 index_blob:u32 '
                   'index_type:u32 index_count:u32 vertex_count:u32 blend_state:u32 depth_stencil_state:u32 rasterizer_state:u32 mesh:u32 '
                   'source_draw:i32 first_binding:u32 binding_count:u32'),
    'VertexBuffer': Struct('VertexBuffer', 'blob:u32 stride:u32 byte_count:u32'),
    # A buffer the C++ uploads each frame, starting from default_blob; a ubo's byte_count is the block size of the SPIR-V that binds it.
    'DynamicAddress': Struct('DynamicAddress', 'pass:u32 draw_kind:u32 draw_index:u32 category:u32 set:u32 binding:u32 byte_count:u32 byte_width:u32 '
                             'default_blob:u32 semantics:u32 mesh:u32 post_role:u32 name:u32'),
    # One producer input per record, by ProducerKind (vulkan_producers.py producer_records): the field use
    # and the `values` layout of each kind are listed there.
    'Producer': Struct('Producer', 'kind:u32 name:u32 index:u32 node:u32 count:u32 values:f32[16]'),
    # spirv_blob: the game's original SPIR-V, NONE for one of the renderer's own; entry: the name of its one OpEntryPoint.
    'VkProgram': Struct('VkProgram', 'stage:u32 spirv_blob:u32 first_binding:u32 binding_count:u32 name:u32 entry:u32'),
    # From SPIR-V reflection, by (set, binding): category a VkCategory, kind a BindingKind (cb for ubos, structured for ssbos), stride
    # the ssbo's runtime array stride, block_bytes the ubo block size.
    'VkProgramBinding': Struct('VkProgramBinding', 'category:u32 set:u32 binding:u32 kind:u32 stride:u32 block_bytes:u32'),
    # The SPIR-V input `location` and the Unity vertex channel its buffer holds.
    'VkInputElement': Struct('VkInputElement', 'location:u32 channel:u32 format:u32'),
    # The descriptor (set, binding) of the stage's program; a product draw reads pass read i at set 0, binding i.
    'VkBinding': Struct('VkBinding', 'stage:u32 set:u32 binding:u32 source:u32 index:u32'),
}
TABLE_STRUCTS = {'blobs': 'Blob', 'targets': 'Target', 'textures': 'Texture', 'subresources': 'Subresource', 'programs': 'VkProgram',
                 'program_bindings': 'VkProgramBinding', 'input_layouts': 'InputLayout', 'input_elements': 'VkInputElement', 'samplers': 'Sampler',
                 'blend_states': 'BlendState', 'depth_stencil_states': 'DepthStencilState', 'rasterizer_states': 'RasterizerState',
                 'passes': 'Pass', 'color_attachments': 'ColorAttachment', 'pass_reads': 'PassRead', 'draws': 'Draw',
                 'vertex_buffers': 'VertexBuffer', 'bindings': 'VkBinding', 'dynamic_addresses': 'DynamicAddress', 'producers': 'Producer'}

# Enumerations written into the package; the C++ header carries the same values.
ENUMS = {
    'Stage': {'vertex': 0, 'pixel': 1},
    'BindingKind': {'cb': 0, 'structured': 1, 'tex2d': 2, 'tex3d': 3, 'cube': 4, 'tex2darray': 5, 'sampler': 6},
    'TextureDimension': {'2D': 0, '3D': 1, 'Cube': 2, '2DArray': 3},
    'PassKind': {'render': 0, 'depth_copy': 1, 'linearize_post': 2, 'downsample_l1': 3, 'clear_only': 4, 'downsample_add': 5},
    'Load': {'dontCare': 0, 'load': 1, 'clear': 2},
    'Store': {'dontCare': 0, 'store': 1},
    'ReadSource': {'target': 0, 'texture': 1},
    'DrawKind': {'source': 0, 'auxiliary': 1, 'fullscreen': 2, 'product': 3},
    'BindingSource': {'dynamic': 0, 'target': 1, 'texture': 2, 'sampler': 3},
    'Category': {'ubos': 0, 'ssbos': 1},
    # SPIR-V reflection categories of a VkProgramBinding.
    'VkCategory': {'ubos': 0, 'ssbos': 1, 'separate_images': 2, 'separate_samplers': 3},
    'Semantic': {'Transform': 1, 'Global': 2, 'PerDraw': 4, 'Skin': 8, 'ShadowVB': 16, 'ShadowData': 32, 'LightData': 64, 'Bins': 128,
                 'PerMaterial': 256, 'PerPass': 512, 'LightShadows': 1024, 'FootShade': 2048},
    'PostRole': {'none': 0, 'cameraGlobal': 1, 'apply': 2, 'grading': 3, 'apply_black': 4},
    'ProducerKind': {'convention': 0, 'camera_endpoint': 1, 'camera_settings': 2, 'key_light': 3, 'environment': 6, 'shadow': 7,
                     'shadow_sphere': 8, 'bins': 9, 'post_look': 10, 'time': 11, 'charinfo': 13, 'charinfo_light': 14,
                     'charinfo_light_place': 15, 'foot_shade_capsule': 16},
    'ToneMapping': {'aces_modified': 0},
}


# The VkFormats a texture may have: texels a block's side, bytes a block.
TEXEL_BLOCKS = {9: (1, 1), 16: (1, 2), 37: (1, 4), 43: (1, 4), 44: (1, 4), 64: (1, 4), 70: (1, 2), 76: (1, 2), 83: (1, 4), 97: (1, 8), 100: (1, 4),
                109: (1, 16), 122: (1, 4), 133: (4, 8), 134: (4, 8), 137: (4, 16), 138: (4, 16), 139: (4, 8), 141: (4, 16), 143: (4, 16),
                144: (4, 16), 145: (4, 16), 146: (4, 16)}


def table_struct(name):return STRUCTS[TABLE_STRUCTS[name]]


def read_table(data):
    """(header, {table: records, `strings` its bytes}) of frame table `data`; ValueError names what is not one or a table
    that lies outside the file."""
    if data[:8] != MAGIC:raise ValueError('frame table is not %s' % MAGIC.decode())
    head = STRUCTS['Header']
    if len(data) < head.size:raise ValueError('frame table is shorter than its header')
    h = head.unpack(data)
    if h['version'] != VERSION:raise ValueError('frame table is format %d, not %d' % (h['version'], VERSION))
    if h['header_bytes'] != head.size or h['file_bytes'] != len(data):
        raise ValueError('frame table is %d bytes with a header of %d, its header says %d and %d' % (len(data), head.size, h['file_bytes'], h['header_bytes']))
    tables = {}
    for t in TABLES:
        size = 1 if t == 'strings' else table_struct(t).size
        offset, end = h[t+'_offset'], h[t+'_offset']+h[t+'_count']*size
        if offset < head.size or end > len(data):raise ValueError('frame table %s lies outside the file' % t)
        body = data[offset:end]
        tables[t] = bytearray(body) if t == 'strings' else [table_struct(t).unpack(body, i*size) for i in range(h[t+'_count'])]
    return h, tables


def write_table(header, tables):
    """Frame table bytes of `header` and `tables` (read_table's): each table 16-byte aligned after the Header."""
    head = STRUCTS['Header']; layout = []; offset = head.size
    for t in TABLES:
        body = bytes(tables[t]) if t == 'strings' else b''.join(table_struct(t).pack(r) for r in tables[t])
        offset = (offset+15) & ~15; layout.append((t, offset, body)); offset += len(body)
    values = dict(header, magic=MAGIC, version=VERSION, header_bytes=head.size, file_bytes=offset)
    for t, o, body in layout:values[t+'_offset'] = o; values[t+'_count'] = len(body) if t == 'strings' else len(tables[t])
    out = bytearray(offset); out[:head.size] = head.pack(values)
    for _, o, body in layout:out[o:o+len(body)] = body
    return bytes(out)


def text(strings, offset):
    """The NUL-terminated string at `offset` of a strings table, None for NONE."""
    return None if offset == NONE else bytes(strings[offset:strings.index(b'\0', offset)]).decode()


SEGMENT = re.compile(r'[A-Za-z0-9._-]+')
# The names under it are the renderer's own files (the stage every character stands on), which no package holds.
STAGE = 'stage/'
GARMENTS = 'interaction/garments.json'


def blob_name_ok(name):
    """A relative path that stays in the character directory: '/'-separated segments of [A-Za-z0-9._-], none '.' or '..'."""
    return all(SEGMENT.fullmatch(s) and s not in ('.', '..') for s in name.split('/'))


def blob_names(data):
    """The entry name of each blob record of frame table `data`; ValueError when one leaves the character directory."""
    _, t = read_table(data); names = {text(t['strings'], b['file']) for b in t['blobs']}
    bad = sorted(n for n in names if not blob_name_ok(n))
    if bad:raise ValueError('frame table blob names leave the character directory: %s' % ', '.join(bad))
    return names


def file_names(value):
    """Each string "file" of a dict under value, rows nested in a row included."""
    if isinstance(value, dict):
        if isinstance(value.get('file'), str):yield value['file']
        for child in value.values():yield from file_names(child)
    elif isinstance(value, list):
        for child in value:yield from file_names(child)


def package_files(root):
    """The names an extracted package at root reaches from its character.json, bundle.json among them: each "file" of a
    reached document, from the package root, and each blob a reached frame table names, but those under STAGE.
    The garments are read by their own name, no document names them. ValueError for a missing document and
    for a clip without its own keys."""
    runtime = {'character.json'}; queue = [json.loads((root/'character.json').read_bytes())]
    if (root/GARMENTS).is_file():queue.append({'file': GARMENTS})
    while queue:
        for name in file_names(queue.pop()):
            if name in runtime or name.startswith(STAGE):continue
            runtime.add(name)
            if name.endswith('.json'):
                if not (root/name).is_file():raise ValueError('reference names no package entry: '+name)
                queue.append(doc := json.loads((root/name).read_bytes()))
                # The renderer reads each clip's own keys: another clip naming the same entry does not stand for them.
                if isinstance(doc, dict) and str(doc.get('schema')).startswith('metal-actor-clip-'):
                    keys = doc.get('keys')
                    if not (isinstance(keys, dict) and isinstance(keys.get('file'), str)):raise ValueError('actor clip names no keys: '+name)
            elif name == VULKAN[1]:runtime.update(n for n in blob_names((root/name).read_bytes()) if not n.startswith(STAGE))
    return runtime


def enumerator(name):return 'k'+''.join(p[:1].upper()+p[1:] for p in name.split('_'))


def header_text():
    out = ['// Generated by characters/packaging/package_format.py --write-header; do not edit.',
           '// The Windows frame table (vulkan/frame.bin): little-endian, packed records, tables in Header order.',
           '#ifndef EFW_PACKAGE_FORMAT_H', '#define EFW_PACKAGE_FORMAT_H', '', '#include <cstdint>', '', 'namespace efw {', '',
           'constexpr char kMagic[9] = "%s";' % MAGIC.decode(), 'constexpr uint32_t kVersion = %d;' % VERSION,
           'constexpr uint32_t kNone = 0x%08Xu;' % NONE, '']
    for enum, values in ENUMS.items():
        out.append('enum class %s : uint32_t {' % enum)
        out += ['    %s = %d,' % (enumerator(k), v) for k, v in values.items()]
        out += ['};', '']
    out += ['// The VkFormats a texture may have: texels a side and bytes of a block.', 'struct TexelBlock {', '    uint32_t format, texels, bytes;', '};',
            'constexpr TexelBlock kTexelBlocks[] = {', *('    {%d, %d, %d},' % (f, *b) for f, b in TEXEL_BLOCKS.items()), '};', '']
    out += ['#pragma pack(push, 1)', '']
    for s in STRUCTS.values():
        out.append('struct %s {' % s.name)
        out += ['    %s %s%s;' % (TYPES[k][1], f, '[%d]' % c if c > 1 else '') for f, k, c in s.fields]
        out += ['};', 'static_assert(sizeof(%s) == %d, "%s layout");' % (s.name, s.size, s.name), '']
    out += ['#pragma pack(pop)', '', '}  // namespace efw', '', '#endif  // EFW_PACKAGE_FORMAT_H', '']
    return '\n'.join(out)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument('--write-header', metavar='PATH', type=Path)
    group.add_argument('--check-header', metavar='PATH', type=Path)
    a = ap.parse_args()
    if a.write_header:
        a.write_header.parent.mkdir(parents=True, exist_ok=True); a.write_header.write_text(header_text(), encoding='utf-8'); return
    if not a.check_header.is_file() or a.check_header.read_text(encoding='utf-8') != header_text():
        sys.exit('%s differs from the generated package format header' % a.check_header)
    print('%s matches the package format' % a.check_header)


if __name__ == '__main__':main()
