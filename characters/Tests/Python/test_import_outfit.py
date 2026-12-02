"""Synthetic fixtures only: no byte of a user mod or of game data."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zlib

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(CHARACTERS.parent/'agent/agentd/tests'), str(Path(__file__).resolve().parent)]
from agentic_complex_build import eff_mod, efmi_geometry, efmi_mod, import_outfit, mesh_codec, outfit_compose, texture_dhash, texture_mips
from character_library import Package, check_mod_settings, read_json
import native_bundle
import neutral_package
import package_format
import vulkan_outfit
from test_character_library import fixture
import test_eff_mod

CLOTH = 'S_actor_test_cloth_01_lod0'
BODY = 'S_actor_test_body_01_lod0'
TWIN = 'S_actor_test_vfxpart_01_lod0'
VEIL = 'S_actor_test_cloth_03_lod0'
VEIL_INDICES = [0, 2, 1, 1, 2, 3]
O1_POSITIONS = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (1, 1, 0)]
BONES = [dict(path=p) for p in ('Root/a', 'Root/a/b', 'Root/c')]
# CRC-32C of the u16 index bytes: O1 [0,1,2,2,1,3], O2 submesh 0 [0,1,2], O2 submesh 1 [2,1,3].
O1_HASH, O2_SUB0, O2_SUB1 = '40609654', 'ad2ae6dc', '6504de68'


def dds(width, height, dxgi=None, fourcc=b'DX10', fill=None):
    """One-mip DDS with fake block data: magic, 124-byte header, a DX10 header when `fourcc` is DX10.

    `fill` is the byte of every block; a template texture of `package_fixture` is filled with its binding."""
    header = bytearray(124)
    struct.pack_into('<7I', header, 0, 124, 0x2100F, height, width, 0, 0, 1)
    struct.pack_into('<2I4s', header, 72, 32, 0x4, fourcc)
    dx10 = struct.pack('<5I', dxgi, 3, 0, 1, 0) if fourcc == b'DX10' else b''
    return b'DDS '+bytes(header)+dx10+bytes([fill if fill is not None else dxgi or 7])*16*((width+3)//4)*((height+3)//4)


def placed(raw, fmt, levels=2):
    """The sha256 of the blocks of DX10 DDS `raw` read as `fmt` in a template slot of `levels` levels, which the import fills in."""
    height, width = struct.unpack_from('<2I', raw, 12)
    blob = outfit_compose.TextureBlob(raw[148:], width, height, fmt, texture_mips.chain(fmt, width, height, 1))
    return hashlib.sha256(texture_mips.fill_all([(blob, levels)])[0].data).hexdigest()


def package_fixture(root, cloth_extra=(), atlas=False, second_material=False, skinned=False, tables={}, receipts=False, vulkan=False, texcoord5=False, outline=False, queues=None,
                    programs={}, transparent=False):
    """test_character_library's package with a runtime of three meshes: O1, its same-IB vfxpart twin O3, and two-submesh O2.

    `cloth_extra` adds (name, format, srgb, binding, size) textures to O1; `second_material` a draw of O1's submesh in material
    M_cloth_b, whose _BaseMap is 8x8; `atlas` a self-shadow atlas pass casting O1, its blobs beside the frame graph; `skinned`
    rig ids 11-13 for the three bones and O1's and VEIL's weights and bone indices (channels 12 and 13); `tables` ({file: document}) files
    of interaction/ that the pack lists; `receipts` a coverage receipt and the neutral package beside the graph, as older builds wrote; `vulkan` a
    Windows frame table (vulkan_frame_fixture); `texcoord5` O1's channel 9 holding its positions, as the weather step writes it; `outline` an outline pass of O1
    that samples _BaseMap and an _OutlineMask; `queues` each draw's queue, the pre-gbuffer pass then in (queue, index) order as the
    character build schedules it; `programs` ({pass name: entry}) stages of O1's draws of each pass naming program CharacterNPR/e<entry>;
    `transparent` a ForwardLit draw of O1 and one of VEIL that blends, both in a pass `forward` with skin and instance buffers of their
    own, and a transparent-queue PreGBuffer draw of VEIL that no pass draws."""
    doc = fixture(root, 'fixture')
    runtime = root/'runtime'
    for p in sorted(runtime.rglob('*'), reverse=True):p.unlink() if p.is_file() else p.rmdir()
    def put(path, value, base=''):
        data = value if isinstance(value, bytes) else (json.dumps(value, ensure_ascii=False)+'\n').encode()
        target = runtime/path; target.parent.mkdir(parents=True, exist_ok=True); target.write_bytes(data)
        return dict(file=path[len(base):], sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data))
    stored = {}
    def blob(raw, base='source/'):
        stored[hashlib.sha256(raw).hexdigest()] = raw
        return put(base+'Files/'+hashlib.sha256(raw).hexdigest()+'.bytes', raw, base)
    def texture(name, fmt, srgb, binding, size=4):
        raw = bytes([binding])*16
        tex = dict(name='T_'+name, width=size, height=size, mip_count=2, storage_color_space_raw=int(srgb), rd_format_name=fmt, size=32,
                   mips=[dict(level=0, width=size, height=size, offset=0, size=16), dict(level=1, width=size//2, height=size//2, offset=16, size=16)])
        return dict(set=1, binding=binding, category='separate_images', names=[name], reflected_type='texture2D', texture=tex, **blob(raw+raw))
    def draw(mesh, material, indices, positions):
        resources = [texture('_BaseMap', 'BC7_SRGB_BLOCK', True, 7), texture('_BumpMap', 'BC5_UNORM_BLOCK', False, 6)]
        if mesh == CLOTH:resources += [texture('_MetallicGlossMap', 'BC7_UNORM_BLOCK', False, 2), texture('_ClearCoatMask', 'BC7_UNORM_BLOCK', False, 5),
                                       *(texture(*extra) for extra in cloth_extra)]
        attributes = [dict(location=0, source_channel=0, format='R32G32B32_SFLOAT', stride=12, **blob(b''.join(struct.pack('<3f', *p) for p in positions))),
                      dict(location=1, source_channel=4, format='R32G32_SFLOAT', stride=8, **blob(bytes(8*len(positions))))]
        if skinned and mesh in (CLOTH, VEIL):
            attributes += [dict(location=2, source_channel=12, format='R32G32B32A32_SFLOAT', stride=16, **blob(struct.pack('<4f', 1, 0, 0, 0)*len(positions))),
                           dict(location=3, source_channel=13, format='R32G32B32A32_UINT', stride=16, **blob(bytes(16*len(positions))))]
        if texcoord5 and mesh == CLOTH:attributes.append(dict(attributes[0], location=4, source_channel=9))
        return dict(mesh=mesh, material=material, pass_name='PreGBuffer', queue=2000, vertex_count=len(positions), index_count=len(indices),
                    index_component_bytes=2, indices=blob(struct.pack(f'<{len(indices)}H', *indices)), attributes=attributes, resources=resources)
    twin_positions = O1_POSITIONS[:3]+[(5, 5, 5)]
    draws = [draw(CLOTH, 'M_cloth', [0, 1, 2, 2, 1, 3], O1_POSITIONS), draw(BODY, 'M_body', [0, 1, 2], O1_POSITIONS),
             draw(BODY, 'M_face', [2, 1, 3], O1_POSITIONS), draw(TWIN, 'M_fx', [0, 1, 2, 2, 1, 3], twin_positions)]
    if outline:
        draws.append(dict(draw(CLOTH, 'M_cloth', [0, 1, 2, 2, 1, 3], O1_POSITIONS), pass_name='CharacterOutline'))
        draws[-1]['resources'] = [draws[-1]['resources'][0], texture('_OutlineMask', 'BC7_UNORM_BLOCK', False, 4)]
    if second_material:
        draws.append(draw(CLOTH, 'M_cloth_b', [0, 1, 2, 2, 1, 3], O1_POSITIONS))
        draws[-1]['resources'][0] = texture('_BaseMap', 'BC7_SRGB_BLOCK', True, 7, 8)
    overrides = []
    if transparent:
        for k, (mesh, material, blend) in enumerate(((CLOTH, 'M_cloth', 0), (VEIL, 'M_veil', 10))):
            forward = dict(draw(mesh, material, VEIL_INDICES if blend else [0, 1, 2, 2, 1, 3], O1_POSITIONS), pass_name='ForwardLit', queue=2000+1000*k,
                           native_state=dict(blend=dict(rtBlend0=dict(srcBlend=1, destBlend=blend))))
            forward['resources'] += [dict(set=0, binding=17, category='ssbos', names=['_VertexSkinMatrices'], **blob(bytes([k+1])*48*4)),
                                     dict(set=2, binding=0, category='ubos', names=['UnityInstancing_SRP_UnityPerDraw'], **blob(bytes([k+3])*64))]
            overrides.append(dict(draw_index=len(draws), resource=dict(forward['resources'][-1], **blob(bytes([k+5])*64, ''))))
            draws.append(forward)
        draws.append(dict(draw(VEIL, 'M_veil', VEIL_INDICES, O1_POSITIONS), queue=3000))
    for d, queue in zip(draws, queues or ()):d['queue'] = queue
    for d in draws:
        if d['mesh'] == CLOTH and d['pass_name'] in programs:
            d['stages'] = [dict(stage=k, source_spirv=f'programs/CharacterNPR/lod0-p18-e{programs[d["pass_name"]]}-slot{k}.spv') for k in (0, 1)]
    source = put('source/source.json',{'schema': 'endfield-native-character-manifest-v1', 'draws': draws})
    clip = put('clips/idle.json', {'schema': 'metal-actor-clip-v1', 'name': 'idle',
        'keys': put('clips/idle.keys', b'EFKEY001'), 'oracle': put('clips/idle.oracle', b'EFPOSE01')})
    archive = put('actor.json', {'schema': 'metal-actor-source-export-v1', 'source_bundle_sha256': '0'*64,
        'rig': put('rig.json', {'schema': 'metal-actor-rig-v1', 'nodes': [dict(index=i, parent=-1, path=b['path'], source_id=str(11+i)) for i, b in enumerate(BONES)] if skinned else []}), 'clips': [dict(clip, name='idle', length=1.0, loop=True)]})
    bones = [dict(b, source_transform_id=str(11+i), bindpose_row_major=[float(k % 5 == 0) for k in range(16)]) if skinned else b for i, b in enumerate(BONES)]
    palette = {'clips': [{'name': 'idle', 'loop': True, 'length': 1.0}],
               'meshes': [dict(mesh=CLOTH, bones=bones), dict(mesh=BODY, bones=bones), dict(mesh=TWIN, bones=bones, appearances=['top'])]+
                         ([dict(mesh=VEIL, bones=bones)] if transparent else [])}
    pack = put('pack.json', {'schema': 'endfield-character-pack/v1', 'id': 'fixture', 'render': {'manifest': dict(source, file='source.json')},
        'appearances': [{'id': 'default', 'name': '默认'}, {'id': 'top', 'name': '满潜'}],
        'animation': {'palette_contract': put('animation/palette.json', palette, 'animation/'), 'data': []},
        'interaction': {'data': [put('interaction/'+name, document, 'interaction/') for name, document in tables.items()]}})
    graph = {'schema': 'metal-frame-graph-v1', 'manifest_sha256': source['sha256'], 'sampler_overrides': {}, 'targets': [], 'textures': [],
             'passes': [dict(id='pre-gbuffer', phase='pre-gbuffer', kind='render', colors=[], reads=[], texture_bindings={},
                             draws=sorted((i for i, d in enumerate(draws) if d['pass_name'] != 'ForwardLit' and d['mesh'] != VEIL), key=lambda i: (draws[i]['queue'], i)))],
             'frame_inputs': dict(visible_draws=list(range(len(draws))), state_overrides=[], overrides=overrides),
             'output': 'l1', 'source_coordinate_policy': 'unity-reversed-z-msl-boundary'}
    if transparent:
        graph['passes'].append(dict(id='forward', phase='forward', kind='render', colors=[], reads=[], texture_bindings={},
                                    draws=sorted((i for i, d in enumerate(draws) if d['pass_name'] == 'ForwardLit'), key=lambda i: (draws[i]['queue'], i))))
    if atlas:
        def moved(ref):return dict(ref, **blob(stored[ref['sha256']], ''))
        cloth = draws[0]
        caster = dict(mesh=CLOTH, material=cloth['material'], pass_name='ShadowCaster', queue=2000, vertex_count=cloth['vertex_count'],
                      index_count=cloth['index_count'], index_component_bytes=2, indices=moved(cloth['indices']),
                      attributes=[moved(a) for a in cloth['attributes']], resources=[moved(r) for r in cloth['resources'][:1]])
        graph['passes'].append(dict(id='character-atlas', phase='character-atlas', kind='render', colors=[], reads=[], draws=[], geometry=[caster]))
    entry = dict(id='fixture', default_clip='idle', default_appearance='default', presentation=pack, actor_archive=archive, source=source,
        library=put('programs.json', {'schema': 'metal-program-library-v1', 'programs': []}), graph=put('graph.json', graph),
        lighting=put('lighting.json', {'schema': 'metal-product-lighting/v1', 'sphere_source': put('sphere.json', {})}))
    native_bundle.write_neutral(runtime, entry, graph); entry['graph'] = put('graph.json', (runtime/'graph.json').read_bytes())
    if vulkan:entry['vulkan_frame'] = put('vulkan/frame.bin', vulkan_frame_fixture(runtime, draws, palette, read_json(runtime/'pack.json'), entry, graph['passes']))
    if receipts:
        scene, metal, record = neutral_package.split(read_json(runtime/'graph.json'))
        entry.update(neutral_scene=put('neutral/scene.json', scene), neutral_build_record=put('neutral/build-record.json', record),
                     metal_product=put('metal/product.json', metal), coverage=put('coverage.json', native_bundle.character_coverage(runtime, entry)))
    files = [put(p.relative_to(runtime).as_posix(), p.read_bytes()) for p in sorted(runtime.rglob('*')) if p.is_file()]
    native = put('bundle.json', {'schema': 'metal-native-character-bundle/v1', 'characters': [entry], 'files': files})
    doc['components']['render']['native_bundle'] = dict(native, file='runtime/bundle.json')
    doc['inventory'] = [x for x in doc['inventory'] if not x['file'].startswith('runtime/')]+[dict(x, file='runtime/'+x['file']) for x in files+[native]]
    (root/'character.json').write_text(json.dumps(doc, ensure_ascii=False))
    return Package(root)


def vulkan_frame_fixture(runtime, draws, palette, pack, entry, passes):
    """A frame table of a render pass per frame graph pass of `passes` drawing source draws, each of them: vertex buffers by
    attribute location, its indices, a texture binding per image resource; the appearance records and a mesh record per palette
    mesh with its bones."""
    E, NONE = package_format.ENUMS, package_format.NONE
    tables = {t: [] for t in package_format.TABLES}; tables['strings'] = bytearray(b'\0')
    pkg = vulkan_outfit.Table.__new__(vulkan_outfit.Table)
    pkg.header, pkg.t, pkg.dir, pkg.written, pkg.blob_index, pkg.string_index = {}, tables, runtime, {}, {}, {'': 0}
    pkg.read = lambda r, where: (runtime/'source'/r['file']).read_bytes()
    for p in (p for p in passes if p.get('draws')):
        first_draw = len(tables['draws'])
        for i in p['draws']:
            d = draws[i]
            first_element, first_vb = len(tables['input_elements']), len(tables['vertex_buffers'])
            for slot, a in enumerate(sorted(d['attributes'], key=lambda a: a['location'])):
                pkg.add('input_elements', dict(location=a['location'], input_slot=slot))
                pkg.add('vertex_buffers', dict(blob=pkg.blob(pkg.read(a, 'source')), stride=a['stride'], byte_count=a['byte_count']))
            layout = pkg.add('input_layouts', dict(first_element=first_element, element_count=len(d['attributes'])))
            first_binding = len(tables['bindings'])
            for r in (r for r in d['resources'] if 'texture' in r):
                pkg.add('bindings', dict(stage=1, set=r['set'], binding=r['binding'], source=E['BindingSource']['texture'], index=pkg.texture(r, 'source')))
            pkg.add('draws', dict(kind=E['DrawKind']['source'], input_layout=layout, first_vertex_buffer=first_vb, vertex_buffer_count=len(d['attributes']),
                                  index_blob=pkg.blob(pkg.read(d['indices'], 'source')), index_format=57, index_count=d['index_count'], vertex_count=d['vertex_count'],
                                  mesh=pkg.string(d['mesh']), source_draw=i, first_binding=first_binding, binding_count=len(tables['bindings'])-first_binding))
        pkg.add('passes', dict(name=pkg.string(p['id']), first_draw=first_draw, draw_count=len(tables['draws'])-first_draw))
    for ai, a in enumerate(pack['appearances']):
        pkg.add('actors', dict(kind=E['ActorKind']['appearance'], name=pkg.string(a['id']), index=ai, first=pkg.string(a['name']), parent=NONE, node=NONE))
    looks = [a['id'] for a in pack['appearances']]
    for mi, m in enumerate(palette['meshes']):
        worn = m.get('appearances')
        gate = NONE if worn is None else pkg.blob(b''.join(struct.pack('<I', looks.index(a)) for a in worn))
        pkg.add('actors', dict(kind=E['ActorKind']['mesh'], name=pkg.string(m['mesh']), index=mi, first=len(tables['actors'])+1, count=len(m['bones']),
                               blob=NONE, aux_blob=NONE, oracle_blob=gate, flags=0 if worn is None else E['ActorFlag']['appearance_gate']))
        for bi, _ in enumerate(m['bones']):pkg.add('actors', dict(kind=E['ActorKind']['bone'], index=bi, parent=mi, node=bi))
    (runtime/vulkan_outfit.OWN).mkdir(parents=True, exist_ok=True)
    for digest, raw in pkg.written.items():(runtime/vulkan_outfit.OWN/digest).write_bytes(raw)
    header = dict(width=4, height=4, output_target=NONE, character=pkg.string('fixture'))
    return vulkan_outfit.write_table(header, tables)


# The SI free-migration shape: non-ASCII ini name, LF, mixed separators, merged-skeleton pools, slot textures,
# a Hide section for O2 submesh 1, a PlayablePosition-like section, and a LOD1 entry the template has no mesh for.
SI_INI = '''[Constants]
global $component_count = 2
global $bones_count = 6

[Pool_MergedSkeleton_Component_VertexGroupOffsets]
pool_size = $component_count

[CommandListInitializeMergedSkeleton]
$component_id = 0
$Pool_MergedSkeleton_Component_VertexGroupOffsets[$component_id] = 0
$Pool_MergedSkeleton_Component_VertexGroupCounts[$component_id] = 3

[TextureOverride_EntryPoint_LOD0.40609654_6_0]
hash = 40609654
match_first_index = 0
match_index_count = 6
if vb0 == 7181007
    handling = skip
    $\\EFMIv1\\component_id = 0
    CommandList\\EFMIv1\\Callback_Component_DrawCustom = ref CommandList_Draw_LOD0.40609654_6_0
    run = CommandList\\EFMIv1\\Component_DrawInstances
endif

[CommandList_Draw_LOD0.40609654_6_0]
ib = Resource_LOD0.40609654_6_0_Index
vb0 = Resource_LOD0.40609654_6_0_Position
ps-t17 = ResourceTexture_Diffuse
ps-t18 = ResourceTexture_Light
; [mesh:LOD0.40609654-6-0.cloth] [vertex_count:4]
  drawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE

[TextureOverride_EntryPoint_LOD1.0badc0de_9_0]
hash = 0badc0de
match_first_index = 0
match_index_count = 9
$\\EFMIv1\\component_id = 1
run = CommandList_Draw_LOD1

[CommandList_Draw_LOD1]
drawindexedinstanced = 9,INSTANCE_COUNT,0,0,FIRST_INSTANCE

[Resource_LOD0.40609654_6_0_Index]
type = Buffer
format = DXGI_FORMAT_R32_UINT
stride = 4
filename = Meshes\\LOD0.40609654-6-0-Index.buf

[Resource_LOD0.40609654_6_0_Position]
type = Buffer
stride = 16
filename = Meshes/LOD0.40609654-6-0-Position.buf

[ResourceTexture_Diffuse]
filename = Textures\\D.dds

[ResourceTexture_Light]
filename = Textures/L.Dds

[TextureOverrideHideFaceLOD0]
hash = 6504de68
match_first_index = 0
match_index_count = 3
if vb0 == 7181016
    handling = skip
endif

[TextureOverridePlayablePosition_40609654]
hash = 00c0ffee
match_first_index = 0
match_index_count = 6
filter_index = 7181003
'''


def si_mod(root, ini=SI_INI, positions=O1_POSITIONS):
    (root/'Meshes').mkdir(parents=True); (root/'Textures').mkdir()
    (root/'示例乙.ini').write_text(ini)
    (root/'Meshes/LOD0.40609654-6-0-Index.buf').write_bytes(struct.pack('<6I', 0, 1, 2, 2, 1, 3))
    (root/'Meshes/LOD0.40609654-6-0-Position.buf').write_bytes(b''.join(struct.pack('<3fI', *p, 0) for p in positions))
    (root/'Textures/D.dds').write_bytes(dds(8, 8, 99))
    (root/'Textures/l.dds').write_bytes(dds(8, 8, 98))
    (root/'Textures/unused.dds').write_bytes(dds(4, 4, 98))
    return root


# The EFMI-Tools template shape: CRLF, an entry for O2 submesh 0, an empty draw list that hides O1, `this` textures named
# after their components, one of them a BC5 without a DX10 header and one whose file name claims another format than its header.
TOOLS_INI = '''[ResourceModName]
type = Buffer
data = "Tools Mod"

[TextureOverride_EntryPoint_Component0]
hash = ad2ae6dc
match_index_count = 3
if $mod_enabled && DRAW_TYPE == 4
    $\\EFMIv1\\component_id = 0
    CommandList\\EFMIv1\\Callback_Component_DrawCustom = ref CommandList_Draw_Component0
    run = CommandList\\EFMIv1\\Component_DrawInstances
endif

[TextureOverride_EntryPoint_Component1]
hash = 40609654
match_index_count = 6
CommandList\\EFMIv1\\Callback_Component_DrawCustom = ref CommandList_Draw_Component1
run = CommandList\\EFMIv1\\Component_DrawInstances

[CommandList_Draw_Component0]
ib = ref Resource_Component0_IB
run = CommandList\\EFMIv1\\OverrideTextures
drawindexed = 3, 0, 0

[CommandList_Draw_Component1]

[Resource_Component0_IB]
type = Buffer
format = DXGI_FORMAT_R16_UINT
stride = 2
filename = Meshes/Component0_IB.buf

[Resource_Texture_1234abcd]
filename = Textures/Components-0 t=1234abcd BC7-Linear.dds

[TextureOverride_Texture0]
hash = 1234abcd
if $object_detected
    this = Resource_Texture_1234abcd
endif

[Resource_Texture_5678ef01]
filename = Textures/Components-0-1 t=5678ef01 BC5-Linear.dds

[TextureOverride_Texture1]
hash = 5678ef01
this = Resource_Texture_5678ef01
'''


def tools_mod(root):
    (root/'Meshes').mkdir(parents=True); (root/'Textures').mkdir()
    (root/'mod.ini').write_bytes(TOOLS_INI.replace('\n', '\r\n').encode())
    (root/'Meshes/Component0_IB.buf').write_bytes(struct.pack('<3H', 0, 1, 2))
    (root/'Textures/Components-0 t=1234abcd BC7-Linear.dds').write_bytes(dds(4, 4, 99))
    (root/'Textures/Components-0-1 t=5678ef01 BC5-Linear.dds').write_bytes(dds(4, 4, fourcc=b'ATI2'))
    return root


def write_map(path, **fields):
    path.write_text(json.dumps(dict(schema='endfield-outfit-map/v1', **fields)))
    return path


# One component drawn on O1 (CLOTH) with its original positions; {draw} is the body of its draw command list.
CLOTH_INI = '''[TextureOverride_EntryPoint_LOD0.40609654_6_0]
hash = 40609654
match_first_index = 0
match_index_count = 6
$\\EFMIv1\\component_id = 0
run = CommandList_Draw

[CommandList_Draw]
vb0 = Resource_Position
{draw}

[Resource_Position]
type = Buffer
stride = 16
filename = Meshes/Position.buf
'''


def cloth_mod(root, draw, textures, sections=''):
    """A mod of CLOTH_INI with the draw list `draw`, the ini `sections` after it, and `textures` (path -> DDS bytes)."""
    (root/'Meshes').mkdir(parents=True); (root/'Textures').mkdir()
    (root/'mod.ini').write_text(CLOTH_INI.format(draw=draw)+sections)
    (root/'Meshes/Position.buf').write_bytes(b''.join(struct.pack('<3fI', *p, 0) for p in O1_POSITIONS))
    for name, raw in textures.items():(root/name).write_bytes(raw)
    return root


MOVED_POSITIONS = O1_POSITIONS[:3]+[(1, 1, 0.5)]


def geometry_mod(root):
    """CLOTH_INI drawn from the component's own index buffer with O1's fourth vertex moved, and a new _BaseMap: mod geometry."""
    sections = '\n[Resource_IB]\ntype = Buffer\nformat = DXGI_FORMAT_R16_UINT\nfilename = Meshes/IB.buf\n\n[ResourceNew]\nfilename = Textures/new.dds\n'
    mod = cloth_mod(root, 'ib = Resource_IB\nps-t17 = ResourceNew\ndrawindexed = 6, 0, 0', {'Textures/new.dds': dds(8, 8, 99)}, sections)
    (mod/'Meshes/IB.buf').write_bytes(struct.pack('<6H', 0, 1, 2, 2, 1, 3))
    (mod/'Meshes/Position.buf').write_bytes(b''.join(struct.pack('<3fI', *p, 0) for p in MOVED_POSITIONS))
    return mod


# Si-Series2's Cutout.ini, its rewrite only: where a draw binds t110 and sets x220, a pixel whose t110 alpha is below 0.5 is dropped.
CUTOUT_INI = r"""namespace = Cutout

[ShaderRegexCutout]
shader_model = ps_5_0
temps = ccflag ccsize ccuv

[ShaderRegexCutout.Pattern.Replace]
${header}dcl_resource_texture2d (float,float,float,float) t110\n
ld_indexable(texture1d)(float,float,float,float) ${ccflag}.xyzw, l(220, 0, 0, 0), t120.xyzw\n
eq ${ccflag}.x, ${ccflag}.x, l(220713.000000)\n
if_nz ${ccflag}.x\n
  resinfo_indexable(texture2d)(float,float,float,float) ${ccsize}.xy, l(0), t110.xyzw\n
  add ${ccsize}.z, ${ccsize}.x, ${ccsize}.y\n
  if_nz ${ccsize}.z\n
    frc ${ccuv}.xy, v1.xyxx\n
    mul ${ccuv}.xy, ${ccuv}.xyxx, ${ccsize}.xyxx\n
    ftou ${ccuv}.xy, ${ccuv}.xyxx\n
    mov ${ccuv}.zw, l(0,0,0,0)\n
    ld_indexable(texture2d)(float,float,float,float) ${ccflag}.w, ${ccuv}.xyzz, t110.xyzw\n
    lt ${ccflag}.x, ${ccflag}.w, l(0.500000)\n
    discard_nz ${ccflag}.x\n
  endif\n
endif\n
"""


# A custom shader's pixel shader that only drops the pixels where its t110 alpha, read at the texel frac(uv) falls in, is below one half.
CLIP_HLSL = '''Texture2D<float4> mask : register(t110);
void main(float2 uv : TEXCOORD0) {
    uint w, h; mask.GetDimensions(w, h);
    clip(mask.Load(int3(int2(frac(uv) * float2(w, h)), 0)).a - 0.5);
}
'''


# Two sub-draws of CLOTH bind one slot: first the template's own _MetallicGlossMap (filled with its binding 2), then a new texture.
SLOT_DRAW = '''ps-t18 = ResourceOld
drawindexedinstanced = 3,INSTANCE_COUNT,0,0,FIRST_INSTANCE
ps-t18 = ResourceNew
drawindexedinstanced = 3,INSTANCE_COUNT,3,0,FIRST_INSTANCE'''
SLOT_SECTIONS = '''
[ResourceOld]
filename = Textures/old.dds

[ResourceNew]
filename = Textures/new.dds
'''


# A draw after EFMI's texture check, which fires the `this` overrides.
CHECKED_DRAW = 'run = CommandList\\EFMIv1\\OverrideTextures\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'


def this_sections(*hashes):
    """EFMI-Tools `this` overrides of CLOTH's component 0, one per original texture hash."""
    return ''.join(f'\n[Resource_Texture_{h}]\nfilename = Textures/Components-0 t={h} BC7-Linear.dds\n\n'
                   f'[TextureOverride_Texture{i}]\nhash = {h}\nthis = Resource_Texture_{h}\n' for i, h in enumerate(hashes))


FILTER_DRAW = 'ps-t[FilterTexture0] = ref ResourceTexture0\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'


def filter_sections(dhash, file='Textures/new.dds', match_format=None):
    """The EFMI-Tools filter FILTER_DRAW binds `file` by: the template texture whose dHash is nearest `dhash` gets it."""
    own = f'match_format = {match_format}\n' if match_format else ''
    return f'\n[ResourceTexture0]\nfilename = {file}\n\n[FilterTexture0]\n{own}match_dhash = {dhash:016x}\n'


def template_dhash(fmt, binding):
    """The dHash of a template texture of `package_fixture`, its two levels filled with its binding."""
    raw = bytes([binding])*16
    return texture_dhash.dhash(fmt, [(4, 4, raw), (2, 2, raw)])


# An EFF mod of two parts drawn over CLOTH, the first with a material of CLOTH's own; BODY skipped; one target the character lacks.
EFF_INI = '''[Mod]
format=3
id=eff_fixture
key_switch_enabled=1

[TextureBase]
path=textures/base.effres
dds=textures/base.dds

[TextureBump]
path=textures/bump.effres
dds=textures/bump.dds
linear=true

[TextureGloss]
path=textures/gloss.effres
dds=textures/gloss.dds

[MaterialCloth]
path=materials/cloth.effres
source.asset=M_cloth
texture._BaseMap=TextureBase
texture._BumpMap=TextureBump
texture._MetallicGlossMap=TextureGloss

[Mesh_PartA]
path=meshes/a.effres

[PartA]
mesh=Mesh_PartA
visible=true
material_slot=0
material=MaterialCloth

[Mesh_PartB]
path=meshes/b.effres

[PartB]
mesh=Mesh_PartB
visible=true
material_slot=0

[ReplaceCloth]
target.asset=S_actor_test_cloth_01_lod0
parts=PartA,PartB

[ReplaceBody]
target.asset=S_actor_test_body_01_lod0
handling=skip

[ReplaceGone]
target.asset=S_actor_test_gone_01_lod0
parts=PartB
'''
EFF_TEXTURES = {'textures/base.dds': dds(8, 8, 99, fill=21), 'textures/bump.dds': dds(8, 8, 83, fill=22),
                # Linear data read as sRGB, as the section does not say linear: no format of the slot.
                'textures/gloss.dds': dds(8, 8, 98, fill=23)}


EFF_CONTROLS = '\n[ResourceControls]\ntype=controls\npath=controls.effres\n'


def eff_switch_ini(ini=EFF_INI):
    """`ini` with part A drawn while $switch_top is false and part B while it is true, and the controls file."""
    return ini.replace('visible=true\nmaterial_slot=0\nmaterial=', 'visible=$switch_top == false\nmaterial_slot=0\nmaterial=').replace(
        'visible=true\nmaterial_slot=0\n\n', 'visible=$switch_top == true\nmaterial_slot=0\n\n')+EFF_CONTROLS


def eff_mod_fixture(root, ini=EFF_INI, bones=None, files=None):
    """EFF_INI with test_eff_mod's three-vertex mesh as both parts; `bones` replaces the bone name hashes of part A's mesh;
    `files` (path -> bytes) are added."""
    T = test_eff_mod
    files = {'textures/base.effres': T.effres(3), 'textures/bump.effres': T.effres(3), 'textures/gloss.effres': T.effres(3),
             'materials/cloth.effres': T.effres(2, b'm', b'format=EFFMAT'), 'meshes/a.effres': T.mesh_effres(), 'meshes/b.effres': T.mesh_effres(),
             'mod.ini': ini.encode(), **EFF_TEXTURES, **(files or {})}
    if bones:files['meshes/a.effres'] = files['meshes/a.effres'].replace(struct.pack('<2I', *T.BONES), struct.pack('<2I', *bones))
    for name, raw in files.items():
        (root/name).parent.mkdir(parents=True, exist_ok=True); (root/name).write_bytes(raw)
    return root


def fingerprint(root, names):
    rows = sorted((n, hashlib.sha256((root/n).read_bytes()).hexdigest()) for n in names)
    return hashlib.sha256(json.dumps([list(r) for r in rows], sort_keys=True).encode()).hexdigest()


class ImportOutfitTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.package = package_fixture(self.root/'package')

    def test_importer_dxgi_formats_are_vulkan_texture_formats(self):
        for code, name in outfit_compose.DXGI_FORMATS.items():self.assertEqual(vulkan_outfit.TEXTURE_FORMAT.get(name), code)

    def staged(self, output):
        package = Package(output); runtime = output/'runtime'; native_bundle.verify(runtime)
        entry = package.native_entry
        pack = read_json(runtime/entry['presentation']['file'])
        source = read_json(runtime/entry['source']['file'])
        palette = read_json(runtime/'animation'/pack['animation']['palette_contract']['file'])
        graph = read_json(runtime/entry['graph']['file'])
        return package, runtime, pack, source, palette, graph

    def si_import(self, **mapping):
        mod = si_mod(self.root/'si')
        path = write_map(self.root/'outfit-map.json', **mapping) if mapping else None
        return import_outfit.import_outfit(self.package.root, mod, self.root/'out', mapping=path), mod

    def test_maps_by_region_hash_and_replaces_only_textures(self):
        report, mod = self.si_import(textures={'1': '_MetallicGlossMap'})
        package, runtime, pack, source, palette, graph = self.staged(self.root/'out')
        aid = report['appearance']['id']
        self.assertEqual(report['appearance'], dict(id=aid, name='si'))
        self.assertEqual((report['character'], report['version'], package.version), ('fixture', '1.0.1', '1.0.1'))
        rows = {r['section']: (r['action'], r.get('mesh')) for r in report['components']}
        self.assertEqual(rows, {'TextureOverride_EntryPoint_LOD0.40609654_6_0': ('textures', CLOTH), 'TextureOverride_EntryPoint_LOD1.0badc0de_9_0': ('skipped_lod', None),
                                'TextureOverrideHideFaceLOD0': ('hidden', BODY), 'TextureOverridePlayablePosition_40609654': ('ignored', None)})
        self.assertEqual(report['components'][0]['geometry'], 'unmodified')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/D.dds', meshes=[CLOTH], resource='_BaseMap'),
                                              dict(index=1, file='Textures/L.Dds', meshes=[CLOTH], resource='_MetallicGlossMap')])
        self.assertEqual(report['unused_textures'], ['Textures/unused.dds'])
        self.assertFalse([w for w in report['warnings'] if w.startswith('needs_mips:')])
        new = 'outfit:'+aid+'/'+CLOTH
        [template] = [d for d in source['draws'] if d['mesh'] == CLOTH]
        [clone] = [d for d in source['draws'] if d['mesh'] == new]
        # Textures only: the clone keeps the template's index and vertex bytes.
        self.assertEqual(clone['indices'], template['indices'])
        self.assertEqual(clone['attributes'], template['attributes'])
        replaced = {r['names'][0]: r for r in clone['resources']}
        self.assertEqual(replaced['_BaseMap']['sha256'], placed(dds(8, 8, 99), 'BC7_SRGB_BLOCK'))
        self.assertEqual((replaced['_BaseMap']['texture']['width'], replaced['_BaseMap']['texture']['mip_count']), (8, 2))
        self.assertEqual(replaced['_MetallicGlossMap']['sha256'], placed(dds(8, 8, 98), 'BC7_UNORM_BLOCK'))
        self.assertEqual(replaced['_BumpMap'], {r['names'][0]: r for r in template['resources']}['_BumpMap'])
        self.assertEqual(graph['passes'][0]['draws'], [0, 1, 2, 3, 4])
        meshes = {m['mesh']: m.get('appearances') for m in palette['meshes']}
        self.assertEqual(meshes, {CLOTH: ['default', 'top'], BODY: ['default', 'top'], TWIN: ['top'], new: [aid]})
        self.assertEqual(pack['appearances'][-1]['kind'], 'imported')
        coverage = native_bundle.character_coverage(runtime, package.native_entry)
        self.assertEqual((coverage['appearances'], coverage['blocked']), (['default', 'top', aid], {}))
        self.assertTrue((self.root/'out/provenance'/('outfit-'+aid+'.json')).is_file())

    def test_the_clone_takes_its_queue_place_in_a_pre_gbuffer_pass_ordered_by_queue(self):
        # Pass order [cloth, face, fx, body]: the body's draw has the higher queue though it comes before the face's by index.
        self.package = package_fixture(self.root/'queues', queues=(2000, 2450, 2000, 2000))
        self.si_import(textures={'1': '_MetallicGlossMap'})
        graph = self.staged(self.root/'out')[-1]
        self.assertEqual(graph['passes'][0]['draws'], [0, 2, 3, 4, 1])

    def test_the_import_drops_the_receipts_of_older_builds_and_writes_the_graph_in_emit_form(self):
        self.package = package_fixture(self.root/'old', receipts=True)
        self.si_import(textures={'1': '_MetallicGlossMap'})
        package, runtime, _, _, _, graph = self.staged(self.root/'out')
        self.assertFalse({'coverage', 'neutral_scene', 'neutral_build_record', 'metal_product'} & set(package.native_entry))
        self.assertFalse({'coverage.json', 'neutral/scene.json', 'neutral/build-record.json', 'metal/product.json'} & {f['file'] for f in package.native['files']})
        self.assertFalse([p for p in ('neutral/scene.json', 'neutral/build-record.json', 'metal/product.json', 'coverage.json') if (runtime/p).exists()])
        native_bundle.require_emitted((runtime/package.native_entry['graph']['file']).read_bytes())
        self.assertEqual(graph['passes'][0]['draws'], [0, 1, 2, 3, 4])

    def test_the_import_carries_the_clone_into_the_windows_frame_table(self):
        self.package = package_fixture(self.root/'windows', skinned=True, vulkan=True)
        report, _ = self.si_import(textures={'1': '_MetallicGlossMap'})
        package, runtime, pack, source, palette, _ = self.staged(self.root/'out')
        entry, aid = package.native_entry, report['appearance']['id']
        self.assertIn('vulkan_frame', entry)
        header, t = vulkan_outfit.read_table((runtime/entry['vulkan_frame']['file']).read_bytes())
        self.assertEqual((header['manifest_sha256'], header['scene_sha256']), (bytes(32), bytes(32)))
        def text(o):return t['strings'][o:t['strings'].index(b'\0', o)].decode()
        new = 'outfit:'+aid+'/'+CLOTH
        self.assertEqual([(text(d['mesh']), d['source_draw']) for d in t['draws']], [(CLOTH, 0), (BODY, 1), (BODY, 2), (TWIN, 3), (new, 4)])
        self.assertEqual((t['passes'][0]['first_draw'], t['passes'][0]['draw_count']), (0, 5))
        template, clone = t['draws'][0], t['draws'][4]
        def bound(d):
            return {(b['set'], b['binding']): t['blobs'][t['textures'][b['index']]['blob']]['sha256'].hex()
                    for b in t['bindings'][d['first_binding']:d['first_binding']+d['binding_count']]}
        resources = {(r['set'], r['binding']): r['sha256'] for r in source['draws'][4]['resources']}
        self.assertEqual(bound(clone), resources)
        self.assertNotEqual(bound(clone)[(1, 7)], bound(template)[(1, 7)])
        self.assertEqual(bound(clone)[(1, 6)], bound(template)[(1, 6)])
        self.assertEqual(t['blobs'][clone['index_blob']]['sha256'].hex(), source['draws'][4]['indices']['sha256'])
        K = package_format.ENUMS['ActorKind']
        self.assertEqual([text(r['name']) for r in t['actors'] if r['kind'] == K['appearance']], ['default', 'top', aid])
        def gate(name):
            [r] = [r for r in t['actors'] if r['kind'] == K['mesh'] and text(r['name']) == name]
            data = (runtime/text(t['blobs'][r['oracle_blob']]['file'])).read_bytes()
            return list(struct.unpack('<%dI' % (len(data)//4), data))
        self.assertEqual((gate(CLOTH), gate(new), gate(TWIN)), ([0, 1], [2], [1]))
        [mesh] = [r for r in t['actors'] if r['kind'] == K['mesh'] and text(r['name']) == new]
        bones = t['actors'][mesh['first']:mesh['first']+mesh['count']]
        self.assertEqual([(b['kind'], b['parent'], b['node']) for b in bones], [(K['bone'], mesh['index'], n) for n in range(3)])

    def test_the_pack_names_its_documents_by_file_and_no_document_binds_another_by_sha(self):
        self.si_import(textures={'1': '_MetallicGlossMap'}); runtime = self.root/'out/runtime'; pack = read_json(runtime/'pack.json')
        rows = [pack['render']['manifest'], pack['animation']['palette_contract'], *pack['animation']['data'], *pack['interaction']['data']]
        self.assertEqual({tuple(row) for row in rows}, {('file',)})
        self.assertNotIn('manifest_sha256', read_json(runtime/'graph.json'))
        self.assertNotIn('base_package_version', read_json(self.root/'out/character.json'))

    def test_the_import_requires_both_weapon_appearances_to_show_the_default_clip(self):
        definition = read_json(self.package.root/'character.json'); definition['capabilities'].append('render.weapon_toggle')
        definition['components']['render']['weapon_visibility'] = dict(meshes=[TWIN], shown_appearance='top', hidden_appearance='default')
        (self.package.root/'character.json').write_text(json.dumps(definition, ensure_ascii=False))
        calls, original = [], native_bundle.verify
        def verify(root, known=None, required=None):
            calls.append(required); return original(root, known, required)
        with mock.patch.object(native_bundle, 'verify', verify):self.si_import(textures={'1': '_MetallicGlossMap'})
        self.assertEqual(calls, [{'fixture': ['top', 'default']}])

    def test_the_appearance_is_named_by_the_mod_fingerprint(self):
        report, mod = self.si_import(textures={'1': '_ClearCoatMask'})
        names = ['示例乙.ini', 'Meshes/LOD0.40609654-6-0-Index.buf', 'Meshes/LOD0.40609654-6-0-Position.buf', 'Textures/D.dds', 'Textures/l.dds']
        expected = fingerprint(mod, names)
        _, _, pack, *_ = self.staged(self.root/'out')
        record = pack['appearances'][-1]
        self.assertEqual(record['id'], 'mod_'+expected[:8])
        self.assertEqual({k: v for k, v in record['source'].items() if k != 'imported_at'}, dict(format='efmi', fingerprint=expected))
        self.assertRegex(record['source']['imported_at'], r'^\d{4}-\d\d-\d\dT')

    def test_the_twin_with_more_equal_positions_wins_then_the_non_vfxpart(self):
        mod = si_mod(self.root/'si', ini=SI_INI.replace('ps-t18 = ResourceTexture_Light\n', ''), positions=O1_POSITIONS[:3]+[(5, 5, 5)])
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual((report['components'][0]['mesh'], report['components'][0]['geometry']), (TWIN, 'unmodified'))
        self.assertEqual(import_outfit.choose([CLOTH, TWIN], {CLOTH: 0, TWIN: 0}), CLOTH)
        self.assertIsNone(import_outfit.choose([CLOTH, 'S_actor_test_cloth_02_lod0'], {}))

    def test_mapping_components_override_the_hash(self):
        mod = si_mod(self.root/'si', ini=SI_INI.replace('ps-t18 = ResourceTexture_Light\n', ''))
        mapping = write_map(self.root/'map.json', components={'0': TWIN})
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out', mapping=mapping)
        self.assertEqual((report['components'][0]['mesh'], report['textures'][0]['resource']), (TWIN, '_BaseMap'))

    def test_tools_shape_pairs_this_textures_by_component_and_hides_an_empty_draw_list(self):
        report = import_outfit.import_outfit(self.package.root, tools_mod(self.root/'tools'), self.root/'out', name='女仆')
        package, runtime, pack, source, palette, graph = self.staged(self.root/'out')
        aid = report['appearance']['id']
        self.assertEqual(report['appearance']['name'], '女仆')
        self.assertEqual(pack['appearances'][-1]['source']['mod_name'], 'Tools Mod')
        self.assertEqual([(r['action'], r.get('mesh')) for r in report['components'] if r['action'] != 'ignored'],
                         [('textures', BODY), ('hidden', CLOTH)])
        self.assertEqual([(t['file'], t['meshes'], t['resource']) for t in report['textures']],
                         [('Textures/Components-0 t=1234abcd BC7-Linear.dds', [BODY], '_BaseMap'),
                          ('Textures/Components-0-1 t=5678ef01 BC5-Linear.dds', [BODY], '_BumpMap')])
        self.assertIn('format_tag:Textures/Components-0 t=1234abcd BC7-Linear.dds', report['warnings'])
        new = 'outfit:'+aid+'/'+BODY
        self.assertEqual(len([d for d in source['draws'] if d['mesh'] == new]), 2)
        meshes = {m['mesh']: m.get('appearances') for m in palette['meshes']}
        self.assertEqual(meshes, {CLOTH: ['default', 'top'], BODY: ['default', 'top'], TWIN: ['top'], new: [aid]})

    def test_each_submesh_of_a_texture_only_clone_keeps_its_own_indices(self):
        # BODY's two submeshes, as birch's brow: the M_face draw must not take the M_body draw's indices.
        report = import_outfit.import_outfit(self.package.root, tools_mod(self.root/'tools'), self.root/'out')
        *_, source, _, _ = self.staged(self.root/'out')
        new = 'outfit:'+report['appearance']['id']+'/'+BODY
        templates = {d['material']: d['indices'] for d in source['draws'] if d['mesh'] == BODY}
        self.assertEqual({d['material']: d['indices'] for d in source['draws'] if d['mesh'] == new}, templates)

    def test_a_component_with_geometry_of_its_own_replaces_its_mesh(self):
        package = package_fixture(self.root/'atlas', atlas=True)
        report = import_outfit.import_outfit(package.root, geometry_mod(self.root/'mod'), self.root/'out')
        _, runtime, pack, source, palette, graph = self.staged(self.root/'out')
        self.assertEqual(report['components'][0]['action'], 'geometry')
        self.assertEqual(report['geometry'], [dict(component=0, section='TextureOverride_EntryPoint_LOD0.40609654_6_0', mesh=CLOTH, submesh=None,
                                                   change='modified', applied=True, vertices=4, groups=1, bones_appended=0, warnings=[])])
        self.assertFalse([w for w in report['warnings'] if w.startswith('geometry_not_applied')])
        new = 'outfit:'+report['appearance']['id']+'/'+CLOTH
        [clone] = [d for d in source['draws'] if d['mesh'] == new]
        position = next(a for a in clone['attributes'] if a['source_channel'] == 0)
        self.assertEqual((runtime/'source'/position['file']).read_bytes(), struct.pack('<12f', *[v for p in MOVED_POSITIONS for v in p]))
        base = next(r for r in clone['resources'] if r['names'] == ['_BaseMap'])
        self.assertEqual(base['sha256'], placed(dds(8, 8, 99), 'BC7_SRGB_BLOCK'))
        # The atlas entry casts the mod geometry from blobs beside the frame graph.
        [caster] = [e for p in graph['passes'] for e in p.get('geometry', []) if e['mesh'] == new]
        cast = next(a for a in caster['attributes'] if a['source_channel'] == 0)
        self.assertEqual((runtime/cast['file']).read_bytes(), (runtime/'source'/position['file']).read_bytes())

    def eff_import(self, second_material=False, texcoord5=False, cloth_extra=(), **fixture):
        package = package_fixture(self.root/'skinned', skinned=True, second_material=second_material, texcoord5=texcoord5, cloth_extra=cloth_extra)
        report = import_outfit.import_outfit(package.root, eff_mod_fixture(self.root/'eff', **fixture), self.root/'out')
        return report, *self.staged(self.root/'out')

    def test_an_eff_replace_draws_its_parts_as_groups_of_one_clone(self):
        report, _, runtime, pack, source, palette, _ = self.eff_import()
        aid = report['appearance']['id']
        new = 'outfit:'+aid+'/'+CLOTH
        self.assertEqual(report['source']['format'], 'eff')
        self.assertEqual(pack['appearances'][-1]['source']['mod_name'], 'eff_fixture')
        self.assertEqual(report['geometry'], [dict(component=None, section='ReplaceCloth', mesh=CLOTH, submesh=None, change='modified', applied=True,
                                                   vertices=6, groups=2, bones_appended=0, warnings=[])])
        self.assertEqual([(r['section'], r['action']) for r in report['components']],
                         [('ReplaceCloth', 'geometry'), ('ReplaceBody', 'hidden'), ('ReplaceGone', 'ignored')])
        self.assertEqual(report['warnings'], ['texture_unbound:textures/gloss.dds', 'eff_target_absent:S_actor_test_gone_01_lod0'])
        self.assertEqual([(t['file'], t['meshes'], t['resource']) for t in report['textures']],
                         [('textures/base.dds', [CLOTH], '_BaseMap'), ('textures/bump.dds', [CLOTH], '_BumpMap'), ('textures/gloss.dds', [], None)])
        first, second = [d for d in source['draws'] if d['mesh'] == new]
        def raw(r):return (runtime/'source'/r['file']).read_bytes()
        self.assertEqual((raw(first['indices']), raw(second['indices'])), (struct.pack('<3H', 0, 1, 2), struct.pack('<3H', 3, 4, 5)))
        channel = {a['source_channel']: raw(a) for a in first['attributes']}
        self.assertEqual(channel[0], b''.join(struct.pack('<3f', *p) for p in test_eff_mod.POSITIONS)*2)
        self.assertEqual(channel[4], b''.join(struct.pack('<2f', *uv) for uv in test_eff_mod.UVS)*2)
        # Bones Root/a and Root/a/b are the template's 0 and 1; a slot of weight 0 takes bone 0.
        self.assertEqual(channel[13], struct.pack('<12I', 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0)*2)
        [template] = [d for d in source['draws'] if d['mesh'] == CLOTH]
        own = {r['names'][0]: r for r in template['resources']}
        textures = {r['names'][0]: r for r in first['resources']}
        self.assertEqual(textures['_BaseMap']['sha256'], placed(EFF_TEXTURES['textures/base.dds'], 'BC7_SRGB_BLOCK'))
        self.assertEqual(textures['_BumpMap']['sha256'], placed(EFF_TEXTURES['textures/bump.dds'], 'BC5_UNORM_BLOCK'))
        self.assertEqual(textures['_MetallicGlossMap'], own['_MetallicGlossMap'])
        meshes = {m['mesh']: m.get('appearances') for m in palette['meshes']}
        self.assertEqual(meshes, {CLOTH: ['default', 'top'], BODY: ['default', 'top'], TWIN: ['top'], new: [aid]})

    def test_an_eff_part_without_a_material_keeps_the_template_textures(self):
        report, _, _, _, source, _, _ = self.eff_import()
        _, second = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        [template] = [d for d in source['draws'] if d['mesh'] == CLOTH]
        self.assertEqual(second['resources'], template['resources'])

    def test_an_eff_skip_hides_its_target(self):
        report, _, _, pack, source, palette, _ = self.eff_import()
        aid = report['appearance']['id']
        self.assertFalse([d for d in source['draws'] if d['mesh'] == 'outfit:'+aid+'/'+BODY])
        self.assertNotIn(aid, next(m for m in palette['meshes'] if m['mesh'] == BODY)['appearances'])

    def eff_part_textures(self, report, runtime, source):
        """Resource name -> the bytes of each texture of part A's draw."""
        first, _ = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        return {r['names'][0]: (runtime/'source'/r['file']).read_bytes() for r in first['resources']}

    def test_an_eff_material_of_another_template_material_names_the_part_whose_slot_it_cannot_bind(self):
        report, _, runtime, _, source, _, _ = self.eff_import(ini=EFF_INI.replace('source.asset=M_cloth', 'source.asset=M_body'))
        self.assertIn('eff_material_other:PartA', report['warnings'])
        self.assertFalse([w for w in report['warnings'] if w.startswith(('needs_mips:', 'texture_unbound:'))])
        textures = self.eff_part_textures(report, runtime, source)
        # The sRGB-read gloss map fits no _MetallicGlossMap of CLOTH; the other two take CLOTH's slots.
        self.assertEqual(textures['_BaseMap'][:64], EFF_TEXTURES['textures/base.dds'][148:])
        self.assertEqual(textures['_BumpMap'][:64], EFF_TEXTURES['textures/bump.dds'][148:])
        self.assertEqual(textures['_MetallicGlossMap'], bytes([2])*32)

    def test_an_eff_material_of_another_character_binds_its_textures_to_the_slots_the_part_draws_with(self):
        ini = EFF_INI.replace('source.asset=M_cloth', 'source.asset=M_other_cloth').replace('dds=textures/gloss.dds\n', 'dds=textures/gloss.dds\nlinear=true\n')
        report, _, runtime, _, source, _, _ = self.eff_import(ini=ini)
        self.assertFalse([w for w in report['warnings'] if w.startswith(('eff_material_other:', 'texture_unbound:'))])
        textures = self.eff_part_textures(report, runtime, source)
        for slot, name in (('_BaseMap', 'base'), ('_BumpMap', 'bump'), ('_MetallicGlossMap', 'gloss')):
            self.assertEqual(textures[slot][:64], EFF_TEXTURES[f'textures/{name}.dds'][148:])
        self.assertEqual([(t['file'], t['meshes'], t['resource']) for t in report['textures']],
                         [('textures/base.dds', [CLOTH], '_BaseMap'), ('textures/bump.dds', [CLOTH], '_BumpMap'),
                          ('textures/gloss.dds', [CLOTH], '_MetallicGlossMap')])

    def test_an_eff_material_of_another_character_without_textures_is_named(self):
        ini = EFF_INI.replace('source.asset=M_cloth', 'source.asset=M_other_cloth')
        for line in ('texture._BaseMap=TextureBase\n', 'texture._BumpMap=TextureBump\n', 'texture._MetallicGlossMap=TextureGloss\n'):ini = ini.replace(line, '')
        report = self.eff_import(ini=ini)[0]
        self.assertIn('eff_material_other:PartA', report['warnings'])

    def test_a_texture_smaller_than_its_slot_gets_no_more_levels_than_its_size_has(self):
        path = self.root/'small.dds'; path.write_bytes(dds(4, 4, 99, fill=24))
        blob = efmi_mod.read_dds(path, 'srgb'); held, warnings = {'slot': blob}, []
        # A 4x4 texture has 3 levels (4, 2, 1) whatever its slot's template holds.
        import_outfit.fill_mips({('small.dds', 5): [(held, 'slot')]}, {'small.dds': blob}.get, warnings)
        self.assertEqual(([m['width'] for m in held['slot'].mips], warnings), ([4, 2, 1], []))

    def test_an_eff_texture_of_one_level_gets_the_levels_of_its_slot(self):
        glow = dds(8, 8, 95, fill=24)
        ini = EFF_INI.replace('texture._MetallicGlossMap=TextureGloss', 'texture._MetallicGlossMap=TextureGloss\ntexture._EmissionMap=TextureGlow')
        report, _, runtime, _, source, _, _ = self.eff_import(ini=ini+'\n[TextureGlow]\npath=textures/gloss.effres\ndds=textures/glow.dds\n',
                                                              cloth_extra=[('_EmissionMap', 'BC6H_UFLOAT_BLOCK', False, 9)], files={'textures/glow.dds': glow})
        # BC6H is a format texture_mips cannot encode.
        self.assertEqual([w for w in report['warnings'] if w.startswith('needs_mips:')], ['needs_mips:textures/glow.dds'])
        first, _ = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        textures = {r['names'][0]: r for r in first['resources']}
        for slot, name, levels in (('_BaseMap', 'base', 2), ('_BumpMap', 'bump', 2), ('_EmissionMap', 'glow', 1)):
            with self.subTest(slot=slot):
                t = textures[slot]['texture']
                self.assertEqual((t['mip_count'], [m['size'] for m in t['mips']]), (levels, [64, 16][:levels]))
                raw = (runtime/'source'/textures[slot]['file']).read_bytes()
                self.assertEqual((raw[:64], len(raw)), ((glow if name == 'glow' else EFF_TEXTURES[f'textures/{name}.dds'])[148:], 64+16*(levels-1)))

    def eff_switch_import(self, default):
        controls = test_eff_mod.controls_effres({'$switch_top': default}, [('KeySwitch1', '$switch_top', 'cycle', '上衣', [0, 1])])
        report, _, runtime, pack, source, _, _ = self.eff_import(ini=eff_switch_ini(), files={'controls.effres': controls})
        self.assertEqual([(g['vertices'], g['groups']) for g in report['geometry']], [(6, 2)])
        [ref] = [r for r in pack['interaction']['data'] if r['file'] == 'mod-settings.json']
        table = read_json(runtime/'interaction'/ref['file'])
        check_mod_settings(table, {a['id'] for a in pack['appearances']}, source, lambda ref: True)
        new = 'outfit:'+report['appearance']['id']+'/'+CLOTH
        return report, table['appearances'][report['appearance']['id']], [d['indices']['sha256'] for d in source['draws'] if d['mesh'] == new]

    def test_eff_parts_of_either_switch_value_are_groups_drawn_under_the_switch_as_a_setting(self):
        report, entry, (a, b) = self.eff_switch_import(0.0)
        new = 'outfit:'+report['appearance']['id']+'/'+CLOTH
        self.assertEqual(entry['settings'], [dict(id='switch_top', name='上衣', category='clothing', values=[dict(value=0, name='选项 1'), dict(value=1, name='选项 2')],
                                                  default=0, origin=dict(section='KeySwitch1', variable='$switch_top', type='cycle'))])
        self.assertEqual(entry['segments'], [dict(mesh=new, indices_sha256=a, first=0, count=3, visible_when={'switch_top': [0]}),
                                             dict(mesh=new, indices_sha256=b, first=0, count=3, visible_when={'switch_top': [1]})])
        self.assertEqual(report['settings'], dict(settings=1, fixed=[], unused=[], segments=2, variants=0, variant_bytes=0, warnings=[]))

    def test_an_eff_part_the_switch_default_hides_starts_hidden(self):
        _, entry, _ = self.eff_switch_import(1.0)
        # Value 0 is the default, $switch_top true.
        self.assertEqual([s['visible_when'] for s in entry['segments']], [{'switch_top': [1]}, {'switch_top': [0]}])

    def test_an_eff_switch_named_like_underwear_is_no_setting_and_stays_at_its_default(self):
        controls = test_eff_mod.controls_effres({'$switch_top': 0.0}, [('KeySwitch1', '$switch_top', 'cycle', '内裤', [0, 1])])
        report = self.eff_import(ini=eff_switch_ini(), files={'controls.effres': controls})[0]
        self.assertEqual([(g['vertices'], g['groups']) for g in report['geometry']], [(3, 1)])
        self.assertEqual(report['settings']['settings'], 0)

    def test_an_eff_part_no_switch_value_draws_is_not_imported(self):
        report = self.eff_import(ini=EFF_INI.replace('visible=true\nmaterial_slot=0\n\n', 'visible=$switch_top == 2\nmaterial_slot=0\n\n'))[0]
        self.assertEqual([(g['vertices'], g['groups']) for g in report['geometry']], [(3, 1)])
        self.assertEqual(report['settings']['settings'], 0)

    def test_an_eff_material_textures_only_the_draws_of_its_template_material(self):
        report, _, _, _, source, _, _ = self.eff_import(second_material=True, ini=EFF_INI.replace('source.asset=M_cloth', 'source.asset=M_cloth_b'))
        new = 'outfit:'+report['appearance']['id']+'/'+CLOTH
        def base(material, mesh, sha=None):
            [d] = [d for d in source['draws'] if d['mesh'] == mesh and d['material'] == material and sha in (None, d['indices']['sha256'])]
            return next(r for r in d['resources'] if r['names'][0] == '_BaseMap')['sha256']
        a = hashlib.sha256(struct.pack('<3H', 0, 1, 2)).hexdigest()
        self.assertEqual(base('M_cloth_b', new, a), placed(EFF_TEXTURES['textures/base.dds'], 'BC7_SRGB_BLOCK'))
        self.assertEqual(base('M_cloth', new, a), base('M_cloth', CLOTH))

    def test_mod_geometry_writes_its_positions_where_the_template_has_its_positions_as_texcoord5(self):
        report, _, runtime, _, source, _, _ = self.eff_import(texcoord5=True)
        first, _ = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        channel = {a['source_channel']: (runtime/'source'/a['file']).read_bytes() for a in first['attributes']}
        self.assertEqual(channel[9], channel[0])

    def test_an_eff_part_of_a_float_normal_and_tangent_is_drawn_with_the_packed_word(self):
        T = test_eff_mod
        float_tbn = T.mesh_effres(T.serialized_file(T.mesh_object(float_tbn=True)))
        report = self.eff_import(files={'meshes/b.effres': float_tbn})[0]
        self.assertEqual([(g['vertices'], g['groups']) for g in report['geometry']], [(6, 2)])
        mesh = eff_mod.read_mesh(self.root/'eff/meshes/b.effres')
        words = mesh_codec.encode_tbn(T.NORMAL*3, T.TANGENT[:3]*3, [-1]*3)
        self.assertEqual(import_outfit.packed_tbn(mesh)[1], eff_mod.Channel(0, 1, words.tobytes()))
        self.assertEqual(mesh_codec.decode_tbn(words)[2].tolist(), [-1]*3)

    def test_an_eff_bone_the_rig_lacks_is_refused(self):
        unknown = zlib.crc32(b'Root/zz')
        with self.assertRaisesRegex(ValueError, f'^unsupported_geometry:unknown_bone:{unknown}$'):
            self.eff_import(bones=[test_eff_mod.BONES[0], unknown])
        self.assertFalse((self.root/'out').exists())

    def test_the_folder_above_an_eff_mod_is_refused_with_the_folder_to_choose(self):
        package = package_fixture(self.root/'skinned', skinned=True)
        eff_mod_fixture(self.root/'mods'/'eff')
        with self.assertRaisesRegex(ValueError, '^unsupported_mod:里面有 EFF 格式的模组'):
            import_outfit.import_outfit(package.root, self.root/'mods', self.root/'out')

    def test_a_texture_replaces_the_material_of_its_size_where_materials_share_a_resource_name(self):
        # maid's cloth_05: two materials of one submesh sample `_MainTex` at two sizes, and the mod brings one file for each.
        package = package_fixture(self.root/'two', second_material=True)
        small, large = 'Textures/Components-0 t=0000aaaa BC7-sRGB.dds', 'Textures/Components-0 t=1111bbbb BC7-sRGB.dds'
        mod = cloth_mod(self.root/'mod', CHECKED_DRAW, {small: dds(4, 4, 99, fill=8), large: dds(8, 8, 99, fill=9)},
                        this_sections('0000aaaa', '1111bbbb').replace('BC7-Linear', 'BC7-sRGB'))
        report = import_outfit.import_outfit(package.root, mod, self.root/'out')
        self.assertEqual([(t['file'], t['resource']) for t in report['textures']], [(small, '_BaseMap'), (large, '_BaseMap')])
        *_, source, _, _ = self.staged(self.root/'out')
        new = 'outfit:'+report['appearance']['id']+'/'+CLOTH
        bases = {d['material']: next(r['sha256'] for r in d['resources'] if r['names'] == ['_BaseMap']) for d in source['draws'] if d['mesh'] == new}
        self.assertEqual(bases, {'M_cloth': placed(dds(4, 4, 99, fill=8), 'BC7_SRGB_BLOCK'), 'M_cloth_b': placed(dds(8, 8, 99, fill=9), 'BC7_SRGB_BLOCK')})

    def test_merged_ids_of_a_lod1_component_take_its_lod0_mesh_bones_in_the_lod1_order(self):
        # si-df68a's shape: component 0's vertices weigh vertex groups of LOD1 component 1, whose bone l is BODY's bone [2, 0, 1][l].
        ini = '''[Constants]
global $bones_count = 6

[Pool_MergedSkeleton_Component_VertexGroupOffsets]
pool_size = 2

[CommandListInitializeMergedSkeleton]
$component_id = 0
$Pool_MergedSkeleton_Component_VertexGroupOffsets[$component_id] = 0
$Pool_MergedSkeleton_Component_VertexGroupCounts[$component_id] = 3
$component_id = 1
$Pool_MergedSkeleton_Component_VertexGroupOffsets[$component_id] = 3
$Pool_MergedSkeleton_Component_VertexGroupCounts[$component_id] = 3

[TextureOverride_EntryPoint_LOD0.40609654_6_0]
hash = 40609654
match_index_count = 6
$\\EFMIv1\\component_id = 0
run = CommandList_Draw

[TextureOverride_EntryPoint_LOD1.0badc0de_9_0]
hash = 0badc0de
match_index_count = 9
$\\EFMIv1\\component_id = 1
drawindexed = 9, 0, 0

[CommandList_Draw]
ib = Resource_IB
vb0 = Resource_Position
vb2 = Resource_Blend
drawindexed = 6, 0, 0

[Resource_IB]
type = Buffer
format = DXGI_FORMAT_R16_UINT
filename = Meshes/IB.buf

[Resource_Position]
type = Buffer
stride = 16
filename = Meshes/Position.buf

[Resource_Blend]
type = Buffer
stride = 16
filename = Meshes/Blend.buf
'''
        package = package_fixture(self.root/'skinned', skinned=True)
        mod = cloth_mod(self.root/'mod', '', {})
        (mod/'mod.ini').write_text(ini)
        (mod/'Meshes/IB.buf').write_bytes(struct.pack('<6H', 0, 1, 2, 2, 1, 3))
        (mod/'Meshes/Position.buf').write_bytes(b''.join(struct.pack('<3fI', *p, 0) for p in MOVED_POSITIONS))
        (mod/'Meshes/Blend.buf').write_bytes(b''.join(struct.pack('<8H', 65535, 0, 0, 0, 3+k % 3, 0, 0, 0) for k in range(4)))
        table = {'0badc0de': dict(lod1_mesh='S_actor_test_body_01_lod1', lod0_mesh=BODY, index_count=9, bones=[2, 0, 1])}
        carrying = package_fixture(self.root/'carrying', skinned=True, tables={
            import_outfit.LOD1_FILE: dict(schema=import_outfit.LOD1_SCHEMA, characters=dict(fixture=table))})
        report = import_outfit.import_outfit(carrying.root, mod, self.root/'out')
        self.assertEqual([(r['section'], r['action']) for r in report['components']],
                         [('TextureOverride_EntryPoint_LOD0.40609654_6_0', 'geometry'), ('TextureOverride_EntryPoint_LOD1.0badc0de_9_0', 'skipped_lod')])
        _, runtime, _, source, _, _ = self.staged(self.root/'out')
        [clone] = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        bones = next(a for a in clone['attributes'] if a['source_channel'] == 13)
        self.assertEqual(struct.unpack('<16I', (runtime/'source'/bones['file']).read_bytes())[0::4], (2, 0, 1, 2))
        # Without the table the vertex groups of the LOD1 component are no bones the importer knows.
        with self.assertRaises(ValueError) as caught:import_outfit.import_outfit(package.root, mod, self.root/'out-bare')
        self.assertEqual(str(caught.exception), 'unsupported_geometry:bone_unresolved:0:3')

    def test_draws_under_a_variable_the_override_sets_first_are_drawn(self):
        # Ink-mist's shape: the override sets $v940, and its post-run list draws only while $v940 holds that value.
        ini = '''[Constants]
global $v940 = 0

[TextureOverride372]
hash = 40609654
match_index_count = 6
if DRAW_TYPE == 4
    $v940 = 372
    handling = skip
endif
post run = CommandListD372

[CommandListD372]
if $v940 == 372
    $v940 = 0
    $\\EFMIv1\\component_id = 0
    run = CommandListDraw
endif

[CommandListDraw]
vb0 = Resource_Position
ps-t17 = ResourceNew
drawindexed = 6, 0, 0

[Resource_Position]
type = Buffer
stride = 16
filename = Meshes/Position.buf

[ResourceNew]
filename = Textures/new.dds
'''
        mod = cloth_mod(self.root/'mod', '', {'Textures/new.dds': dds(8, 8, 99)})
        (mod/'mod.ini').write_text(ini)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual([(r['section'], r['action'], r.get('mesh')) for r in report['components']], [('TextureOverride372', 'textures', CLOTH)])
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/new.dds', meshes=[CLOTH], resource='_BaseMap')])

    def test_a_mesh_the_mod_keeps_is_shown_wherever_the_default_appearance_shows_it(self):
        self.assertEqual(import_outfit.visible_in(['default'], 'default', 'mod_1'), ['default', 'mod_1'])
        self.assertEqual(import_outfit.visible_in(['top'], 'default', 'mod_1'), ['top'])
        self.assertIsNone(import_outfit.visible_in(None, 'default', 'mod_1'))

    def code(self, mod, mapping=None):
        with self.assertRaises(ValueError) as caught:import_outfit.import_outfit(self.package.root, mod, self.root/'out', mapping=mapping)
        self.assertFalse((self.root/'out').exists())
        return str(caught.exception).split(':')[0]

    def test_error_codes(self):
        # The Hide section's hash is the character's, so the drawn one is a component it lacks.
        drawn_unknown = SI_INI.replace('hash = 40609654', 'hash = 12345678').replace('ib = Resource_LOD0.40609654_6_0_Index\n', '')
        self.assertEqual(self.code(si_mod(self.root/'a', ini=drawn_unknown, positions=[(7, 7, i) for i in range(4)])), 'unmapped_component')
        self.assertEqual(self.code(si_mod(self.root/'b')), 'texture_mismatch')
        mapping = write_map(self.root/'map.json', textures={'1': '_EmissionMap'})
        self.assertEqual(self.code(si_mod(self.root/'c'), mapping), 'texture_mismatch')
        bem = self.root/'bem'; bem.mkdir(); (bem/'pack.bem').write_bytes(b'BEM\0PKG\0')
        self.assertEqual(self.code(bem), 'unsupported_mod')
        stream = self.root/'stream'; stream.mkdir()
        (stream/'mod.ini').write_text('[TextureOverride_Component0]\nhash = 40609654\nvb1 = ref Resource_VB1\n\n[Resource_VB1]\ntype = Buffer\nstride = 8\nfilename = vb1.buf\n')
        (stream/'vb1.buf').write_bytes(bytes(32))
        self.assertEqual(self.code(stream), 'unsupported_geometry')
        empty = self.root/'empty'; empty.mkdir(); (empty/'mod.ini').write_text('[Constants]\nglobal $x = 0\n')
        self.assertEqual(self.code(empty), 'unsupported_mod')

    def test_a_merged_skeleton_does_not_refuse_a_textures_only_import(self):
        mod = si_mod(self.root/'si')
        mapping = write_map(self.root/'map.json', textures={'1': '_ClearCoatMask'})
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out', mapping=mapping)
        self.assertEqual(report['components'][0]['action'], 'textures')

    def test_only_a_texture_of_a_format_texture_mips_cannot_encode_needs_mips(self):
        mod = si_mod(self.root/'si'); (mod/'Textures/l.dds').write_bytes(dds(8, 8, 95))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out', mapping=write_map(self.root/'map.json', textures={'1': '_MetallicGlossMap'}))
        self.assertEqual([w for w in report['warnings'] if w.startswith('needs_mips:')], ['needs_mips:Textures/L.Dds'])
        *_, source, _, _ = self.staged(self.root/'out')
        [clone] = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        self.assertEqual({r['names'][0]: r['texture']['mip_count'] for r in clone['resources'] if r['names'][0] in ('_BaseMap', '_MetallicGlossMap')},
                         {'_BaseMap': 2, '_MetallicGlossMap': 1})

    def test_a_mapping_may_put_a_bc7_normal_map_in_a_bc5_slot(self):
        mapping = write_map(self.root/'map.json', textures={'1': '_BumpMap'})
        report = import_outfit.import_outfit(self.package.root, si_mod(self.root/'si'), self.root/'out', mapping=mapping)
        self.assertEqual(report['textures'][1]['resource'], '_BumpMap')

    def test_a_texture_equal_to_its_template_is_unchanged_and_its_hash_rules_out_its_resource(self):
        old, new = 'Textures/Components-0 t=11111111 BC7-Linear.dds', 'Textures/Components-0 t=22222222 BC7-Linear.dds'
        mod = cloth_mod(self.root/'mod', CHECKED_DRAW,
                        {old: dds(4, 4, 98, fill=2), new: dds(8, 8, 98)}, this_sections('11111111', '22222222'))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file=old, meshes=[], resource=None, unchanged={CLOTH: '_MetallicGlossMap'}),
                                              dict(index=1, file=new, meshes=[CLOTH], resource='_ClearCoatMask')])
        *_, source, _, _ = self.staged(self.root/'out')
        [template] = [d for d in source['draws'] if d['mesh'] == CLOTH]
        [clone] = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        mine, theirs = ({r['names'][0]: r['sha256'] for r in d['resources']} for d in (clone, template))
        self.assertEqual(mine['_MetallicGlossMap'], theirs['_MetallicGlossMap'])
        self.assertEqual(mine['_ClearCoatMask'], placed(dds(8, 8, 98), 'BC7_UNORM_BLOCK'))

    def test_a_this_texture_unchanged_on_the_mesh_of_its_hash_is_placed_on_no_other_mesh_its_texture_check_runs_at(self):
        # EFMI-Tools ships every original texture of a character as a `this` override; the texture check of each component's
        # draw binds all of them, also on meshes without a texture of their hash.
        package = package_fixture(self.root/'hair', cloth_extra=[('_HairMask', 'BC7_SRGB_BLOCK', True, 9)])
        desc = struct.pack('<11I', 4, 4, 2, 1, 99, 1, 0, 0, 8, 0, 0)
        hair = '%08x' % import_outfit.crc32c(desc, import_outfit.crc32c(bytes([9])*16))
        old, new = f'Textures/Components-0 t={hair} BC7-Linear.dds', 'Textures/Components-0 t=67d578ae BC7-Linear.dds'
        body = ('\n[TextureOverride_EntryPoint_Body]\nhash = ad2ae6dc\nmatch_first_index = 0\nmatch_index_count = 3\n'
                '$\\EFMIv1\\component_id = 1\nrun = CommandList_DrawBody\n\n[CommandList_DrawBody]\n'+CHECKED_DRAW.replace('6,', '3,')+'\n')
        mod = cloth_mod(self.root/'mod', CHECKED_DRAW, {old: dds(4, 4, 99, fill=9), new: dds(8, 8, 98)}, this_sections(hair, '67d578ae')+body)
        report = import_outfit.import_outfit(package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file=new, meshes=[CLOTH], resource='_ClearCoatMask'),
                                              dict(index=1, file=old, meshes=[], resource=None, unchanged={CLOTH: '_HairMask'})])
        self.assertFalse([w for w in report['warnings'] if w.startswith('texture_unbound')])

    def test_a_slot_that_bound_an_unchanged_texture_places_the_next_one(self):
        mod = cloth_mod(self.root/'mod', SLOT_DRAW, {'Textures/old.dds': dds(4, 4, 98, fill=2), 'Textures/new.dds': dds(8, 8, 98)}, SLOT_SECTIONS)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/new.dds', meshes=[CLOTH], resource='_MetallicGlossMap'),
                                              dict(index=1, file='Textures/old.dds', meshes=[], resource=None, unchanged={CLOTH: '_MetallicGlossMap'})])

    def test_an_ambiguous_texture_names_its_candidates(self):
        mod = cloth_mod(self.root/'mod', SLOT_DRAW, {'Textures/old.dds': dds(4, 4, 98, fill=3), 'Textures/new.dds': dds(8, 8, 98)}, SLOT_SECTIONS)
        with self.assertRaises(ValueError) as caught:import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        # old.dds, of the template's size, is placed before new.dds.
        self.assertEqual(str(caught.exception), f'texture_mismatch:1:Textures/old.dds: candidates {CLOTH}: _ClearCoatMask, _MetallicGlossMap')

    def test_a_slot_learned_from_a_bc5_normal_map_takes_a_file_of_another_format(self):
        # The runtime samples the file in its own format; the programs unpack _BumpMap as the game's do (x *= w, xy*2-1, z rebuilt).
        draw = SLOT_DRAW.replace('ps-t18', 'ps-t19')
        mod = cloth_mod(self.root/'srgb', draw, {'Textures/old.dds': dds(4, 4, fourcc=b'ATI2', fill=6), 'Textures/new.dds': dds(4, 4, 99)}, SLOT_SECTIONS)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out-srgb')
        self.assertEqual(report['textures'][0]['resource'], '_BumpMap')
        mod = cloth_mod(self.root/'mod', draw, {'Textures/old.dds': dds(4, 4, fourcc=b'ATI2', fill=6), 'Textures/new.dds': dds(4, 4, 98)}, SLOT_SECTIONS)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'][0]['resource'], '_BumpMap')

    def test_the_slot_hint_table_places_a_texture_the_mod_teaches_nothing_about(self):
        draw = 'ps-t18 = ResourceNew\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        sections = '\n[ResourceNew]\nfilename = Textures/new.dds\n'
        self.assertEqual(self.code(cloth_mod(self.root/'bare', draw, {'Textures/new.dds': dds(8, 8, 98)}, sections)), 'texture_mismatch')
        hints = {'fixture': {'M_cloth': {'ps-t18': '_ClearCoatMask'}}}
        carrying = package_fixture(self.root/'carrying', tables={import_outfit.HINTS_FILE: dict(schema=import_outfit.HINTS_SCHEMA, characters=hints)})
        report = import_outfit.import_outfit(carrying.root, cloth_mod(self.root/'mod', draw, {'Textures/new.dds': dds(8, 8, 98)}, sections), self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/new.dds', meshes=[CLOTH], resource='_ClearCoatMask')])
        self.assertEqual([import_outfit.slot_hints(c) for c in ('birch', 'aster', 'fixture')], [{}]*3)

    def shipped_tables(self, tables, packed=None):
        """Stages CONTENT_SOURCES flat into content/ as the app does, adds `tables` ({file: document}) beside them and returns
        the shipped importer's [slot_hints('fixture'), lod1_bones('fixture')] as a CompletedProcess; with `packed` ({file: bytes})
        those files also lie in a pack's interaction/ folder that lists them."""
        sys.path.insert(0, str(CHARACTERS.parent/'tools/release'))
        from source_fingerprint import CONTENT_SOURCES
        content = self.root/'shipped/content'; shutil.rmtree(content.parent, ignore_errors=True)
        content.mkdir(parents=True); (content/'__init__.py').write_text('')
        for relative in CONTENT_SOURCES:shutil.copy2(CHARACTERS.parent/relative, content/Path(relative).name)
        for name, document in tables.items():(content/name).write_text(json.dumps(document))
        folder = self.root/'shipped/interaction'; folder.mkdir()
        listed = []
        for name, raw in (packed or {}).items():
            (folder/name).write_bytes(raw); listed.append(dict(file=name, sha256=hashlib.sha256(raw).hexdigest(), byte_count=len(raw)))
        code = ('import sys,json;from pathlib import Path;sys.path[:0]=sys.argv[1:4];import content.import_outfit as m;'
                'pack=(Path(sys.argv[4]),json.loads(sys.argv[5]));print(json.dumps([m.slot_hints("fixture",*pack), m.lod1_bones("fixture",*pack)]))')
        return subprocess.run([sys.executable, '-I', '-c', code, str(content.parent), str(content), str(CHARACTERS.parent/'agent/agentd'),
                               str(folder.parent), json.dumps(dict(interaction=dict(data=listed)))], capture_output=True, text=True)

    def test_the_app_content_reads_no_hint_tables_beside_the_module(self):
        hints = {'M_cloth': {'ps-t18': '_ClearCoatMask'}}
        lod1 = {'0badc0de': dict(lod1_mesh='S_actor_test_body_01_lod1', lod0_mesh=BODY, index_count=9, bones=[2, 0, 1])}
        run = self.shipped_tables({import_outfit.HINTS_FILE: dict(schema=import_outfit.HINTS_SCHEMA, characters=dict(fixture=hints)),
                                   import_outfit.LOD1_FILE: dict(schema=import_outfit.LOD1_SCHEMA, characters=dict(fixture=lod1))})
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), [{}, {}])

    def test_only_the_tables_a_pack_lists_are_read(self):
        def table(schema, mesh):return dict(schema=schema, characters=dict(fixture={mesh: {}}))
        beside = {import_outfit.HINTS_FILE: table(import_outfit.HINTS_SCHEMA, 'beside'), import_outfit.LOD1_FILE: table(import_outfit.LOD1_SCHEMA, 'beside')}
        packed = {import_outfit.HINTS_FILE: json.dumps(table(import_outfit.HINTS_SCHEMA, 'packed')).encode()}
        run = self.shipped_tables(beside, packed)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), [{'packed': {}}, {}])
        packed[import_outfit.LOD1_FILE] = json.dumps(table(import_outfit.LOD1_SCHEMA, 'packed')).encode()
        run = self.shipped_tables({}, packed)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), [{'packed': {}}, {'packed': {}}])
        run = self.shipped_tables({}, {import_outfit.HINTS_FILE: json.dumps(table('other', 'packed')).encode()})
        self.assertIn('invalid_slot_hints', run.stderr)

    def test_a_pack_row_that_names_only_its_file_reads_the_table(self):
        raw = json.dumps(dict(schema=import_outfit.HINTS_SCHEMA, characters=dict(fixture=dict(p=dict(_BaseMap='t0'))))).encode()
        folder = self.root/'interaction'; folder.mkdir(); (folder/import_outfit.HINTS_FILE).write_bytes(raw)
        pack = dict(interaction=dict(data=[dict(file=import_outfit.HINTS_FILE)]))
        self.assertEqual(import_outfit.slot_hints('fixture', folder.parent, pack), dict(p=dict(_BaseMap='t0')))
        pack['interaction']['data'].append(dict(file=import_outfit.HINTS_FILE))
        with self.assertRaisesRegex(ValueError, 'pack_row_duplicate:interaction/'+import_outfit.HINTS_FILE):import_outfit.slot_hints('fixture', folder.parent, pack)

    def test_without_a_packed_hint_table_there_are_no_hints(self):
        run = self.shipped_tables({})
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), [{}, {}])

    def test_a_texture_shared_by_components_with_no_slot_of_its_size_anywhere_is_left_unbound(self):
        ini = '''[TextureOverride_EntryPoint_Component0]
hash = ad2ae6dc
match_index_count = 3
$\\EFMIv1\\component_id = 0
run = CommandList\\EFMIv1\\OverrideTextures
drawindexed = 3, 0, 0

[TextureOverride_EntryPoint_Component1]
hash = 40609654
match_index_count = 6
$\\EFMIv1\\component_id = 1
run = CommandList\\EFMIv1\\OverrideTextures
drawindexed = 6, 0, 0
''' + this_sections('1234abcd', '0000aaaa').replace('Components-0 t=0000aaaa', 'Components-0-1 t=0000aaaa')
        mod = self.root/'mod'; (mod/'Textures').mkdir(parents=True); (mod/'mod.ini').write_text(ini)
        (mod/'Textures/Components-0 t=1234abcd BC7-Linear.dds').write_bytes(dds(8, 8, 99))
        (mod/'Textures/Components-0-1 t=0000aaaa BC7-Linear.dds').write_bytes(dds(16, 8, 98))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual([(t['file'], t['resource']) for t in report['textures']],
                         [('Textures/Components-0 t=1234abcd BC7-Linear.dds', '_BaseMap'), ('Textures/Components-0-1 t=0000aaaa BC7-Linear.dds', None)])
        self.assertIn('texture_unbound:Textures/Components-0-1 t=0000aaaa BC7-Linear.dds', report['warnings'])

    def test_a_this_texture_is_placed_by_the_semantic_its_resource_or_file_is_named_by(self):
        draw = CHECKED_DRAW
        hints = {'fixture': {'M_cloth': {'lightmap': '_ClearCoatMask'}}}
        for i, (resource, file) in enumerate([('Resource_Component0_LightMap', 'Textures/Components-0 t=1234abcd.dds'),
                                               ('Resource_Texture0', 'Textures/Components-0 Light.dds')]):
            sections = f'\n[{resource}]\nfilename = {file}\n\n[TextureOverride_Texture0]\nhash = 1234abcd\nthis = {resource}\n'
            self.assertEqual(self.code(cloth_mod(self.root/f'bare{i}', draw, {file: dds(8, 8, 98)}, sections)), 'texture_mismatch')
            with mock.patch.object(import_outfit, 'slot_hints', lambda character, *pack: hints.get(character, {})):
                report = import_outfit.import_outfit(self.package.root, cloth_mod(self.root/f'mod{i}', draw, {file: dds(8, 8, 98)}, sections), self.root/f'out{i}')
            self.assertEqual(report['textures'], [dict(index=0, file=file, meshes=[CLOTH], resource='_ClearCoatMask')])

    def test_a_hash_override_of_a_resource_chosen_at_the_draw_replaces_the_template_texture_of_that_hash(self):
        # 67d578ae and 09226fad are 3DMigoto's hashes of the fixture's _ClearCoatMask and _MetallicGlossMap (mip 0 data, then the
        # desc); by format and shape alone coat.dds could be either.
        draw = '''ResourceSelectedCoat = ref ResourceNewCoat
ResourceSelectedParameters = ref ResourceNewParameters
$active = 1
ps-t70 = ref ResourceNewCoat
run = CommandList\\EFMIv1\\OverrideTextures
drawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'''
        sections = '''
[ResourceSelectedCoat]
[ResourceSelectedParameters]

[ResourceNewCoat]
filename = Textures/coat.dds

[ResourceNewParameters]
filename = Textures/parameters.dds

[TextureOverride_Coat]
hash = 67d578ae
if $active
    this = ref ResourceSelectedCoat
endif

[TextureOverride_Parameters]
hash = 09226fad
if $active
    this = ref ResourceSelectedParameters
endif
'''
        mod = cloth_mod(self.root/'mod', draw, {'Textures/coat.dds': dds(8, 8, 98), 'Textures/parameters.dds': dds(2, 2, 28)}, sections)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/coat.dds', meshes=[CLOTH], resource='_ClearCoatMask'),
                                              dict(index=1, file='Textures/parameters.dds', meshes=[CLOTH], resource='_MetallicGlossMap')])

    def test_one_file_replaces_every_template_texture_whose_hash_it_overrides_in_the_file_s_own_format(self):
        # 85063a9b and 67d578ae are 3DMigoto's hashes of CLOTH's _EmissionMap (sRGB) and _ClearCoatMask; BODY has neither.
        package = package_fixture(self.root/'emissive', cloth_extra=[('_EmissionMap', 'BC7_SRGB_BLOCK', True, 9)])
        ini = '''[TextureOverride_EntryPoint_Component0]
hash = ad2ae6dc
match_index_count = 3
$\\EFMIv1\\component_id = 0
run = CommandList\\EFMIv1\\OverrideTextures
drawindexed = 3, 0, 0

[TextureOverride_EntryPoint_Component1]
hash = 40609654
match_index_count = 6
$\\EFMIv1\\component_id = 1
run = CommandList\\EFMIv1\\OverrideTextures
drawindexed = 6, 0, 0

[ResourceZero]
filename = Textures/zero.dds

[TextureOverrideEmission]
hash = 85063a9b
this = ref ResourceZero

[TextureOverrideCoating]
hash = 67d578ae
this = ref ResourceZero
'''
        mod = self.root/'mod'; (mod/'Textures').mkdir(parents=True); (mod/'mod.ini').write_text(ini)
        (mod/'Textures/zero.dds').write_bytes(dds(2, 2, 28, fill=0))
        report = import_outfit.import_outfit(package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/zero.dds', meshes=[CLOTH], resource='_ClearCoatMask',
                                                   resources=['_ClearCoatMask', '_EmissionMap'])])
        # The game samples the file in its own format too, so the color space change is the mod's own look.
        self.assertEqual([w for w in report['warnings'] if w.startswith('format_changed')], [])
        *_, source, _, _ = self.staged(self.root/'out')
        [clone] = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        replaced = {r['names'][0]: r for r in clone['resources']}
        for name in ('_ClearCoatMask', '_EmissionMap'):
            self.assertEqual((replaced[name]['sha256'], replaced[name]['texture']['rd_format_name']),
                             (placed(dds(2, 2, 28, fill=0), 'R8G8B8A8_UNORM'), 'R8G8B8A8_UNORM'))

    def test_a_filter_slot_replaces_the_template_texture_of_the_nearest_dhash(self):
        # By format and shape alone new.dds could be _ClearCoatMask or _MetallicGlossMap.
        mod = cloth_mod(self.root/'mod', FILTER_DRAW, {'Textures/new.dds': dds(8, 8, 98)}, filter_sections(template_dhash('BC7_UNORM_BLOCK', 5)))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/new.dds', meshes=[CLOTH], resource='_ClearCoatMask')])

    def test_a_filter_replaces_every_template_texture_at_the_least_distance(self):
        package = package_fixture(self.root/'two', cloth_extra=[('_DetailMask', 'BC7_UNORM_BLOCK', False, 34), ('_OcclusionMap', 'BC7_UNORM_BLOCK', False, 107)])
        a, b = template_dhash('BC7_UNORM_BLOCK', 34), template_dhash('BC7_UNORM_BLOCK', 107)
        between = a ^ ((a ^ b) & -(a ^ b))
        self.assertEqual((texture_dhash.distance(between, a), texture_dhash.distance(between, b)), (1, 1))
        mod = cloth_mod(self.root/'mod', FILTER_DRAW, {'Textures/new.dds': dds(4, 4, 98)}, filter_sections(between))
        report = import_outfit.import_outfit(package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/new.dds', meshes=[CLOTH], resource='_DetailMask',
                                                   resources=['_DetailMask', '_OcclusionMap'])])
        *_, source, _, _ = self.staged(self.root/'out')
        [clone] = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        replaced = {r['names'][0]: r['sha256'] for r in clone['resources']}
        self.assertEqual({replaced['_DetailMask'], replaced['_OcclusionMap']}, {placed(dds(4, 4, 98), 'BC7_UNORM_BLOCK')})

    def test_a_filter_s_match_format_leaves_out_a_nearer_texture_of_another_format(self):
        # The filter's dHash is _BaseMap's; of the BC7_UNORM textures _ClearCoatMask is the nearest.
        sections = filter_sections(template_dhash('BC7_SRGB_BLOCK', 7), match_format='DXGI_FORMAT_BC7_UNORM')
        report = import_outfit.import_outfit(self.package.root, cloth_mod(self.root/'mod', FILTER_DRAW, {'Textures/new.dds': dds(8, 8, 99)}, sections),
                                             self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/new.dds', meshes=[CLOTH], resource='_ClearCoatMask')])

    def test_a_filter_that_matches_no_texture_falls_back_to_the_hash_in_the_file_name(self):
        # 67d578ae is 3DMigoto's hash of _ClearCoatMask, the template texture farthest from the filter's dHash.
        far = ~template_dhash('BC7_UNORM_BLOCK', 5) & (2**64-1)
        file = 'Textures/Components-0 t=67d578ae BC7-Linear.dds'
        mod = cloth_mod(self.root/'mod', FILTER_DRAW, {file: dds(8, 8, 98)}, filter_sections(far, file))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file=file, meshes=[CLOTH], resource='_ClearCoatMask')])

    def test_a_filter_whose_dhash_and_file_name_hash_name_no_texture_leaves_its_file_unbound(self):
        far = ~template_dhash('BC7_UNORM_BLOCK', 5) & (2**64-1)
        file = 'Textures/Components-0 t=11111111 BC7-Linear.dds'
        draw = 'ps-t17 = ResourceBase\n'+FILTER_DRAW
        sections = filter_sections(far, file)+'\n[ResourceBase]\nfilename = Textures/base.dds\n'
        mod = cloth_mod(self.root/'none', draw, {file: dds(8, 8, 98), 'Textures/base.dds': dds(8, 8, 99)}, sections)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out-none')
        self.assertEqual({t['file']: t['resource'] for t in report['textures']}, {file: None, 'Textures/base.dds': '_BaseMap'})
        self.assertIn('texture_unbound:'+file, report['warnings'])

    def test_a_this_texture_no_texture_check_binds_is_placed_nowhere(self):
        file = 'Textures/Components-0 t=1234abcd BC5-Linear.dds'
        draw = 'ps-t17 = ResourceBase\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        sections = this_sections('1234abcd').replace('BC7-Linear', 'BC5-Linear')+'\n[ResourceBase]\nfilename = Textures/base.dds\n'
        mod = cloth_mod(self.root/'mod', draw, {file: dds(8, 8, fourcc=b'ATI2'), 'Textures/base.dds': dds(8, 8, 99)}, sections)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/base.dds', meshes=[CLOTH], resource='_BaseMap')])
        self.assertIn('texture_unbound:'+file, report['warnings'])

    def test_a_table_named_slot_takes_a_file_of_another_format(self):
        draw = 'ps-t18 = ResourceNew\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        hints = {'fixture': {'M_cloth': {'ps-t18': '_MetallicGlossMap'}}}
        carrying = package_fixture(self.root/'carrying', tables={import_outfit.HINTS_FILE: dict(schema=import_outfit.HINTS_SCHEMA, characters=hints)})
        mod = cloth_mod(self.root/'mod', draw, {'Textures/new.dds': dds(4, 4, 99)}, '\n[ResourceNew]\nfilename = Textures/new.dds\n')
        report = import_outfit.import_outfit(carrying.root, mod, self.root/'out-hinted')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/new.dds', meshes=[CLOTH], resource='_MetallicGlossMap')])
        # A mapping, too, may put a file of another color space in place.
        report, _ = self.si_import(textures={'1': '_BaseMap'})
        self.assertEqual(report['textures'][1]['resource'], '_BaseMap')

    def pass_import(self, draw, files, sections, out, outline_t=None):
        """CLOTH drawn in a PreGBuffer pass of program CharacterNPR/e1 and an outline pass of e2, which the pack's pass table
        describes (`outline_t` e2's ps_t), imported with the cloth_mod `draw` over `files` and `sections`: (report, the clone's draws)."""
        table = dict(schema=import_outfit.PASS_SCHEMA, programs={
            'CharacterNPR/e1': {'pass': 'PreGBuffer', 'ps_cb': {'0': 27, '2': 7}, 'vs_cb': {'3': 11}, 'ps_t': {'0': '_BaseMap', '1': '_BumpMap'}, 'ps_t_exact': True},
            'CharacterNPR/e2': {'pass': 'CharacterOutline', 'ps_cb': {'2': 4086, '6': 15}, 'vs_cb': {'3': 14},
                                'ps_t': outline_t or {'13': '_BaseMap', '14': '_OutlineMask'},
                                'ps_t_exact': True}})
        package = package_fixture(self.root/(out+'-pkg'), outline=True, programs={'PreGBuffer': 1, 'CharacterOutline': 2},
                                  tables={import_outfit.PASS_FILE: table})
        report = import_outfit.import_outfit(package.root, cloth_mod(self.root/out, draw, files, sections), self.root/(out+'-out'))
        source = self.staged(self.root/(out+'-out'))[3]
        return report, [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]

    def test_each_pass_s_draws_bind_what_the_branch_its_programs_take_binds(self):
        draw = ('if ps->cb_size(0) == 27 && ps-t0->Format == 99 && ps-t1->Format == 83\n    ps-t0 = ResourcePre\n'
                'elif ps->cb_size(6) == 15 && ps-t13->Format == 99\n    ps-t13 = ResourceLine\nendif\n'
                'drawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE')
        sections = '\n[ResourcePre]\nfilename = Textures/pre.dds\n\n[ResourceLine]\nfilename = Textures/line.dds\n'
        files = {'Textures/pre.dds': dds(8, 8, 99, fill=9), 'Textures/line.dds': dds(8, 8, 99, fill=10)}
        report, clones = self.pass_import(draw, files, sections, 'passes')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/line.dds', meshes=[CLOTH], resource='_BaseMap'),
                                              dict(index=1, file='Textures/pre.dds', meshes=[CLOTH], resource='_BaseMap')])
        bases = {d['pass_name']: next(r['sha256'] for r in d['resources'] if r['names'] == ['_BaseMap']) for d in clones}
        self.assertEqual(bases, {'PreGBuffer': placed(files['Textures/pre.dds'], 'BC7_SRGB_BLOCK'),
                                 'CharacterOutline': placed(files['Textures/line.dds'], 'BC7_SRGB_BLOCK')})

    def test_a_file_bound_at_a_register_two_passes_name_apart_goes_to_each_pass_s_own_resource(self):
        draw = 'ps-t0 = ResourceMask\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        files = {'Textures/mask.dds': dds(8, 8, 98, fill=9)}
        report, clones = self.pass_import(draw, files, '\n[ResourceMask]\nfilename = Textures/mask.dds\n', 'apart',
                                          outline_t={'0': '_OutlineMask', '13': '_BaseMap'})
        held = {d['pass_name']: {r['names'][0]: r['sha256'] for r in d['resources'] if r.get('file')} for d in clones}
        self.assertEqual((held['PreGBuffer']['_BaseMap'], held['CharacterOutline']['_OutlineMask']), (placed(files['Textures/mask.dds'], 'BC7_UNORM_BLOCK'),)*2)

    def test_a_switch_s_variant_of_a_resource_another_pass_binds_another_file_at_is_unplaced(self):
        draw = ('if ps->cb_size(0) == 27 && ps-t0->Format == 99 && ps-t1->Format == 83\n'
                '    if $tone == 0\n        ps-t0 = ResourcePre\n        ps-t1 = ResourceBump\n'
                '    else\n        ps-t0 = ResourceDark\n        ps-t1 = ResourceDent\n    endif\n'
                'elif ps->cb_size(6) == 15 && ps-t13->Format == 99\n    ps-t13 = ResourceLine\nendif\n'
                'drawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE')
        names = ('pre', 'dark', 'line', 'bump', 'dent')
        sections = '\n[Constants]\nglobal persist $tone = 0\n\n[KeyTone]\nkey = VK_F1\ntype = cycle\n$tone = 0, 1\n' + \
            ''.join(f'\n[Resource{n.title()}]\nfilename = Textures/{n}.dds\n' for n in names)
        files = {f'Textures/{n}.dds': dds(8, 8, 99, fill=9+k) for k, n in enumerate(names[:3])}
        files.update({f'Textures/{n}.dds': dds(8, 8, fourcc=b'ATI2', fill=12+k) for k, n in enumerate(names[3:])})
        report, clones = self.pass_import(draw, files, sections, 'tone')
        aid = report['appearance']['id']
        table = read_json(self.root/'tone-out/runtime/interaction/mod-settings.json')['appearances'][aid]
        # Only the pre-gbuffer pass samples _BumpMap; its _BaseMap is the outline's line.dds there.
        self.assertEqual([(t['resource'], [v['when'] for v in t['variants']]) for t in table['textures']], [('_BumpMap', [dict(tone=[1])])])
        self.assertIn('variant_unplaced:Textures/dark.dds', report['settings']['warnings'])

    def placeholder_import(self, draw, out):
        """CLOTH with an _EmissionMap, hinted ps-t17 and ps-t20 _BaseMap and ps-t18 _MetallicGlossMap, imported with `draw` over
        Textures/{base,light,glow,coat}.dds: an 8x8 sRGB and linear set and 4x4 sRGB and linear placeholders."""
        hints = {'fixture': {'M_cloth': {'ps-t17': '_BaseMap', 'ps-t18': '_MetallicGlossMap', 'ps-t20': '_BaseMap'}}}
        package = package_fixture(self.root/'emissive', cloth_extra=[('_EmissionMap', 'BC7_SRGB_BLOCK', True, 3)], outline=True,
                                  tables={import_outfit.HINTS_FILE: dict(schema=import_outfit.HINTS_SCHEMA, characters=hints)})
        sections = ''.join(f'\n[Resource{n.title()}]\nfilename = Textures/{n}.dds\n' for n in ('base', 'light', 'glow', 'coat'))
        mod = cloth_mod(self.root/out, draw, {'Textures/base.dds': dds(8, 8, 99), 'Textures/light.dds': dds(8, 8, 98),
                                              'Textures/glow.dds': dds(4, 4, 99, fill=4), 'Textures/coat.dds': dds(4, 4, 98, fill=8)}, sections)
        report = import_outfit.import_outfit(package.root, mod, self.root/(out+'-out'))
        return {t['file'][9:]: t['resource'] for t in report['textures']}, report['warnings']

    def test_a_template_register_the_table_does_not_hold_takes_the_one_free_texture_of_its_format(self):
        draw = 'ps-t17 = ResourceBase\nps-t18 = ResourceLight\nps-t20 = ResourceGlow\nps-t13 = ResourceCoat\n' \
               'drawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        placed, warnings = self.placeholder_import(draw, 'both')
        self.assertEqual(placed, {'base.dds': '_BaseMap', 'light.dds': '_MetallicGlossMap', 'glow.dds': '_EmissionMap', 'coat.dds': '_ClearCoatMask'})
        self.assertFalse([w for w in warnings if w.startswith('texture_unbound:')])
        self.assertIn('texture_guessed:Textures/coat.dds->_ClearCoatMask', warnings)
        self.assertIn('texture_guessed:Textures/glow.dds->_EmissionMap', warnings)

    def guessed_import(self, registers, out):
        """placeholder_import's package with ps-t17 base.dds, ps-t18 light.dds and a 4x4 linear placeholder Textures/<name>.dds at
        each (name, register) of `registers`, which leaves _ClearCoatMask the one free linear texture."""
        hints = {'fixture': {'M_cloth': {'ps-t17': '_BaseMap', 'ps-t18': '_MetallicGlossMap', 'ps-t20': '_BaseMap'}}}
        package = package_fixture(self.root/(out+'-pkg'), cloth_extra=[('_EmissionMap', 'BC7_SRGB_BLOCK', True, 3)], outline=True,
                                  tables={import_outfit.HINTS_FILE: dict(schema=import_outfit.HINTS_SCHEMA, characters=hints)})
        draw = 'ps-t17 = ResourceBase\nps-t18 = ResourceLight\n'+''.join(f'ps-t{r} = Resource{n.title()}\n' for n, r in registers)+\
               'drawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        files = {'Textures/base.dds': dds(8, 8, 99), 'Textures/light.dds': dds(8, 8, 98)}
        files.update({f'Textures/{n}.dds': dds(4, 4, 98, fill=8+k) for k, (n, _) in enumerate(registers)})
        sections = ''.join(f'\n[Resource{n.title()}]\nfilename = Textures/{n}.dds\n' for n in ['base', 'light']+[n for n, _ in registers])
        mod = cloth_mod(self.root/out, draw, files, sections)
        report = import_outfit.import_outfit(package.root, mod, self.root/(out+'-out'))
        return {t['file'][9:]: t['resource'] for t in report['textures']}, report['warnings']

    def test_two_guesses_for_one_free_texture_are_both_left_unbound_whatever_their_names(self):
        for registers in ([('acoat', 13), ('zmask', 14)], [('zmask', 13), ('acoat', 14)]):
            with self.subTest(registers=registers):
                placed, warnings = self.guessed_import(registers, registers[0][0])
                self.assertEqual((placed['acoat.dds'], placed['zmask.dds']), (None, None))
                self.assertIn('texture_unbound:Textures/acoat.dds', warnings)
                self.assertIn('texture_unbound:Textures/zmask.dds', warnings)
                self.assertFalse([w for w in warnings if w.startswith('texture_guessed:')])

    def test_a_lone_guess_is_placed_with_a_warning(self):
        placed, warnings = self.guessed_import([('zmask', 13)], 'lone')
        self.assertEqual(placed['zmask.dds'], '_ClearCoatMask')
        self.assertIn('texture_guessed:Textures/zmask.dds->_ClearCoatMask', warnings)

    def test_a_template_register_with_two_free_textures_of_its_format_is_left_unbound(self):
        draw = 'ps-t17 = ResourceBase\nps-t13 = ResourceCoat\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        placed, warnings = self.placeholder_import(draw, 'two')
        self.assertEqual(placed['coat.dds'], None)
        self.assertIn('texture_unbound:Textures/coat.dds', warnings)

    def test_textures_bound_only_past_the_template_registers_are_named_in_one_warning(self):
        draw = 'ps-t17 = ResourceNew\nps-t107 = ResourceFx\nps-t108 = ResourceMist\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        sections = ''.join(f'\n[Resource{n}]\nfilename = Textures/{n.lower()}.dds\n' for n in ('New', 'Fx', 'Mist'))
        mod = cloth_mod(self.root/'mod', draw, {'Textures/new.dds': dds(8, 8, 99), 'Textures/fx.dds': dds(4, 4, 98, fill=8),
                                                'Textures/mist.dds': dds(4, 4, 98, fill=9)}, sections)
        hints = {'fixture': {'M_cloth': {'ps-t17': '_BaseMap'}}}
        package = package_fixture(self.root/'hinted', tables={import_outfit.HINTS_FILE: dict(schema=import_outfit.HINTS_SCHEMA, characters=hints)})
        warnings = import_outfit.import_outfit(package.root, mod, self.root/'out')['warnings']
        self.assertIn('shader_textures_ignored:Textures/fx.dds:Textures/mist.dds', warnings)
        self.assertFalse([w for w in warnings if w.startswith('texture_unbound:')])

    def test_a_texture_only_a_skipped_shader_patch_reads_is_named_in_that_patch_s_warning(self):
        draw = 'ps-t17 = ResourceNew\nps-t110 = ResourceMask\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        sections = '\n[ResourceNew]\nfilename = Textures/new.dds\n\n[ResourceMask]\nfilename = Textures/mask.dds\n'
        mod = cloth_mod(self.root/'mod', draw, {'Textures/new.dds': dds(8, 8, 98), 'Textures/mask.dds': dds(2, 2, 28)}, sections)
        (mod/'Cutout.ini').write_text('[ShaderRegexCut]\nshader_model = ps_5_0\n\n[ShaderRegexCut.Pattern.Replace]\n'
                                      'dcl_resource_texture2d (float,float,float,float) t110\\n\n')
        (mod/'Finish.ini').write_text('[ShaderRegexFinish]\nshader_model = ps_5_0\n\n[ShaderRegexFinish.Pattern.Replace]\n'
                                      'sample_b_indexable(texture2d)(float,float,float,float) r0.xyzw, v1.xyxx, t71.xyzw, s1\\n\n')
        hints = {'fixture': {'M_cloth': {'ps-t17': '_BaseMap'}}}
        package = package_fixture(self.root/'hinted', tables={import_outfit.HINTS_FILE: dict(schema=import_outfit.HINTS_SCHEMA, characters=hints)})
        warnings = import_outfit.import_outfit(package.root, mod, self.root/'out')['warnings']
        self.assertIn('shader_patch_ignored:Cutout.ini:Textures/mask.dds', warnings)
        self.assertIn('shader_patch_ignored:Finish.ini', warnings)
        self.assertNotIn('texture_unbound:Textures/mask.dds', warnings)

    def test_a_cutout_patch_puts_its_mask_on_the_draws_of_the_geometry_groups_that_bind_it(self):
        sections = '\n[Resource_IB]\ntype = Buffer\nformat = DXGI_FORMAT_R16_UINT\nfilename = Meshes/IB.buf\n\n' \
                   '[ResourceNew]\nfilename = Textures/new.dds\n\n[ResourceMask]\nfilename = Textures/mask.dds\n'
        draw = 'ib = Resource_IB\nps-t17 = ResourceNew\nps-t110 = ResourceMask\nx220 = 220713\ndrawindexed = 3, 0, 0\n' \
               'ps-t110 = null\nx220 = 0\ndrawindexed = 3, 3, 0'
        mask = dds(2, 2, 28, fill=9)
        mod = cloth_mod(self.root/'mod', draw, {'Textures/new.dds': dds(8, 8, 99), 'Textures/mask.dds': mask}, sections)
        (mod/'Meshes/IB.buf').write_bytes(struct.pack('<6H', 0, 1, 2, 2, 1, 3))
        (mod/'Meshes/Position.buf').write_bytes(b''.join(struct.pack('<3fI', *p, 0) for p in MOVED_POSITIONS))
        (mod/'Cutout.ini').write_text(CUTOUT_INI)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual([w for w in report['warnings'] if 'Cutout' in w or 'mask' in w], [])
        *_, source, _, _ = self.staged(self.root/'out')
        clone = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        cut = [d['cutout'] for d in clone if 'cutout' in d]
        self.assertTrue(cut and len(cut) < len(clone))
        self.assertEqual({(c['sha256'], c['channel'], c['threshold'], c['texture']['rd_format_name'], c['texture']['width']) for c in cut},
                         {(hashlib.sha256(mask[148:]).hexdigest(), 3, 0.5, 'R8G8B8A8_UNORM', 2)})

    def test_a_cutout_s_mask_is_a_texture_of_the_windows_frame_table(self):
        self.package = package_fixture(self.root/'windows', skinned=True, vulkan=True)
        sections = '\n[Resource_IB]\ntype = Buffer\nformat = DXGI_FORMAT_R16_UINT\nfilename = Meshes/IB.buf\n\n[ResourceMask]\nfilename = Textures/mask.dds\n'
        mask = dds(2, 2, 28, fill=9)
        mod = cloth_mod(self.root/'mod', 'ib = Resource_IB\nps-t110 = ResourceMask\ndrawindexed = 3, 0, 0', {'Textures/mask.dds': mask}, sections)
        (mod/'Meshes/IB.buf').write_bytes(struct.pack('<3H', 0, 1, 2))
        (mod/'Meshes/Position.buf').write_bytes(b''.join(struct.pack('<3fI', *p, 0) for p in MOVED_POSITIONS))
        (mod/'Cutout.ini').write_text(CUTOUT_INI)
        import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        package, runtime, *_ = self.staged(self.root/'out')
        _, t = vulkan_outfit.read_table((runtime/package.native_entry['vulkan_frame']['file']).read_bytes())
        rows = [x for x in t['textures'] if t['blobs'][x['blob']]['sha256'].hex() == hashlib.sha256(mask[148:]).hexdigest()]
        self.assertEqual([(x['format'], x['width'], x['height'], x['mip_count']) for x in rows], [(28, 2, 2, 1)])

    def veil_import(self, shader, package):
        """Into `package`, mod geometry of CLOTH whose first triangle draws new.dds at ps-t17 and whose second, under
        CustomShader<shader> (Veil blends without depth writes, Cut clips by CLIP_HLSL), sheer.dds at ps-t17 and for Cut mask.dds at
        ps-t110: (report, runtime, graph, (index, draw) of each draw of the clone)."""
        sections = ('\n[Resource_IB]\ntype = Buffer\nformat = DXGI_FORMAT_R16_UINT\nfilename = Meshes/IB.buf\n'
                    + ''.join(f'\n[Resource{n.title()}]\nfilename = Textures/{n}.dds\n' for n in ('new', 'sheer', 'mask'))
                    + '\n[CustomShaderVeil]\nblend[0] = ADD ONE ONE\nblend[1] = ADD ZERO INV_SRC_COLOR\ndepth_write_mask = ZERO\ndrawindexed = 3, 3, 0\n'
                    + '\n[CustomShaderCut]\nps = hlsl/cut.hlsl\ncull = none\ndrawindexed = 3, 3, 0\n')
        mask = 'ps-t110 = ResourceMask\n' if shader == 'Cut' else ''
        draw = f'ib = Resource_IB\nps-t17 = ResourceNew\ndrawindexed = 3, 0, 0\nps-t17 = ResourceSheer\n{mask}run = CustomShader{shader}'
        files = {'Textures/new.dds': dds(8, 8, 99, fill=9), 'Textures/sheer.dds': dds(8, 8, 99, fill=10), 'Textures/mask.dds': dds(2, 2, 28, fill=11)}
        mod = cloth_mod(self.root/shader.lower(), draw, files, sections)
        (mod/'Meshes/IB.buf').write_bytes(struct.pack('<6H', 0, 1, 2, 2, 1, 3))
        (mod/'Meshes/Position.buf').write_bytes(b''.join(struct.pack('<3fI', *p, 0) for p in MOVED_POSITIONS))
        (mod/'hlsl').mkdir(); (mod/'hlsl/cut.hlsl').write_text(CLIP_HLSL)
        out = self.root/(shader.lower()+'-out')
        report = import_outfit.import_outfit(package.root, mod, out)
        _, runtime, _, source, _, graph = self.staged(out)
        new = 'outfit:'+report['appearance']['id']+'/'+CLOTH
        return report, runtime, graph, [(i, d) for i, d in enumerate(source['draws']) if d['mesh'] == new]

    def test_the_windows_frame_table_draws_a_group_lent_another_mesh_s_draws_from_that_mesh_s_frame_table_draw(self):
        report, runtime, _, clone = self.veil_import('Veil', package_fixture(self.root/'veiled', transparent=True, vulkan=True, skinned=True))
        [(n, _)] = [(i, d) for i, d in clone if d['material'] == 'M_veil']
        package = Package(self.root/'veil-out')
        _, t = vulkan_outfit.read_table((runtime/package.native_entry['vulkan_frame']['file']).read_bytes())
        self.assertIn(n, {d['source_draw'] for d in t['draws'] if d['kind'] == vulkan_outfit.E['DrawKind']['source']})

    def test_a_group_under_a_blending_custom_shader_draws_with_the_scheduled_draws_of_the_template_s_transparent_material(self):
        report, _, graph, clone = self.veil_import('Veil', package_fixture(self.root/'veiled', transparent=True))
        self.assertIn('custom_shader_approximated:blend:CustomShaderVeil', report['warnings'])
        # VEIL's PreGBuffer draw, which no pass draws, has no clone.
        self.assertEqual(sorted((d['material'], d['pass_name'], d['index_count']) for _, d in clone),
                         [('M_cloth', 'ForwardLit', 3), ('M_cloth', 'PreGBuffer', 3), ('M_veil', 'ForwardLit', 3)])
        [(n, veil)] = [(i, d) for i, d in clone if d['material'] == 'M_veil']
        [(m, own)] = [(i, d) for i, d in clone if d['material'] == 'M_cloth' and d['pass_name'] == 'ForwardLit']
        self.assertEqual(veil['native_state']['blend']['rtBlend0']['destBlend'], 10)
        theirs, mine = ({r['names'][0]: r['sha256'] for r in d['resources']} for d in (veil, own))
        self.assertEqual((theirs['_BaseMap'], mine['_BaseMap']), (placed(dds(8, 8, 99, fill=10), 'BC7_SRGB_BLOCK'), placed(dds(8, 8, 99, fill=9), 'BC7_SRGB_BLOCK')))
        # The mesh's own skin and instance buffers, and its own texture of a name both materials sample.
        self.assertEqual([theirs[k] for k in ('_VertexSkinMatrices', 'UnityInstancing_SRP_UnityPerDraw', '_BumpMap')],
                         [mine[k] for k in ('_VertexSkinMatrices', 'UnityInstancing_SRP_UnityPerDraw', '_BumpMap')])
        overrides = {o['draw_index']: o['resource']['sha256'] for o in graph['frame_inputs']['overrides']}
        self.assertEqual(overrides[n], overrides[m])
        [forward] = [p for p in graph['passes'] if p['id'] == 'forward']
        self.assertTrue({n, m} <= set(forward['draws']))

    def test_without_a_transparent_template_material_a_blending_group_stays_opaque_and_says_so(self):
        report, _, _, clone = self.veil_import('Veil', self.package)
        self.assertIn('custom_shader_approximated:none:CustomShaderVeil', report['warnings'])
        self.assertEqual([(d['material'], d['index_count']) for _, d in clone], [('M_cloth', 3), ('M_cloth', 3)])

    def test_a_group_under_a_clipping_custom_shader_is_cut_out_by_the_mask_its_pixel_shader_reads(self):
        hints = {'fixture': {'M_cloth': {'ps-t17': '_BaseMap'}}}
        package = package_fixture(self.root/'hinted', tables={import_outfit.HINTS_FILE: dict(schema=import_outfit.HINTS_SCHEMA, characters=hints)})
        report, _, _, clone = self.veil_import('Cut', package)
        self.assertIn('custom_shader_approximated:clip:CustomShaderCut', report['warnings'])
        self.assertFalse([w for w in report['warnings'] if w.startswith('custom_shader_ignored:') or 'mask.dds' in w])
        cut = [d['cutout'] for _, d in clone if 'cutout' in d]
        self.assertEqual((len(clone), [(c['sha256'], c['channel'], c['threshold']) for c in cut]),
                         (2, [(hashlib.sha256(dds(2, 2, 28, fill=11)[148:]).hexdigest(), 3, 0.5)]))

    def test_a_patch_that_drops_pixels_by_another_test_is_no_cutout(self):
        self.assertIsNotNone(efmi_mod.cutout(CUTOUT_INI.lower()))
        self.assertIsNone(efmi_mod.cutout(CUTOUT_INI.lower().replace('lt ${ccflag}.x', 'ge ${ccflag}.x')))
        self.assertIsNone(efmi_mod.cutout(CUTOUT_INI.lower().replace('discard_nz ${ccflag}.x', 'mov ${ccflag}.x, l(0)')))
        self.assertIsNone(efmi_mod.cutout(CUTOUT_INI.lower().replace('v1.xyxx', 'v2.xyxx')))

    def test_a_resource_s_color_space_sets_the_format_its_file_is_read_in(self):
        draw = 'ps-t17 = ResourceNew\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        sections = '\n[ResourceNew]\nfilename = Textures/new.dds\ncolor_space = sRGB\n'
        report = import_outfit.import_outfit(self.package.root, cloth_mod(self.root/'mod', draw, {'Textures/new.dds': dds(8, 8, 98)}, sections), self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/new.dds', meshes=[CLOTH], resource='_BaseMap')])
        *_, source, _, _ = self.staged(self.root/'out')
        [clone] = [d for d in source['draws'] if d['mesh'] == 'outfit:'+report['appearance']['id']+'/'+CLOTH]
        base = next(r for r in clone['resources'] if r['names'] == ['_BaseMap'])
        self.assertEqual((base['sha256'], base['texture']['rd_format_name']), (placed(dds(8, 8, 98), 'BC7_SRGB_BLOCK'), 'BC7_SRGB_BLOCK'))

    def test_rabbitfx_slots_place_by_the_semantics_its_shaders_read_them_as(self):
        draw = 'ps-t70 = ResourceD\nps-t71 = ResourceL\nps-t72 = ResourceN\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        sections = '\n[ResourceD]\nfilename = Textures/d.dds\n\n[ResourceL]\nfilename = Textures/l.dds\n\n[ResourceN]\nfilename = Textures/n.dds\n'
        files = {'Textures/d.dds': dds(8, 8, 99), 'Textures/l.dds': dds(8, 8, 98), 'Textures/n.dds': dds(8, 8, fourcc=b'ATI2')}
        hints = {'fixture': {'M_cloth': {'diffusemap': '_BaseMap', 'lightmap': '_MetallicGlossMap', 'normalmap': '_BumpMap'}}}
        with mock.patch.object(import_outfit, 'slot_hints', lambda character, *pack: hints.get(character, {})):
            report = import_outfit.import_outfit(self.package.root, cloth_mod(self.root/'mod', draw, files, sections), self.root/'out')
        self.assertEqual([(t['file'], t['resource']) for t in report['textures']],
                         [('Textures/d.dds', '_BaseMap'), ('Textures/l.dds', '_MetallicGlossMap'), ('Textures/n.dds', '_BumpMap')])

    def test_the_file_of_the_template_size_takes_a_contested_resource_and_the_other_is_left_unbound(self):
        other, sized = 'Textures/Components-0 t=0000aaaa BC7-Linear.dds', 'Textures/Components-0 t=1111bbbb BC7-Linear.dds'
        draw = CHECKED_DRAW
        mod = cloth_mod(self.root/'mod', draw, {other: dds(8, 8, 99), sized: dds(4, 4, 99, fill=9)}, this_sections('0000aaaa', '1111bbbb'))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file=other, meshes=[CLOTH], resource=None),
                                              dict(index=1, file=sized, meshes=[CLOTH], resource='_BaseMap')])
        self.assertIn('texture_unbound:'+other, report['warnings'])
        # Both of the template's size: the mod gives no way to tell which one the resource is.
        mod = cloth_mod(self.root/'both', draw, {other: dds(4, 4, 99, fill=8), sized: dds(4, 4, 99, fill=9)}, this_sections('0000aaaa', '1111bbbb'))
        with self.assertRaises(ValueError) as caught:import_outfit.import_outfit(self.package.root, mod, self.root/'out-both')
        self.assertEqual(str(caught.exception), f'texture_mismatch:1:{sized}: candidates {CLOTH}: _BaseMap (taken)')

    def test_of_the_shape_rule_candidates_the_one_of_the_file_size_is_taken(self):
        package = package_fixture(self.root/'outline', cloth_extra=[('_OutlineMask', 'BC7_UNORM_BLOCK', False, 9, 8)])
        draw = CHECKED_DRAW
        file = 'Textures/Components-0 t=1234abcd BC7-Linear.dds'
        report = import_outfit.import_outfit(package.root, cloth_mod(self.root/'mod', draw, {file: dds(8, 8, 98)}, this_sections('1234abcd')), self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file=file, meshes=[CLOTH], resource='_OutlineMask')])
        # _MetallicGlossMap and _ClearCoatMask are both of a 4x4 file's size.
        mod = cloth_mod(self.root/'small', draw, {file: dds(4, 4, 98, fill=3)}, this_sections('1234abcd'))
        with self.assertRaises(ValueError) as caught:import_outfit.import_outfit(package.root, mod, self.root/'out-small')
        self.assertEqual(str(caught.exception), f'texture_mismatch:0:{file}: candidates {CLOTH}: _ClearCoatMask, _MetallicGlossMap')

    def test_a_component_with_a_stale_hash_is_placed_by_its_own_index_buffer_then_by_its_positions(self):
        sections = '\n[Resource_IB]\ntype = Buffer\nformat = DXGI_FORMAT_R32_UINT\nstride = 4\nfilename = Meshes/IB.buf\n\n[ResourceNew]\nfilename = Textures/new.dds\n'
        mod = cloth_mod(self.root/'ib', 'ib = Resource_IB\nps-t17 = ResourceNew\ndrawindexed = 3, 0, 0', {'Textures/new.dds': dds(8, 8, 99)}, sections)
        (mod/'mod.ini').write_text((mod/'mod.ini').read_text().replace('hash = 40609654', 'hash = 0badc0de').replace(
            'match_index_count = 6', 'match_index_count = 3').replace('vb0 = Resource_Position\n', ''))
        (mod/'Meshes/IB.buf').write_bytes(struct.pack('<3I', 0, 1, 2))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out-ib')
        self.assertEqual((report['components'][0]['mesh'], report['components'][0]['matched_by']), (BODY, 'index_buffer'))
        self.assertIn('stale_hash:TextureOverride_EntryPoint_LOD0.40609654_6_0', report['warnings'])
        # O1 and its twin share three positions; O1 holds all four.
        draw = 'ps-t17 = ResourceNew\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        mod = cloth_mod(self.root/'vb0', draw, {'Textures/new.dds': dds(8, 8, 99)}, '\n[ResourceNew]\nfilename = Textures/new.dds\n')
        (mod/'mod.ini').write_text((mod/'mod.ini').read_text().replace('hash = 40609654', 'hash = 0badc0de'))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        row = report['components'][0]
        self.assertEqual((row['mesh'], row['matched_by'], row['geometry'], row['action']), (CLOTH, 'positions', 'unmodified', 'textures'))
        self.assertEqual(report['textures'][0]['resource'], '_BaseMap')
        self.assertIn('stale_hash:TextureOverride_EntryPoint_LOD0.40609654_6_0', report['warnings'])

    def test_the_level_of_a_section_is_its_index_count_not_its_name(self):
        sections = '''
[TextureOverride_Component0_LOD0]
hash = 0badc0de
match_index_count = 9
$\\EFMIv1\\component_id = 0
run = CommandList_Draw

[TextureOverride_Component0]
hash = 0badf00d
match_index_count = 3
$\\EFMIv1\\component_id = 0
run = CommandList_Draw

[ResourceNew]
filename = Textures/new.dds
'''
        mod = cloth_mod(self.root/'mod', 'ps-t17 = ResourceNew\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE', {'Textures/new.dds': dds(8, 8, 99)}, sections)
        (mod/'mod.ini').write_text((mod/'mod.ini').read_text().replace('[TextureOverride_EntryPoint_LOD0.40609654_6_0]', '[TextureOverride_EntryPoint_LOD1_Component0]'))
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual([(r['section'], r['action']) for r in report['components']],
                         [('TextureOverride_EntryPoint_LOD1_Component0', 'textures'), ('TextureOverride_Component0_LOD0', 'skipped_lod'),
                          ('TextureOverride_Component0', 'skipped_lod')])

    def test_a_mod_with_no_hash_and_no_position_of_the_character_is_not_this_character(self):
        mod = cloth_mod(self.root/'mod', 'drawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE', {})
        (mod/'mod.ini').write_text((mod/'mod.ini').read_text().replace('hash = 40609654', 'hash = 12345678'))
        (mod/'Meshes/Position.buf').write_bytes(b''.join(struct.pack('<3fI', 7, 7, i, 0) for i in range(4)))
        self.assertEqual(self.code(mod), 'not_this_character')

    def test_an_external_namespace_texture_is_placed_by_the_ib_hash_in_its_file_name(self):
        draw = 'Resource\\RabbitFx\\Diffuse = ref ResourceDiffuse\nResource\\RabbitFx\\NormalMap = ref ResourceStray\n' \
               'drawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        sections = '\n[ResourceDiffuse]\nfilename = Textures/40609654-6-0-DiffuseMap.dds\n\n[ResourceStray]\nfilename = Textures/0badc0de-3-0-NormalMap.dds\n'
        mod = cloth_mod(self.root/'mod', draw, {'Textures/40609654-6-0-DiffuseMap.dds': dds(8, 8, 99),
                                                'Textures/0badc0de-3-0-NormalMap.dds': dds(4, 4, fourcc=b'ATI2')}, sections)
        report = import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(report['textures'], [dict(index=0, file='Textures/40609654-6-0-DiffuseMap.dds', meshes=[CLOTH], resource='_BaseMap')])
        self.assertIn('external_namespace:Textures/0badc0de-3-0-NormalMap.dds', report['warnings'])

    def test_a_mod_that_only_hides_is_nothing_to_import(self):
        draw = 'Resource\\RabbitFx\\Diffuse = ref ResourceOther\ndrawindexedinstanced = 6,INSTANCE_COUNT,0,0,FIRST_INSTANCE'
        sections = '\n[ResourceOther]\nfilename = Textures/other.dds\n\n[TextureOverrideHideFace]\nhash = 6504de68\nhandling = skip\n'
        mod = cloth_mod(self.root/'mod', draw, {'Textures/other.dds': dds(8, 8, 99)}, sections)
        with self.assertRaises(ValueError) as caught:import_outfit.import_outfit(self.package.root, mod, self.root/'out')
        self.assertEqual(str(caught.exception), f'nothing_to_import:只隐藏了组件 {BODY}，贴图都没套上')
        self.assertFalse((self.root/'out').exists())

    def test_the_slot_table_keys_by_program_and_semantics_by_shader_family(self):
        source = {'draws': [dict(mesh='a', material='Ma', stages=[dict(source_spirv='p/CharacterNPR/e1-slot1.spv')]),
                            dict(mesh='b', material='Mb', stages=[dict(source_spirv='p/CharacterNPR/e2-slot1.spv')]), dict(mesh='c', material='Mc')]}
        self.assertNotEqual(import_outfit.program(source, 'a'), import_outfit.program(source, 'b'))
        self.assertEqual([import_outfit.program(source, m, family=True) for m in 'abc'], [('CharacterNPR',), ('CharacterNPR',), ('Mc',)])

    def test_output_rules(self):
        mapping = write_map(self.root/'map.json', textures={'1': '_ClearCoatMask'})
        mod = si_mod(self.root/'si')
        import_outfit.import_outfit(self.package.root, mod, self.root/'out', mapping=mapping)
        with self.assertRaisesRegex(ValueError, 'output_already_exists'):import_outfit.import_outfit(self.package.root, mod, self.root/'out', mapping=mapping)
        with self.assertRaisesRegex(ValueError, 'output_inside_input_package'):
            import_outfit.import_outfit(self.package.root, mod, self.package.root/'new', mapping=mapping)
        self.assertEqual(Package(self.package.root).version, '1.0.0')

    def test_progress_reports_read_compose_and_write(self):
        calls = []
        import_outfit.import_outfit(self.package.root, si_mod(self.root/'si'), self.root/'out', mapping=write_map(self.root/'map.json', textures={'1': '_MetallicGlossMap'}),
                                    progress=lambda stage, fraction: calls.append((stage, fraction)))
        self.assertEqual(calls, [('read', 0), ('read', 1), ('compose', 0), ('compose', 1), ('write', 0), ('write', 1)])

    def test_the_inventories_equal_a_full_rehash(self):
        self.si_import(textures={'1': '_MetallicGlossMap'})
        out = self.root/'out'; runtime = out/'runtime'; definition = read_json(out/'character.json')
        files = [p for p in sorted(out.rglob('*')) if p.is_file() and p != out/'character.json']
        self.assertEqual(definition['inventory'], [import_outfit.ref(p, out) for p in files])
        native_path = out/definition['components']['render']['native_bundle']['file']
        self.assertEqual([{k: x[k] for k in ('file', 'sha256', 'byte_count')} for x in read_json(native_path)['files']],
                         [import_outfit.ref(p, runtime) for p in files if p.is_relative_to(runtime) and p != native_path])
        # Both kinds of file are there: ones still as cloned and ones the import wrote.
        source = [self.package.root/p.relative_to(out) for p in files]
        cloned = [s.is_file() and s.stat().st_mtime_ns == p.stat().st_mtime_ns for s, p in zip(source, files)]
        self.assertTrue(any(cloned) and not all(cloned))

    def test_main_prints_the_receipt(self):
        mapping = write_map(self.root/'map.json', textures={'1': '_ClearCoatMask'})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            import_outfit.main(['--package', str(self.package.root), '--source', str(si_mod(self.root/'si')), '--output', str(self.root/'out'),
                                '--name', '水墨', '--map', str(mapping)])
        receipt = json.loads(out.getvalue())
        self.assertEqual((receipt['schema'], receipt['appearance']['name']), ('endfield-outfit-import/v1', '水墨'))

    def test_region_hash_is_crc32c_of_the_template_index_bytes(self):
        self.assertEqual('%08x' % import_outfit.crc32c(b'123456789'), 'e3069283')
        for indices, expected in (([0, 1, 2], O2_SUB0), ([2, 1, 3], O2_SUB1), ([0, 1, 2, 2, 1, 3], O1_HASH)):
            self.assertEqual('%08x' % import_outfit.crc32c(struct.pack(f'<{len(indices)}H', *indices)), expected)
        self.assertEqual('%08x' % import_outfit.crc32c(struct.pack('<3I', 0, 1, 2)), 'dd3bebfb')

    def test_crc32c_known_vector(self):
        self.assertEqual(import_outfit.crc32c(b'123456789'), 0xE3069283)

    def test_crc32c_equals_the_bytewise_reference(self):
        def reference(data, crc=0):
            crc ^= 0xFFFFFFFF
            for b in data:
                crc ^= b
                for _ in range(8):crc = (crc >> 1) ^ (0x82F63B78 if crc & 1 else 0)
            return crc ^ 0xFFFFFFFF
        rng = __import__('random').Random(7)
        lanes = import_outfit.CRC32C_LANES*import_outfit.CRC32C_LANE_MIN
        for n in (0, 1, 7, 8, 4095, 4096, 4097, lanes-1, lanes, lanes+1, lanes*3+5, (1 << 20)+3):
            data = rng.randbytes(n)
            for seed in (0, 0x12345678, 0xFFFFFFFF):
                with self.subTest(n=n, seed=seed):
                    self.assertEqual(import_outfit.crc32c(data, seed), reference(data, seed))
                    if n < lanes*3:self.assertEqual(efmi_geometry.crc32c(data, seed), reference(data, seed))

    def test_verify_hashes_every_file_it_is_not_vouched_for(self):
        self.si_import(textures={'1': '_MetallicGlossMap'}); runtime = self.root/'out/runtime'
        files = read_json(runtime/'bundle.json')['files']; target = files[0]['file']
        raw = bytearray((runtime/target).read_bytes()); raw[0] ^= 1; (runtime/target).write_bytes(raw)
        known = {f['file']: f['sha256'] for f in files if f['file'] != target}
        with self.assertRaisesRegex(native_bundle.BundleError, 'packaged SHA/length mismatch: '+target):native_bundle.verify(runtime, known)

    def test_verify_rejects_a_vouched_path_outside_the_inventory(self):
        self.si_import(textures={'1': '_MetallicGlossMap'}); runtime = self.root/'out/runtime'
        with self.assertRaisesRegex(native_bundle.BundleError, 'vouched file is not in the inventory: absent.bin'):
            native_bundle.verify(runtime, {'absent.bin': '0'*64})

    def test_import_vouches_only_for_files_still_as_cloned(self):
        calls, original = [], native_bundle.verify
        def verify(root, known=None, required=None):
            calls.append((Path(root), dict(known or {}))); return original(root, known, required)
        with mock.patch.object(native_bundle, 'verify', verify):self.si_import(textures={'1': '_MetallicGlossMap'})
        (root, known), = calls
        listed = {f['file']: f['sha256'] for f in read_json(self.root/'out/runtime/bundle.json')['files']}
        self.assertTrue(known)
        self.assertLess(len(known), len(listed))
        for rel, sha in known.items():
            self.assertEqual(listed[rel], sha)
            self.assertEqual(self.package.inventory['runtime/'+rel]['sha256'], sha)
            self.assertEqual((self.root/'out/runtime'/rel).stat().st_mtime_ns, (self.package.root/'runtime'/rel).stat().st_mtime_ns)

    def test_module_stays_content_safe(self):
        text = (CHARACTERS/'agentic_complex_build/import_outfit.py').read_text()
        for word in ('sys.path', '__file__', 'presentation_candidate'):self.assertNotIn(word, text)
        self.assertEqual(import_outfit.LAYOUT['schema'], 'endfield-efmi-layout/v1')


class VulkanOutfitDropTests(unittest.TestCase):
    def test_drop_renumbers_the_draws_addresses_and_actor_records_left(self):
        E = package_format.ENUMS; K, A = E['DrawKind'], E['ActorKind']
        tables = {t: [] for t in package_format.TABLES}; tables['strings'] = bytearray(b'\0')
        pkg = vulkan_outfit.Table.__new__(vulkan_outfit.Table); pkg.t, pkg.string_index = tables, {'': 0}
        meshes = ['body', 'outfit:x/body', 'outfit:y/body']
        # Source draw i draws manifest draw i, auxiliary draw j geometry entry j; each binds its own address.
        for kind in (K['source'], K['auxiliary']):
            for i, m in enumerate(meshes):
                a = pkg.add('dynamic_addresses', dict(draw_kind=kind, draw_index=i, mesh=pkg.string(m)))
                b = pkg.add('bindings', dict(source=E['BindingSource']['dynamic'], index=a))
                pkg.add('draws', dict(kind=kind, mesh=pkg.string(m), source_draw=i if kind == K['source'] else -1, first_binding=b, binding_count=1))
        pkg.add('passes', dict(name=pkg.string('p'), first_draw=0, draw_count=6))
        for i, look in enumerate(['default', 'x', 'y']):pkg.add('actors', dict(kind=A['appearance'], name=pkg.string(look), index=i))
        for i, m in enumerate(meshes):
            pkg.add('actors', dict(kind=A['mesh'], name=pkg.string(m), index=i, first=len(tables['actors'])+1, count=1))
            pkg.add('actors', dict(kind=A['bone'], parent=i, node=i))
        _, t = vulkan_outfit.read_table(vulkan_outfit.drop(vulkan_outfit.write_table({}, tables), 'x', [1], {'p': meshes}))
        def text(o):return t['strings'][o:t['strings'].index(b'\0', o)].decode()
        def address(d):return t['dynamic_addresses'][t['bindings'][d['first_binding']]['index']]
        self.assertEqual([(d['kind'], text(d['mesh']), d['source_draw'], address(d)['draw_index'], text(address(d)['mesh'])) for d in t['draws']],
                         [(K['source'], 'body', 0, 0, 'body'), (K['source'], 'outfit:y/body', 1, 1, 'outfit:y/body'),
                          (K['auxiliary'], 'body', -1, 0, 'body'), (K['auxiliary'], 'outfit:y/body', -1, 1, 'outfit:y/body')])
        self.assertEqual((t['passes'][0]['draw_count'], len(t['dynamic_addresses']), len(t['bindings'])), (4, 4, 4))
        looks = [(text(r['name']), r['index']) for r in t['actors'] if r['kind'] == A['appearance']]
        self.assertEqual(looks, [('default', 0), ('y', 1)])
        mesh = [(text(r['name']), r['index'], t['actors'][r['first']]['parent']) for r in t['actors'] if r['kind'] == A['mesh']]
        self.assertEqual(mesh, [('body', 0, 0), ('outfit:y/body', 1, 1)])
        self.assertEqual([r['node'] for r in t['actors'] if r['kind'] == A['bone']], [0, 2])


if __name__ == '__main__':
    unittest.main()
