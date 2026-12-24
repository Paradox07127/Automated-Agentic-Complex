"""Makes the Windows frame table (vulkan/frame.bin, package_format.py) of a character package from its documents.

`table` lays it out from the source manifest, frame graph, palette and presentation documents with the programs `spirv` gives; `rebuild`
does so in the app, with the programs of the table the package ships.
"""
import copy
import json
import struct

import neutral_package
import package_format as fmt
from vulkan_actors import Character, actor_records, need, sole_records
import vulkan_producers as producers

NONE = fmt.NONE
E = fmt.ENUMS


def rkey(r):return '%s:%s:%s' % (r.get('category'), r.get('set'), r.get('binding'))


# ---- formats ---------------------------------------------------------------------------------------------

DXGI = dict(UNKNOWN=0, R32G32B32A32_FLOAT=2, R32G32B32A32_UINT=3, R32G32B32_FLOAT=6, R32G32B32_UINT=7, R16G16B16A16_FLOAT=10,
            R32G32_FLOAT=16, R32G32_UINT=17, R32G8X24_TYPELESS=19, D32_FLOAT_S8X24_UINT=20, R32_FLOAT_X8X24_TYPELESS=21,
            R10G10B10A2_UNORM=24, R11G11B10_FLOAT=26, R8G8B8A8_UNORM=28, R8G8B8A8_UNORM_SRGB=29, R16G16_FLOAT=34, R32_TYPELESS=39,
            D32_FLOAT=40, R32_FLOAT=41, R32_UINT=42, R8G8_UNORM=49, R16_TYPELESS=53, R16_FLOAT=54, D16_UNORM=55, R16_UNORM=56,
            R16_UINT=57, R8_UNORM=61, BC1_UNORM=71, BC1_UNORM_SRGB=72, BC3_UNORM=77, BC3_UNORM_SRGB=78, BC4_UNORM=80, BC5_UNORM=83,
            B8G8R8A8_UNORM=87, BC6H_UF16=95, BC6H_SF16=96, BC7_UNORM=98, BC7_UNORM_SRGB=99)
# Metal and Vulkan names -> (texture, RTV/DSV, SRV) DXGI names; None where there is no RTV/DSV.
COLOR = {('rgba8Unorm', 'R8G8B8A8_UNORM'): 'R8G8B8A8_UNORM', ('rgba8Unorm_srgb', 'R8G8B8A8_SRGB'): 'R8G8B8A8_UNORM_SRGB',
         ('rgb10a2Unorm', 'A2B10G10R10_UNORM_PACK32'): 'R10G10B10A2_UNORM', ('rgba16Float', 'R16G16B16A16_SFLOAT'): 'R16G16B16A16_FLOAT',
         ('rgba32Float', 'R32G32B32A32_SFLOAT'): 'R32G32B32A32_FLOAT', ('rg11b10Float', 'B10G11R11_UFLOAT_PACK32'): 'R11G11B10_FLOAT',
         ('r32Float', 'R32_SFLOAT'): 'R32_FLOAT', ('rg8Unorm', 'R8G8_UNORM'): 'R8G8_UNORM', ('r8Unorm', 'R8_UNORM'): 'R8_UNORM',
         ('r16Float', 'R16_SFLOAT'): 'R16_FLOAT', ('r16Unorm', 'R16_UNORM'): 'R16_UNORM', ('rg16Float', 'R16G16_SFLOAT'): 'R16G16_FLOAT',
         ('bgra8Unorm', 'B8G8R8A8_UNORM'): 'B8G8R8A8_UNORM'}
FORMATS = {name: (d, d, d) for names, d in COLOR.items() for name in names}
FORMATS.update({'depth32Float_stencil8': ('R32G8X24_TYPELESS', 'D32_FLOAT_S8X24_UINT', 'R32_FLOAT_X8X24_TYPELESS'),
                'depth32Float': ('R32_TYPELESS', 'D32_FLOAT', 'R32_FLOAT'), 'depth16Unorm': ('R16_TYPELESS', 'D16_UNORM', 'R16_UNORM')})
BLOCK = {'BC1_RGB_UNORM_BLOCK': 'BC1_UNORM', 'BC1_RGBA_UNORM_BLOCK': 'BC1_UNORM', 'BC1_RGB_SRGB_BLOCK': 'BC1_UNORM_SRGB',
         'BC1_RGBA_SRGB_BLOCK': 'BC1_UNORM_SRGB', 'BC3_UNORM_BLOCK': 'BC3_UNORM', 'BC3_SRGB_BLOCK': 'BC3_UNORM_SRGB',
         'BC4_UNORM_BLOCK': 'BC4_UNORM', 'BC5_UNORM_BLOCK': 'BC5_UNORM', 'BC6H_UFLOAT_BLOCK': 'BC6H_UF16', 'BC6H_SFLOAT_BLOCK': 'BC6H_SF16',
         'BC7_UNORM_BLOCK': 'BC7_UNORM', 'BC7_SRGB_BLOCK': 'BC7_UNORM_SRGB'}
FORMATS.update({name: (d, None, d) for name, d in BLOCK.items()})
DEPTH = {'depth32Float_stencil8', 'depth32Float', 'depth16Unorm'}
STENCIL = {'depth32Float_stencil8'}
# Vertex attribute formats -> (DXGI name, components, component type).
VERTEX = {'R32_SFLOAT': ('R32_FLOAT', 1, 'FLOAT'), 'R32G32_SFLOAT': ('R32G32_FLOAT', 2, 'FLOAT'), 'R32G32B32_SFLOAT': ('R32G32B32_FLOAT', 3, 'FLOAT'),
          'R32G32B32A32_SFLOAT': ('R32G32B32A32_FLOAT', 4, 'FLOAT'), 'R32_UINT': ('R32_UINT', 1, 'UINT'), 'R32G32_UINT': ('R32G32_UINT', 2, 'UINT'),
          'R32G32B32_UINT': ('R32G32B32_UINT', 3, 'UINT'), 'R32G32B32A32_UINT': ('R32G32B32A32_UINT', 4, 'UINT')}
INDEX_FORMAT = {2: DXGI['R16_UINT'], 4: DXGI['R32_UINT']}
BIND_SHADER_RESOURCE, BIND_RENDER_TARGET, BIND_DEPTH_STENCIL = 0x8, 0x20, 0x40
MISC_TEXTURECUBE = 0x4


def target_formats(name):
    """(texture, RTV/DSV, SRV) DXGI values, bind flags, is depth, has stencil of a graph target format."""
    need(name in FORMATS and FORMATS[name][1] is not None, 'target format %s has no D3D11 render target mapping' % name)
    texture, view, srv = (DXGI[f] for f in FORMATS[name]); depth = name in DEPTH
    return texture, view, srv, BIND_SHADER_RESOURCE | (BIND_DEPTH_STENCIL if depth else BIND_RENDER_TARGET), depth, name in STENCIL


def texture_format(name):
    need(name in FORMATS and name not in DEPTH, 'texture encoding %s has no D3D11 format' % name)
    return DXGI[FORMATS[name][0]]


# ---- states ----------------------------------------------------------------------------------------------

COMPARE = {0: 8, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8}
COMPARE_NAMES = {'never': 1, 'less': 2, 'equal': 3, 'lessEqual': 4, 'greater': 5, 'notEqual': 6, 'greaterEqual': 7, 'always': 8}
STENCIL_OP = {u: u+1 for u in range(8)}
# Unity BlendMode -> D3D11_BLEND.
BLEND = {0: 1, 1: 2, 2: 9, 3: 3, 4: 10, 5: 5, 6: 4, 7: 7, 8: 8, 9: 11, 10: 6}
# D3D11 alpha factors take no *_COLOR: SRC_COLOR, INV_SRC_COLOR, DEST_COLOR, INV_DEST_COLOR -> the *_ALPHA one.
ALPHA_FACTOR = {3: 5, 4: 6, 9: 7, 10: 8}
BLEND_OP = {u: u+1 for u in range(5)}
CULL = {0: 1, 1: 2, 2: 3}
FILL_SOLID, DEPTH_WRITE_ZERO, DEPTH_WRITE_ALL = 3, 0, 1
DEFAULT_TARGET_BLEND = dict(blend_enable=0, src_blend=2, dest_blend=1, blend_op=1, src_blend_alpha=2, dest_blend_alpha=1, blend_op_alpha=1, render_target_write_mask=15)


def integer(value, label):
    need(value is not None, 'missing native state %s' % label)
    need(float(value).is_integer(), 'inexact native state %s: %r' % (label, value))
    return int(value)


def lookup(table, value, label):
    need(value in table, 'unmapped %s %r' % (label, value))
    return table[value]


def color_mask(unity):
    """Unity R=8 G=4 B=2 A=1 -> D3D11 RED=1 GREEN=2 BLUE=4 ALPHA=8."""
    return (unity >> 3 & 1) | (unity >> 2 & 1) << 1 | (unity >> 1 & 1) << 2 | (unity & 1) << 3


def blend_desc(state, color_count):
    fields = state['fields']; out = dict(alpha_to_coverage_enable=int(integer(fields.get('alphaToMask'), 'alphaToMask') != 0), independent_blend_enable=1)
    for k, v in DEFAULT_TARGET_BLEND.items():out[k] = [v]*8
    for i in range(color_count):
        b = state['blend'].get('rtBlend%d' % i); need(b is not None, 'missing source blend state rtBlend%d' % i)
        n = {k: integer(b.get(k), 'blend '+k) for k in ('srcBlend', 'destBlend', 'srcBlendAlpha', 'destBlendAlpha', 'blendOp', 'blendOpAlpha', 'colMask')}
        need(n['blendOp'] in BLEND_OP and n['blendOpAlpha'] in BLEND_OP, 'unsupported advanced blend operation %d/%d' % (n['blendOp'], n['blendOpAlpha']))
        values = dict(blend_enable=int(not (n['srcBlend'] == 1 and n['destBlend'] == 0 and n['srcBlendAlpha'] == 1 and n['destBlendAlpha'] == 0 and n['blendOp'] == 0 and n['blendOpAlpha'] == 0)),
                      src_blend=lookup(BLEND, n['srcBlend'], 'blend factor'), dest_blend=lookup(BLEND, n['destBlend'], 'blend factor'),
                      blend_op=BLEND_OP[n['blendOp']], blend_op_alpha=BLEND_OP[n['blendOpAlpha']], render_target_write_mask=color_mask(n['colMask']))
        for k in ('src_blend_alpha', 'dest_blend_alpha'):
            f = lookup(BLEND, n['srcBlendAlpha' if k == 'src_blend_alpha' else 'destBlendAlpha'], 'blend factor'); values[k] = ALPHA_FACTOR.get(f, f)
        for k, v in values.items():out[k][i] = v
    return out


def stencil_values(state):
    mode = state.get('stencil_mode') or 'common'
    need(mode in ('common', 'separate'), 'unknown stencil mode %s' % mode)
    faces = ('stencilOp', 'stencilOp') if mode == 'common' else ('stencilOpFront', 'stencilOpBack')
    for f in faces:need(f in state.get('stencil', {}), 'missing selected stencil state %s' % f)
    return [state['stencil'][f] for f in faces]


def depth_stencil_desc(state, has_depth, has_stencil):
    fields = state['fields']
    ref = integer(fields.get('stencilRef'), 'stencilRef'); need(0 <= ref <= 255, 'stencilRef out of range')
    out = dict(depth_enable=int(has_depth), depth_write_mask=DEPTH_WRITE_ZERO, depth_func=8, stencil_enable=int(has_stencil),
               stencil_read_mask=255, stencil_write_mask=255, stencil_ref=ref)
    if has_depth:
        out['depth_func'] = lookup(COMPARE, integer(fields.get('zTest'), 'zTest'), 'compare function')
        out['depth_write_mask'] = DEPTH_WRITE_ALL if integer(fields.get('zWrite'), 'zWrite') else DEPTH_WRITE_ZERO
    faces = stencil_values(state) if has_stencil else [None, None]
    for prefix, face in zip(('front', 'back'), faces):
        if face is None:out.update({prefix+'_fail_op': 1, prefix+'_depth_fail_op': 1, prefix+'_pass_op': 1, prefix+'_func': 8}); continue
        out[prefix+'_fail_op'] = lookup(STENCIL_OP, integer(face.get('fail'), 'stencil fail'), 'stencil op')
        out[prefix+'_depth_fail_op'] = lookup(STENCIL_OP, integer(face.get('zFail'), 'stencil zFail'), 'stencil op')
        out[prefix+'_pass_op'] = lookup(STENCIL_OP, integer(face.get('pass'), 'stencil pass'), 'stencil op')
        out[prefix+'_func'] = lookup(COMPARE, integer(face.get('comp'), 'stencil comp'), 'compare function')
    if has_stencil:
        for k in ('stencilReadMask', 'stencilWriteMask'):
            v = integer(fields.get(k), k); need(0 <= v <= 255, '%s out of range' % k)
            out['stencil_read_mask' if k == 'stencilReadMask' else 'stencil_write_mask'] = v
    return out


def rasterizer_desc(state, front_facing):
    fields = state['fields']
    need(front_facing in ('clockwise', 'counterClockwise'), 'explicit pass front face required')
    need('offsetUnits' in fields and 'offsetFactor' in fields, 'missing source depth bias')
    return dict(fill_mode=FILL_SOLID, cull_mode=lookup(CULL, integer(fields.get('culling'), 'culling'), 'cull mode'),
                front_counter_clockwise=int(front_facing == 'counterClockwise'), depth_bias=integer(fields['offsetUnits'], 'offsetUnits'),
                depth_bias_clamp=0.0, slope_scaled_depth_bias=float(fields['offsetFactor']), depth_clip_enable=int(integer(fields.get('zClip'), 'zClip') != 0),
                scissor_enable=0, multisample_enable=0, antialiased_line_enable=0)


def simple_state(color_count):
    """A native state with one opaque blend per color: ZWrite Off, ZTest Always, Cull Off, Blend Off."""
    blend = {'rtBlend%d' % i: dict(srcBlend=1, destBlend=0, srcBlendAlpha=1, destBlendAlpha=0, blendOp=0, blendOpAlpha=0, colMask=15) for i in range(color_count)}
    return dict(fields=dict(alphaToMask=0, zTest=8, zWrite=0, culling=0, stencilRef=0, stencilReadMask=255, stencilWriteMask=255, zClip=1, offsetUnits=0, offsetFactor=0),
                stencil=dict(stencilOp=dict(comp=8, fail=0, zFail=0, **{'pass': 0})), blend=blend)


# ---- samplers --------------------------------------------------------------------------------------------

ADDRESS = {'repeat': 1, 'mirrorRepeat': 2, 'clampToEdge': 3}
FLOAT32_MAX = 3.402823466e+38


def sampler_desc(spec):
    need(spec['min_filter'] in ('nearest', 'linear') and spec['mag_filter'] in ('nearest', 'linear') and spec['mip_filter'] in ('notMipmapped', 'nearest', 'linear'), 'invalid sampler filter')
    aniso = int(spec.get('max_anisotropy', 1)); need(1 <= aniso <= 16, 'invalid sampler anisotropy')
    lod_min, lod_max = float(spec['lod_min']), float(spec['lod_max']); need(0 <= lod_min <= lod_max, 'invalid sampler LOD range')
    if aniso > 1:filter = 0x55
    else:filter = (0x10 if spec['min_filter'] == 'linear' else 0)|(0x04 if spec['mag_filter'] == 'linear' else 0)|(0x01 if spec['mip_filter'] == 'linear' else 0)
    compare = spec.get('compare')
    if compare is not None:filter |= 0x80
    address = [lookup(ADDRESS, spec.get('address_mode_'+axis) or spec['address_mode'], 'address mode') for axis in 'uvw']
    return dict(filter=filter, address_u=address[0], address_v=address[1], address_w=address[2], mip_lod_bias=0.0, max_anisotropy=aniso,
                comparison_func=lookup(COMPARE_NAMES, compare, 'compare function') if compare is not None else 1, border_color=[0.0]*4,
                min_lod=lod_min, max_lod=0.0 if spec['mip_filter'] == 'notMipmapped' else min(lod_max, FLOAT32_MAX))


def carrier_sampler(carrier):
    """MetalRenderer's source carrier rule: filter Point/Bilinear/Trilinear, wrap Repeat/Clamp."""
    need(carrier.get('filter') in ('Bilinear', 'Point', 'Trilinear') and carrier.get('wrap') in ('Repeat', 'Clamp'), 'unknown source sampler carrier %s' % carrier.get('sampler_name'))
    point = carrier['filter'] == 'Point'
    return dict(min_filter='nearest' if point else 'linear', mag_filter='nearest' if point else 'linear', mip_filter='linear' if carrier['filter'] == 'Trilinear' else 'nearest',
                address_mode='repeat' if carrier['wrap'] == 'Repeat' else 'clampToEdge', lod_min=0, lod_max=FLOAT32_MAX, max_anisotropy=1)


# ---- textures (TextureLayout.swift:15-61) ------------------------------------------------------------------------

def block(name):
    if name in ('BC1_RGB_UNORM_BLOCK', 'BC1_RGB_SRGB_BLOCK', 'BC1_RGBA_UNORM_BLOCK', 'BC1_RGBA_SRGB_BLOCK', 'BC4_UNORM_BLOCK'):return 4, 8
    if name in ('BC3_UNORM_BLOCK', 'BC3_SRGB_BLOCK', 'BC5_UNORM_BLOCK', 'BC6H_UFLOAT_BLOCK', 'BC6H_SFLOAT_BLOCK', 'BC7_UNORM_BLOCK', 'BC7_SRGB_BLOCK'):return 4, 16
    sizes = {'R8_UNORM': 1, 'R8G8_UNORM': 2, 'R16_UNORM': 2, 'R16_SFLOAT': 2, 'A2B10G10R10_UNORM_PACK32': 4, 'B10G11R11_UFLOAT_PACK32': 4,
             'B8G8R8A8_UNORM': 4, 'R8G8B8A8_UNORM': 4, 'R8G8B8A8_SRGB': 4, 'R32_SFLOAT': 4, 'R16G16_SFLOAT': 4, 'R16G16B16A16_SFLOAT': 8, 'R32G32B32A32_SFLOAT': 16}
    need(name in sizes, 'unsupported source texture encoding %s' % name)
    return 1, sizes[name]


def encoding(spec):
    """rd_format_name, or the original v1 loader's TextureFormat values (Manifest.swift:90-101)."""
    if spec.get('rd_format_name'):return spec['rd_format_name']
    space = spec.get('storage_color_space_raw'); need(space in (0, 1), 'texture color-space interpretation missing')
    names = {4: 'R8G8B8A8_SRGB' if space == 1 else 'R8G8B8A8_UNORM', 24: 'BC6H_UFLOAT_BLOCK', 25: 'BC7_SRGB_BLOCK' if space == 1 else 'BC7_UNORM_BLOCK', 27: 'BC5_UNORM_BLOCK'}
    need(spec.get('unity_format') in names, 'texture needs an explicit supported encoding')
    return names[spec['unity_format']]


def texture_layout(spec, data):
    """D3D11 subresources (mip + face * mips) as TextureLayout.slices: offset, row/slice pitch, byte count."""
    w, h, d, mips = spec['width'], spec['height'], spec.get('depth') or 1, spec['mip_count']
    need(0 < w <= 16384 and 0 < h <= 16384 and 0 < d <= 2048 and 0 < mips <= 15, 'invalid texture dimensions/mips')
    dimension = spec.get('dimension'); cube = dimension == 'Cube' or spec.get('face_count') == 6; array = dimension == '2DArray'
    faces = 6 if cube else (spec.get('array_length') or 0) if array else 1
    need(0 < faces <= 2048 and (spec.get('face_count') or (6 if cube else 1)) == (6 if cube else 1) and (not cube or w == h) and (not array or d == 1)
         and dimension in (None, 'Cube', '2D', '3D', '2DArray'), 'unsupported texture dimension')
    bw, bb = block(encoding(spec)); need(bw == 1 or d == 1, 'compressed 3D texture unsupported')
    need(mips <= max(w, h, d).bit_length(), 'mip count exceeds full chain')
    listed = spec.get('mips'); need(listed is None or len(listed) == mips, 'incomplete mip descriptors')
    out = []; offset = 0
    for face in range(faces):
        for level in range(mips):
            mw, mh, md = max(1, w >> level), max(1, h >> level), max(1, d >> level)
            row = (mw+bw-1)//bw*bb; image = row*((mh+bw-1)//bw); count = image*md
            need(offset+count <= len(data), 'truncated texture face/mip payload')
            if listed and not cube and not array:
                m = listed[level]
                need(m['level'] == level and m['width'] == mw and m['height'] == mh and m['offset'] == offset and m['size'] == count, 'mip layout differs from encoded payload')
            out.append(dict(offset=offset, row_pitch=row, slice_pitch=image, byte_count=count)); offset += count
    need(offset == len(data), 'texture payload has trailing bytes')
    return dict(dimension='Cube' if cube else '2DArray' if array else '3D' if dimension == '3D' else '2D', faces=faces, subresources=out)


# ---- graph rewrites --------------------------------------------------------------------------------------

BLACK_PHASE = 'uber-post-black'


def clear(target):return dict(target=target, load='clear', store='store', clear=[0, 0, 0, 0])


def package_passes(scene, product):
    """The package's targets and passes. With the fused 2x grade, uber-post's post-gamma (2x RGBA32F) goes through
    linearize-post-2x -> post-linear-2x (2x RGBA16F) and downsample-l1 -> the post output, which takes post-gamma's scene target
    slot; post-gamma and post-linear-2x follow. With presentation_additive the same uber-post draw at 1x with the apply CB's exposure scale zeroed (post role apply_black) writes the black level
    post-black-gamma, linearize-post-black writes post-black-linear, and downsample-add sums the a=0 taps of post-linear-2x above it
    into the additive target. Returns (targets, passes)."""
    passes = copy.deepcopy(scene['passes']); ubers = [i for i, p in enumerate(passes) if p['phase'] == 'uber-post']
    need(len(ubers) == 1, 'the fused grade needs one uber-post, not %d' % len(ubers))
    i = ubers[0]; uber = passes[i]
    need([c['target'] for c in uber['colors']] == ['post-gamma'] and len(uber['fullscreen']) == 1, 'fused uber-post must write only post-gamma')
    post = product['output']
    out = next(t for t in product['targets'] if t['id'] == post)
    need(out['width']*2 == scene['width'] and out['height']*2 == scene['height'] and out['format'] == 'rgba16Float', 'fused grade needs a 2x render over an RGBA16F post output')
    additive = product['fused_post'].get('presentation_additive')
    added = ['post-linear-2x']+(['post-black-gamma', 'post-black-linear'] if additive else [])
    need(not set(added) & {t['id'] for t in scene['targets']+product['targets']}, '%s already exist' % '/'.join(added))
    gamma = next(t for t in scene['targets'] if t['id'] == 'post-gamma')
    targets = [out if t is gamma else t for t in scene['targets']]+[t for t in product['targets'] if t is not out]
    targets += [gamma, dict(id='post-linear-2x', width=scene['width'], height=scene['height'], format='rgba16Float')]
    inserted = [
        dict(id='linearize-post-2x', phase='l1', kind='linearize_post', reads=['post-gamma'], draws=[], front_facing='clockwise', colors=[clear('post-linear-2x')]),
        dict(id='downsample-l1', phase='l1', kind='downsample_l1', reads=['post-linear-2x'], draws=[], front_facing='clockwise', colors=[dict(uber['colors'][0], target=post)])]
    if additive:
        targets += [dict(id='post-black-gamma', width=out['width'], height=out['height'], format='rgba32Float'),
                    dict(id='post-black-linear', width=out['width'], height=out['height'], format='rgba16Float')]
        inserted += [dict(copy.deepcopy(uber), id=BLACK_PHASE, phase=BLACK_PHASE, colors=[clear('post-black-gamma')]),
                     dict(id='linearize-post-black', phase='l1', kind='linearize_post', reads=['post-black-gamma'], draws=[], front_facing='clockwise',
                          colors=[clear('post-black-linear')]),
                     dict(id='downsample-add', phase='l1', kind='downsample_add', reads=['post-linear-2x', 'post-black-linear'], draws=[], front_facing='clockwise',
                          colors=[dict(clear(additive), load='dontCare')])]
    passes[i+1:i+1] = inserted
    return targets, passes


# The frame graph's pass kinds beside render, named as PassKind names them.
PASS_KINDS = ('depth_copy', 'linearize_post', 'downsample_l1', 'downsample_add')


def pass_kind(p):
    if p['kind'] == 'render':
        return 'render' if p['draws'] or p.get('fullscreen') or p.get('geometry') else 'clear_only'
    need(p['kind'] in PASS_KINDS, 'pass %s kind %s has no product pass' % (p['id'], p['kind']))
    return p['kind']


# ---- table -------------------------------------------------------------------------------------------------------

VK_CATEGORY = E['VkCategory']
# SPIR-V vertex input type -> component type.
INPUT_TYPES = {name+n: ctype for name, ctype in (('vec', 'FLOAT'), ('uvec', 'UINT'), ('ivec', 'SINT')) for n in '234'}
INPUT_TYPES.update(float='FLOAT', uint='UINT', int='SINT')
# Unity vertex channel -> (semantic, index) of the input it feeds (TEXCOORD n is channel 4 + n).
CHANNELS = {'POSITION': 0, 'NORMAL': 1, 'TANGENT': 2, 'COLOR': 3, 'BLENDWEIGHTS': 12, 'BLENDINDICES': 13}
CHANNEL_SEMANTICS = {**{c: (name, 0) for name, c in CHANNELS.items()}, **{4+n: ('TEXCOORD', n) for n in range(8)}}



class Package:
    """`blob_name(data, file, made)` is the package entry a blob record of data names: file, when given, holds the data; made is the name
    under vulkan/ of data this module makes."""
    def __init__(self, blob_name):
        self.tables = {t: [] for t in fmt.TABLES if t != 'strings'}; self.strings = bytearray(b'\0'); self.string_index = {'': 0}
        self.blob_index = {}; self.unique = {}; self.blob_name = blob_name

    def text(self, offset):return self.strings[offset:self.strings.index(b'\0', offset)].decode()

    def string(self, s):
        if s is None:return NONE
        if s not in self.string_index:self.string_index[s] = len(self.strings); self.strings += s.encode()+b'\0'
        return self.string_index[s]

    def blob(self, data, file=None, made=None):
        name = self.blob_name(data, file, made)
        if name not in self.blob_index:
            need(fmt.blob_name_ok(name), 'blob name %s leaves the package' % name)
            self.blob_index[name] = self.add('blobs', dict(size=len(data), file=self.string(name)))
        return self.blob_index[name]

    def add(self, table, record):
        fmt.table_struct(table).pack(record)
        self.tables[table].append(record); return len(self.tables[table])-1

    def shared(self, table, record):
        key = (table, json.dumps(record, sort_keys=True, default=lambda b: b.hex()))
        if key not in self.unique:self.unique[key] = self.add(table, record)
        return self.unique[key]

    def serialize(self, header):return fmt.write_table(header, dict(self.tables, strings=self.strings))


SEMANTICS = {'_TransformVariables': 'Transform', 'ShaderVariablesGlobal': 'Global', 'UnityInstancing_SRP_UnityPerDraw': 'PerDraw',
             '_VertexSkinMatrices': 'Skin', 'ShadowVertexBuffer': 'ShadowVB', 'ShadowData': 'ShadowData', '_LightDataBuffer': 'LightData',
             '_GlobalBinningBuffer': 'Bins', 'UnityPerMaterial': 'PerMaterial', '_PerPassConstants': 'PerPass'}


def post_role(names, byte_count, phase):
    """MetalRenderer.swift:463-466."""
    if byte_count == 3328 and ({'ShaderVariablesGlobal', 'HGShaderVariablesGlobal'} & set(names) or phase in ('uber-post', 'bloom', BLACK_PHASE)):return 'cameraGlobal'
    if byte_count == 464 and phase == 'uber-post':return 'apply'
    if byte_count == 464 and phase == BLACK_PHASE:return 'apply_black'
    if byte_count == 416 and phase == 'lut':return 'grading'
    return 'none'


class VulkanBuilder:
    """Turns the rewritten graph into package tables. `spirv(stage, sha256)` returns (bytes, reflection) of a stage's
    original SPIR-V (spirv_sources); the program records carry those bytes and its <Shader>/<pass> name, the entry point, bindings
    and vertex inputs come from its reflection, the semantic of each input from the Unity channel of the source attribute at its
    location. With `meshes` (drawn_meshes), source and auxiliary draws of any other mesh are left out: weapons and effects without
    a palette, which the actor cannot skin."""

    def __init__(self, graph, manifest, spirv, read, product_vs, meshes, blob_name):
        self.graph, self.manifest, self.spirv = graph, manifest, spirv
        self.read, self.product_vs = read, product_vs
        self.meshes = meshes; self.vertex_errors = []
        self.pkg = Package(blob_name); self.targets = {}; self.textures = {}; self.texture_keys = {}; self.program_index = {}; self.addresses = {}
        frame = graph.get('frame_inputs') or {}
        self.overrides = {(o['draw_index'], rkey(o['resource'])): o['resource'] for o in frame.get('overrides', [])}
        self.state_overrides = {o['draw_index']: o['native_state'] for o in frame.get('state_overrides') or []}

    def build(self):
        for t in self.graph['targets']:
            texture, view, srv, bind, depth, stencil = target_formats(t['format'])
            self.targets[t['id']] = self.pkg.add('targets', dict(name=self.pkg.string(t['id']), width=t['width'], height=t['height'], texture_format=texture,
                                                                 view_format=view, srv_format=srv, bind_flags=bind, is_depth=int(depth), has_stencil=int(stencil)))
        need(not set(self.targets) & {t['id'] for t in self.graph['textures']}, 'graph target and texture share an id')
        for t in self.graph['textures']:self.textures[t['id']] = self.texture(t['resource'], t['id'])
        for index, p in enumerate(self.graph['passes']):self.add_pass(index, p)
        need(not self.vertex_errors, 'vertex inputs fail: %s' % self.vertex_errors)
        return self.pkg

    def texture(self, resource, name=None):
        data = self.read(resource); spec = resource.get('texture'); need(spec is not None, 'image resource without texture description: %s' % name)
        key = (resource['file'], json.dumps({k: v for k, v in spec.items() if k != 'mips'}, sort_keys=True))
        if key not in self.texture_keys:
            layout = texture_layout(spec, data); first = len(self.pkg.tables['subresources'])
            for s in layout['subresources']:self.pkg.add('subresources', s)
            self.texture_keys[key] = self.pkg.add('textures', dict(
                name=self.pkg.string(name or spec.get('name')), dimension=E['TextureDimension'][layout['dimension']], width=spec['width'], height=spec['height'],
                depth=spec.get('depth') or 1 if layout['dimension'] == '3D' else 1, mip_count=spec['mip_count'], array_size=layout['faces'],
                format=texture_format(encoding(spec)), misc_flags=MISC_TEXTURECUBE if layout['dimension'] == 'Cube' else 0, blob=self.pkg.blob(data, resource['file']),
                first_subresource=first, subresource_count=len(layout['subresources'])))
        return self.texture_keys[key]

    def program(self, stage, spirv):
        """(program index, reflection)"""
        data, reflection = self.spirv(stage, spirv); ident = (stage, spirv)
        if ident not in self.program_index:
            first = len(self.pkg.tables['program_bindings']); bindings = sorted(reflection['bindings'].values(), key=lambda b: (b['set'], b['binding']))
            for b in bindings:self.pkg.add('program_bindings', dict(b, category=VK_CATEGORY[b['category']], kind=E['BindingKind'][b['kind']]))
            self.program_index[ident] = self.pkg.add('programs', dict(stage=E['Stage'][stage], spirv_blob=self.pkg.blob(data, reflection.get('file')), first_binding=first,
                                                                      binding_count=len(bindings), name=self.pkg.string(reflection['name']),
                                                                      entry=self.pkg.string(reflection['entry'])))
        return self.program_index[ident], reflection

    def add_pass(self, index, p):
        kind = pass_kind(p); pkg = self.pkg
        first_color = len(pkg.tables['color_attachments'])
        for c in p['colors']:
            clear = list(c.get('clear') or [0, 0, 0, 0]); clear += [0]*(4-len(clear))
            pkg.add('color_attachments', dict(target=self.target(c['target']), load=E['Load'][c['load']], store=E['Store'][c['store']], clear=clear[:4]))
        depth, stencil = p.get('depth'), p.get('stencil')
        need(not (depth and stencil) or depth['target'] == stencil['target'], 'pass %s: depth and stencil on two targets' % p['id'])
        first_read = len(pkg.tables['pass_reads'])
        for r in p['reads']:
            pkg.add('pass_reads', dict(source=E['ReadSource']['target'], index=self.targets[r]) if r in self.targets else dict(source=E['ReadSource']['texture'], index=self.texture_id(r)))
        viewport = p.get('viewport')
        record = dict(name=pkg.string(p['id']), phase=pkg.string(p['phase']), kind=E['PassKind'][kind], first_color=first_color, color_count=len(p['colors']),
                      depth_target=self.target(depth['target']) if depth else NONE, depth_load=E['Load'][depth['load']] if depth else 0,
                      depth_store=E['Store'][depth['store']] if depth else 0, depth_clear=float((depth.get('clear') or [1])[0]) if depth else 0.0,
                      stencil_target=self.target(stencil['target']) if stencil else NONE, stencil_load=E['Load'][stencil['load']] if stencil else 0,
                      stencil_store=E['Store'][stencil['store']] if stencil else 0, stencil_clear=int((stencil.get('clear') or [0])[0]) if stencil else 0,
                      first_read=first_read, read_count=len(p['reads']), has_viewport=int(viewport is not None), viewport=list(viewport or [0, 0, 0, 0]),
                      first_draw=len(pkg.tables['draws']), draw_count=0)
        pass_index = pkg.add('passes', record)
        if kind in PASS_KINDS:self.product_draw(pass_index, p)
        elif kind == 'render':
            draws = self.manifest['draws']
            for d in p['draws']:
                need(0 <= d < len(draws), 'pass %s draw %d outside the source manifest' % (p['id'], d)); draw = draws[d]
                if self.skip(draw['mesh']):continue
                self.draw(pass_index, p, 'source', d, draw['stages'], [self.source_resource(r) for r in draw['resources']], draw, self.state_overrides.get(d, draw['native_state']),
                          draw.get('source_sampler_carriers') or [], draw['mesh'])
            for i, g in enumerate(p.get('geometry') or []):
                if self.skip(g['mesh']):continue
                self.draw(pass_index, p, 'auxiliary', i, g['stages'], g['resources'], g, g['native_state'], g.get('source_sampler_carriers') or [], g['mesh'])
            for i, f in enumerate(p.get('fullscreen') or []):
                self.draw(pass_index, p, 'fullscreen', i, f['stages'], f['resources'], None, f['native_state'], f.get('source_sampler_carriers') or [], None)
        record['draw_count'] = len(pkg.tables['draws'])-record['first_draw']

    def skip(self, mesh):return self.meshes is not None and mesh is not None and mesh not in self.meshes

    def target(self, name):
        need(name in self.targets, 'unknown target %s' % name); return self.targets[name]

    def texture_id(self, name):
        need(name in self.textures, 'unknown target/texture %s' % name); return self.textures[name]

    def source_resource(self, r):
        """SourceManifest.resource: cube images take the manifest's original cube."""
        cube = self.manifest.get('original_cube')
        if 'cube' in (r.get('reflected_type') or '').lower() and cube:
            return dict(r, file=cube['file'], texture=cube['texture'])
        return r

    def states(self, state, p):
        return (self.pkg.shared('blend_states', blend_desc(state, len(p['colors']))),
                self.pkg.shared('depth_stencil_states', depth_stencil_desc(state, bool(p.get('depth')), bool(p.get('stencil')))),
                self.pkg.shared('rasterizer_states', rasterizer_desc(state, p['front_facing'])))

    def product_draw(self, pass_index, p):
        """Product PS (private/renderer/windows/hlsl) over the original fullscreen VS; reads bind to t0.. in order."""
        vs, _ = self.program('vertex', self.product_vs)
        blend, depth, raster = self.states(simple_state(len(p['colors'])), p)
        first = len(self.pkg.tables['bindings'])
        for slot, r in enumerate(p['reads']):
            self.pkg.add('bindings', dict(stage=E['Stage']['pixel'], set=0, binding=slot, source=E['BindingSource']['target'], index=self.target(r)))
        self.pkg.add('draws', dict(kind=E['DrawKind']['product'], vs_program=vs, ps_program=NONE, input_layout=NONE, first_vertex_buffer=0, vertex_buffer_count=0,
                                   index_blob=NONE, index_format=0, index_count=0, vertex_count=3, blend_state=blend, depth_stencil_state=depth, rasterizer_state=raster,
                                   mesh=NONE, source_draw=-1, first_binding=first, binding_count=len(p['reads'])))

    def draw(self, pass_index, p, kind, index, stages, resources, geometry, state, carriers, mesh):
        need(len(stages) == 2 and {s['stage'] for s in stages} == {0, 1}, 'pass %s %s draw %d needs VS+PS' % (p['id'], kind, index))
        by_key = {}
        for r in resources:need(rkey(r) not in by_key, 'duplicate resource %s' % rkey(r)); by_key[rkey(r)] = r
        programs = {}; first_binding = len(self.pkg.tables['bindings'])
        for s in sorted(stages, key=lambda s: s['stage']):
            stage = 'vertex' if s['stage'] == 0 else 'pixel'
            programs[stage] = self.program(stage, s['program'])
            self.bind(pass_index, p, kind, index, s, stage, programs[stage][1], by_key, carriers, mesh)
        layout, first_vb, vb_count, index_blob, index_format, index_count, vertex_count = NONE, 0, 0, NONE, 0, 0, 3
        if geometry is not None:
            layout, first_vb, vb_count = self.vertex_input(p, kind, index, programs['vertex'], geometry)
            index_blob, index_format, index_count, vertex_count = self.indices(geometry, '%s %s %d' % (p['id'], kind, index))
        blend, depth, raster = self.states(state, p)
        self.pkg.add('draws', dict(kind=E['DrawKind'][kind], vs_program=programs['vertex'][0], ps_program=programs['pixel'][0], input_layout=layout,
                                   first_vertex_buffer=first_vb, vertex_buffer_count=vb_count, index_blob=index_blob, index_format=index_format,
                                   index_count=index_count, vertex_count=vertex_count, blend_state=blend, depth_stencil_state=depth, rasterizer_state=raster,
                                   mesh=self.pkg.string(mesh), source_draw=index if kind == 'source' else -1, first_binding=first_binding,
                                   binding_count=len(self.pkg.tables['bindings'])-first_binding))

    def bind(self, pass_index, p, kind, index, s, stage, reflection, resources, carriers, mesh):
        keys = {rkey(b): b for b in s['bindings']}
        for key, b in sorted(reflection['bindings'].items()):
            category = key.split(':')[0]
            record = dict(stage=E['Stage'][stage], set=b['set'], binding=b['binding'])
            if category == 'separate_samplers':
                spec = self.sampler(p, kind, index, s, key, keys.get(key), carriers)
                self.pkg.add('bindings', dict(record, source=E['BindingSource']['sampler'], index=self.pkg.shared('samplers', sampler_desc(spec)))); continue
            need(key in keys, 'pass %s %s %d: %s binding %s absent in the frozen source stage' % (p['id'], kind, index, stage, key))
            resource = resources.get(key)
            if category in ('ubos', 'ssbos'):
                address = self.address(pass_index, p, kind, index, key, b, resource, stage, mesh)
                self.pkg.add('bindings', dict(record, source=E['BindingSource']['dynamic'], index=address)); continue
            need(category == 'separate_images', 'unsupported resource category %s' % category)
            need(resource is not None, 'pass %s %s %d: source resource missing: %s' % (p['id'], kind, index, key))
            bindings = p.get('texture_bindings') or {}
            exact = bindings.get('draw:%d:%s' % (index, key)) if kind == 'source' else None
            exact = exact or bindings.get(key)
            ids = {exact} if exact else {self.graph['semantic_textures'][n] for n in resource.get('names') or [] if n in self.graph['semantic_textures']}
            need(len(ids) <= 1, 'ambiguous semantic texture binding %s' % key)
            if ids:
                name = ids.pop(); need(name in p['reads'], 'pass %s samples %s without reading it' % (p['id'], name))
                if name in self.targets:
                    need(b['kind'] == 'tex2d', 'pass %s %s: target %s bound to a %s slot' % (p['id'], key, name, b['kind']))
                    self.pkg.add('bindings', dict(record, source=E['BindingSource']['target'], index=self.targets[name])); continue
                texture = self.texture_id(name)
            else:texture = self.texture(resource)
            have = [k for k, v in E['TextureDimension'].items() if v == self.pkg.tables['textures'][texture]['dimension']][0]
            need({'2D': 'tex2d', '3D': 'tex3d', 'Cube': 'cube', '2DArray': 'tex2darray'}[have] == b['kind'], 'pass %s %s: %s texture bound to a %s slot' % (p['id'], key, have, b['kind']))
            self.pkg.add('bindings', dict(record, source=E['BindingSource']['texture'], index=texture))

    def sampler(self, p, kind, index, s, key, binding, carriers):
        """MetalRenderer.swift:577-587: draw override, pass override, graph override, then the source carrier."""
        _, set_index, number = key.split(':'); program_key = '%d:%s:%s:%s' % (s['stage'], s['program'], set_index, number)
        overrides = p.get('sampler_overrides') or {}
        spec = (overrides.get('draw:%d:%s' % (index, program_key)) if kind == 'source' else None) or overrides.get(program_key) or self.graph['sampler_overrides'].get(program_key)
        if spec is None:
            name = (binding or {}).get('name')
            carrier = next((c for c in carriers if c['stage'] == s['stage'] and c.get('sampler_name') == name), None) if name else None
            need(carrier is not None, 'unresolved sampler state; explicit graph override required: %s' % program_key)
            spec = carrier_sampler(carrier)
        return spec

    def address(self, pass_index, p, kind, index, key, b, resource, stage, mesh):
        if resource is None:
            need(b['category'] == 'ubos' and stage == 'vertex' and p['phase'] in ('uber-post', BLACK_PHASE), 'pass %s %s %d: source resource missing: %s' % (p['id'], kind, index, key))
            data = bytes(b['block_bytes']); names = ['_PerPassConstants']; file = None
        else:
            resource = kind == 'source' and self.overrides.get((index, key)) or resource
            data = self.read(resource); names = resource.get('names') or []; file = resource['file']
        if b['category'] == 'ubos':
            need(b['block_bytes'] <= len(data) and b['block_bytes'] <= 65536, '%s: %d bytes for a %d-byte uniform block' % (key, len(data), b['block_bytes']))
            if len(data) > b['block_bytes']:data = data[:b['block_bytes']]; file = None
            width = (len(data)+15) & ~15
        else:need(data and len(data) % b['stride'] == 0, '%s: %d bytes are not whole %d-byte elements' % (key, len(data), b['stride'])); width = len(data)
        blob = self.pkg.blob(data, file, 'meshes/%s/%s.bin' % (mesh or p['id'], names[0] if names else key.replace(':', '-')))
        return self.add_address(pass_index, p, kind, index, b, names, mesh, byte_count=len(data), default_blob=blob, byte_width=width)

    def add_address(self, pass_index, p, kind, index, b, names, mesh, **fields):
        """The address of a draw's buffer; both stages of a draw binding one set and binding share it."""
        ident = (pass_index, kind, index, b['category'], b['set'], b['binding']); semantics = 0
        for n in names:semantics |= E['Semantic'].get(SEMANTICS.get(n), 0)
        record = dict(draw_kind=E['DrawKind'][kind], draw_index=index, category=E['Category'][b['category']], set=b['set'], binding=b['binding'],
                      semantics=semantics, mesh=self.pkg.string(mesh), post_role=E['PostRole'][post_role(names, fields['byte_count'], p['phase'])],
                      name=self.pkg.string(','.join(names)), bind_flags=0, misc_flags=0, structure_byte_stride=0, srv_format=0, srv_num_elements=0, srv_flags=0,
                      **{'pass': pass_index}, **fields)
        if ident in self.addresses:
            need(self.pkg.tables['dynamic_addresses'][self.addresses[ident]] == record, 'address %s bound with two views' % (ident,)); return self.addresses[ident]
        self.addresses[ident] = self.pkg.add('dynamic_addresses', record); return self.addresses[ident]

    def vertex_input(self, p, kind, index, vs, geometry):
        """Input layout by SPIR-V Location, one slot per input in location order; DXGI formats and semantics from the source buffers.
        A narrower buffer takes the input defaults."""
        program, reflection = vs; label = '%s %s %d' % (p['id'], kind, index)
        attributes = {}
        for a in geometry['attributes']:need(a['location'] not in attributes, 'duplicate attribute location at %s' % label); attributes[a['location']] = a
        first_element = len(self.pkg.tables['input_elements']); first_vb = len(self.pkg.tables['vertex_buffers']); elements = []
        for slot, location in enumerate(sorted(reflection['inputs'])):
            a = attributes.get(location); shader_type = INPUT_TYPES[reflection['inputs'][location]]
            if a is None:self.vertex_errors.append((label, location, 'no source buffer at this location')); continue
            need(a['format'] in VERTEX, 'unsupported vertex format %s at %s' % (a['format'], label))
            dxgi, components, ctype = VERTEX[a['format']]
            if ctype != shader_type:self.vertex_errors.append((label, location, 'component type %s feeds %s' % (ctype, shader_type)))
            data = self.read(a)
            need(a['stride'] == 4*components and len(data) == a['stride']*geometry['vertex_count'], 'invalid vertex layout at %s location %d' % (label, a['location']))
            need(a.get('source_channel') in CHANNEL_SEMANTICS, 'source attribute at %s location %d has Unity channel %s' % (label, location, a.get('source_channel')))
            semantic, semantic_index = CHANNEL_SEMANTICS[a['source_channel']]
            elements.append(dict(location=location, semantic_name=self.pkg.string(semantic), semantic_index=semantic_index, format=DXGI[dxgi], input_slot=slot, aligned_byte_offset=0))
            self.pkg.add('vertex_buffers', dict(blob=self.pkg.blob(data, a['file']), stride=a['stride'], byte_count=len(data)))
        for el in elements:self.pkg.add('input_elements', el)
        layout = self.pkg.shared('input_layouts', dict(program=program, first_element=first_element, element_count=len(elements)))
        return layout, first_vb, len(elements)

    def indices(self, geometry, label):
        n, width, vertices = geometry['index_count'], geometry['index_component_bytes'], geometry['vertex_count']
        need(vertices > 0 and n > 0 and n % 3 == 0 and width in INDEX_FORMAT, 'invalid index stream at %s' % label)
        data = self.read(geometry['indices']); need(len(data) == n*width, 'index buffer length differs from index count at %s' % label)
        need(isinstance(data, range) or max(struct.unpack('<%d%s' % (n, 'H' if width == 2 else 'I'), data)) < vertices, 'index outside vertex stream at %s' % label)
        return self.pkg.blob(data, geometry['indices']['file']), INDEX_FORMAT[width], n, vertices


def drawn_meshes(character):
    """The meshes whose draws the package keeps: the actor's palette meshes, its weather particle meshes and its independent entities'
    palette meshes (producers.entity_meshes)."""
    return {m['mesh'] for m in character.meshes} | character.weather_meshes | producers.entity_meshes(character)


def instance_records(pkg):
    """Mesh -> the blob of its instance record; main and atlas addresses of a mesh must hold the same bytes."""
    out = {}
    for a in pkg.tables['dynamic_addresses']:
        if a['semantics'] & E['Semantic']['PerDraw']:
            mesh, blob = pkg.text(a['mesh']), a['default_blob']
            need(out.setdefault(mesh, blob) == blob, 'main/atlas instance records disagree for %s' % mesh)
    return out


def table(root, record, version, clips, spirv, read, blob_name):
    """The vulkan/frame.bin of the character of the package at root's native bundle record, its clip records in the order of `clips`. spirv:
    VulkanBuilder's; read(ref): the bytes of the entry a reference {file} names; blob_name: Package's."""
    character = Character(root, record); scene, product = neutral_package.split(json.loads(read(record['graph'])))
    targets, passes = package_passes(scene, product); graph = dict(scene, output=product['output'], targets=targets, passes=passes)
    # Product passes reuse the original LUT fullscreen VS.
    [lut] = [f for p in passes if p['phase'] == 'lut' for f in p.get('fullscreen') or []]
    product_vs = next(s['program'] for s in lut['stages'] if s['stage'] == 0); _, reflection = spirv('vertex', product_vs)
    need(not reflection['bindings'] and not reflection['inputs'], 'product VS must bind nothing')
    builder = VulkanBuilder(graph, character.manifest, spirv, read, product_vs, drawn_meshes(character), blob_name); pkg = builder.build()
    # Rows no draw binds: the renderer binds a mod's textures in place of a draw's own.
    for r in [*(character.manifest.get('texture_variants') or []), *(d['cutout'] for d in character.manifest['draws'] if 'cutout' in d)]:builder.texture(r)
    for r in actor_records(pkg, character, clips, instance_records(pkg))+sole_records(pkg, character):pkg.add('actors', r)
    bins = {a['byte_count'] for a in pkg.tables['dynamic_addresses'] if '_GlobalBinningBuffer' in pkg.text(a['name']).split(',')}
    need(len(bins) == 1, '_GlobalBinningBuffer needs one buffer size, has %s' % sorted(bins))
    for r in producers.producer_records(pkg, producers.load_config(character, graph, bins.pop())):pkg.add('producers', r)
    return pkg.serialize(dict(width=graph['width'], height=graph['height'], output_target=builder.target(graph['output']),
                              character=pkg.string(record['id']), package_version=pkg.string(version)))


def shipped_programs(t, names):
    """VulkanBuilder's `spirv` of the programs of a frame table's rows t, whose blob records name `names`: their bytes stand as a range of
    their size."""
    category, kind = ({v: k for k, v in E[e].items()} for e in ('VkCategory', 'BindingKind')); layouts = {x['program']: x for x in t['input_layouts']}
    component = {DXGI[d]: next(k for k, v in INPUT_TYPES.items() if v == c) for d, _, c in VERTEX.values()}; out = {}
    for i, p in enumerate(t['programs']):
        rows = [dict(b, category=category[b['category']], kind=kind[b['kind']]) for b in t['program_bindings'][p['first_binding']:p['first_binding']+p['binding_count']]]
        layout = layouts.get(i, dict(first_element=0, element_count=0)); elements = t['input_elements'][layout['first_element']:layout['first_element']+layout['element_count']]
        blob = names[p['spirv_blob']]
        out[blob.rsplit('/', 1)[1].removesuffix('.spv')] = range(t['blobs'][p['spirv_blob']]['size']), dict(
            file=blob, name=fmt.text(t['strings'], p['name']), entry=fmt.text(t['strings'], p['entry']), inputs={e['location']: component[e['format']] for e in elements},
            bindings={'%s:%d:%d' % (b['category'], b['set'], b['binding']): b for b in rows})
    return lambda stage, program: out[program]


def rebuild(root, record, put, version=None):
    """`table` of the package at root with the programs, the clips and, for version None, the package version of the table it ships. put(raw, name) stores bytes no entry holds as the
    entry `name` or a name like it and returns their reference {file}. The stage's files are not in the package: their size is all the
    table takes."""
    header, t = fmt.read_table((root/record[fmt.VULKAN[0]]['file']).read_bytes()); K = E['ActorKind']; names = [fmt.text(t['strings'], b['file']) for b in t['blobs']]
    stage = {n: range(b['size']) for n, b in zip(names, t['blobs']) if n.startswith(fmt.STAGE)}
    read = lambda ref: stage.get(ref['file']) or (root/ref['file']).read_bytes()
    sized, made = {}, {}
    for n, b in zip(names, t['blobs']):
        if n not in stage:sized.setdefault(b['size'], []).append(n)

    def blob_name(data, file, name):
        if file is not None:return file
        if data not in made:
            held = next((n for n in sized.get(len(data), ()) if (root/n).is_file() and (root/n).read_bytes() == data), None)
            made[data] = held or put(data, 'vulkan/'+name)['file']
        return made[data]
    clips = [fmt.text(t['strings'], r['name']) for r in t['actors'] if r['kind'] == K['clip']]
    return table(root, record, version or fmt.text(t['strings'], header['package_version']), clips, shipped_programs(t, names), read, blob_name)
