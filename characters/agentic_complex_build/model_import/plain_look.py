"""The plain look of a model: the documents a renderer draws it from, with the renderer's own programs `plain_*` and a light of its own,
so that no other character is needed for them. The frame's targets, passes and blocks have the names the renderer knows them by, and its
documents those the Windows one opens."""
import numpy as np

from . import cutout, kit
from .build import capsules, held, smooth_normals
from .parts import base_color, lit, settled
from .skeleton import RIG

FOLDER = 'plain/'
SOURCE, GRAPH = 'source/manifest.json', 'graph/frame-graph.json'
# What a kind of part takes of the shade: a drawn face has its shades painted, and eyes none.
SHADE = {'face': .5, 'eyes': 0., 'brow': 0., 'overlay': 0.}
UNLINED = ('eyes', 'brow', 'overlay')
# The outline's width as a share of her height.
LINE = .0009
# A see-through material is solid where its alpha is at least this, or what lies behind her would show through hair and cloth.
SOLID = .94
# The light: degrees above and beside the camera's own way.
TOWARD = 24., -28.
SIZE = 1080, 1560
ATLAS = 1024
# How many spheres bound her shadow.
SPHERES = 48
GREATER, GREATER_EQUAL, ALWAYS = 5., 7., 8.
BOTH_SIDES, INSIDE, OUTSIDE = 0., 1., 2.
# What a draw leaves of the colour under it: nothing, or what its alpha does not cover.
OPAQUE, OVER = 0., 10.
# What a program reads, as the renderer's plain_character.hlsl binds it: (category, binding, name, bytes).
READS = {'transform': ('ubos', 0, '_TransformVariables', 1312), 'global': ('ubos', 1, 'ShaderVariablesGlobal', 3328),
         'instance': ('ubos', 2, 'UnityInstancing_SRP_UnityPerDraw', 256), 'skins': ('ssbos', 3, '_VertexSkinMatrices', None),
         'material': ('ubos', 4, 'PlainMaterial', 16), 'lights': ('ubos', 5, '_LightDataBuffer', 32864),
         'caster': ('ubos', 6, 'ShadowVertexBuffer', 64), 'color': ('separate_images', 7, '_BaseMap', None), 'wrapped': ('separate_samplers', 8, 'wrapped', None),
         'scene': ('separate_images', 9, 'scene', None)}
# Entry of the shader -> (stage, what it reads, the vertex streams it takes).
PLACED = 'transform', 'global', 'instance', 'skins'
SURFACE = 'material', 'color', 'wrapped'
PROGRAMS = {'plain_vertex': (0, PLACED, (0, 1, 2, 3, 4)), 'plain_outline_vertex': (0, (*PLACED, 'material'), (0, 2, 3, 4, 5)),
            'plain_shadow_vertex': (0, ('caster', 'instance', 'skins'), (0, 2, 3, 4)), 'plain_shadow': (1, SURFACE, ()), 'plain_depth': (1, SURFACE, ()),
            'plain_color': (1, (*SURFACE, 'global', 'lights'), ()), 'plain_outline': (1, (*SURFACE, 'lights'), ()), 'plain_blend': (1, (*SURFACE, 'global', 'lights'), ()),
            'fullscreen_vertex': (0, (), ()), 'plain_straight': (1, ('scene',), ()), 'plain_post': (1, ('scene',), ())}
# (Unity's channel, components, format, name) by location; only the outline reads the last.
STREAMS = [(0, 3, 'R32G32B32_SFLOAT', 'position'), (1, 3, 'R32G32B32_SFLOAT', 'normal'), (4, 2, 'R32G32_SFLOAT', 'uv'), (12, 4, 'R32G32B32A32_SFLOAT', 'weights'),
           (13, 4, 'R32G32B32A32_UINT', 'bones'), (6, 3, 'R32G32B32_SFLOAT', 'outward')]
VERTEX_BUFFER = 16


def bound(read):
    category, binding, name, size = READS[read]; return dict(category=category, set=0, binding=binding, name=name, **(dict(block_size=size) if size else {}))


def stages(*entries):return [dict(stage=PROGRAMS[e][0], program=e, bindings=[bound(r) for r in PROGRAMS[e][1]]) for e in entries]


def programs():
    """The program list; a row without a library is the renderer's own."""
    return dict(programs=[dict(program=e, stage=stage, entry_point=e, bindings=[dict(category=READS[r][0], set=0, binding=READS[r][1], metal_index=READS[r][1]) for r in reads],
                               **(dict(vertex_inputs=[dict(location=i, metal_buffer_index=VERTEX_BUFFER+i) for i in streams]) if streams else {}))
                          for e, (stage, reads, streams) in PROGRAMS.items()])


def spirv(stage, program):
    """vulkan_frame's `spirv` of the same programs, for its `rebuild`."""
    _, reads, streams = PROGRAMS[program]; bindings = {}
    for category, binding, _, size in (READS[r] for r in reads):
        kind = dict(ubos='cb', ssbos='structured', separate_images='tex2d', separate_samplers='sampler')[category]
        bindings['%s:0:%d' % (category, binding)] = dict(category=category, set=0, binding=binding, kind=kind, stride=16 if kind == 'structured' else 0, block_bytes=size or 0)
    return None, dict(name=program, entry=program, bindings=bindings, inputs={i: ('uvec' if STREAMS[i][2].endswith('UINT') else 'vec')+str(STREAMS[i][1]) for i in streams})


def state(culling, test=ALWAYS, writes=False, over=OPAQUE):
    keep = dict(comp=ALWAYS, fail=0., zFail=0.); keep['pass'] = 0.
    return dict(fields=dict(zTest=test, zWrite=float(writes), zClip=1., culling=culling, stencilRef=0., stencilReadMask=255., stencilWriteMask=0., offsetFactor=0., offsetUnits=0., alphaToMask=0.),
                stencil=dict(stencilOp=keep, stencilOpFront=keep, stencilOpBack=keep),
                blend={'rtBlend%d' % k: dict(srcBlend=1., destBlend=over, srcBlendAlpha=1., destBlendAlpha=over, blendOp=0., blendOpAlpha=0., colMask=15.) for k in range(2)})


def layers(material):
    """((height, width, 4) pixels 0 to 255 in the file's own colours, the alpha that is solid, whether some of it is see-through, whether some is solid)."""
    color = base_color(material); clear = np.full(color.shape[:2], 255, np.float32)
    if material.alpha == 'mask' and (holes := cutout.alpha(material)) is not None:
        return np.dstack((cutout.filled(color, holes >= cutout.HALF), holes)), .5, False, True
    if material.alpha == 'blend':
        clear = clear if material.color is None else material.color[..., 3].astype(np.float32); clear = clear*float(material.factor[3])
        if (thin := clear < 255*SOLID).any():return np.dstack((cutout.filled(color, clear > 0), clear)), SOLID, True, not thin.all()
    return np.dstack((color, np.full(color.shape[:2], 255, np.float32))), 0., False, True


def part_mesh(part, model, fit, carried, smooth):
    """(its streams by location, its indices, the rig nodes of its bones, in order, the model's vertex, counted through its meshes, at each of its own), in the
    rig's axes. carried: each mesh's (rig nodes, weights)."""
    nodes = np.unique(np.concatenate([carried[i][0][np.unique(model.meshes[i].triangles[mask])].ravel() for i, mask, _ in part.pieces])); rows, faces, vertices, count = [], [], [], 0
    first = np.cumsum([0, *(len(m.positions) for m in model.meshes)])
    for index, mask, _ in part.pieces:
        mesh = model.meshes[index]; used, local = np.unique(mesh.triangles[mask], return_inverse=True)
        rows.append((fit.placed(mesh)[used], mesh.normals[used]@RIG, mesh.uvs[used]*[1, -1]+[0, 1], carried[index][1][used], np.searchsorted(nodes, carried[index][0][used]), smooth[index][used]@RIG))
        # The rig's axes are the model's in a mirror.
        faces.append(local.reshape(-1, 3)[:, ::-1]+count); vertices.append(first[index]+used); count += len(used)
    return [np.concatenate(c) for c in zip(*rows)], np.concatenate(faces), nodes, np.concatenate(vertices)


def spheres(model, fit, carried):
    """The largest of the balls round what each rig node holds of her."""
    points = {}
    for mesh, (nodes, weights) in zip(model.meshes, carried):
        if not any(mesh is m for m in fit.wardrobe):continue
        most = np.take_along_axis(nodes, weights.argmax(1)[:, None], 1)[:, 0]; place = fit.placed(mesh)
        for n in np.unique(most):points.setdefault(int(n), []).append(place[most == n])
    out = []
    for n, p in points.items():
        p = np.concatenate(p); middle = (p.min(0)+p.max(0))/2; out.append((float(np.linalg.norm(p-middle, axis=1).max()), n, np.linalg.solve(fit.bind[n], np.append(middle, 1))[:3].tolist()))
    # Paths are from the model's node: the rig's first, or the one under it where that is no bone.
    top = next(n['path'] for n in fit.rest if n['source_id'])+'/'
    return [dict(index=k, source_transform_id=fit.rest[n]['source_id'], source_transform_path=fit.rest[n]['path'].removeprefix(top), radius=r, local_offset=dict(zip('xyz', at)))
            for k, (r, n, at) in enumerate(sorted(out, key=lambda s: (-s[0], s[1]))[:SPHERES])]


def light(write, character):
    """The light's documents; returns the first one's name. The camera carries the light, which is white."""
    white = dict(zip('rgba', (1., 1, 1, 1))); page = 'plain'
    write(FOLDER+'light/surroundings.json', dict(default_sh_rgb_xyzw=[[0.]*4]*3))
    write(FOLDER+'light/environment.json', dict(character_volume=dict(parameters={})))
    write(FOLDER+'light/lights.json', {'character': character, 'volume_'+page: dict(charLightVolumeData={
        'charMainLightMode': dict(override=1, value=1), 'charCameraFollowMainLightBias': dict(override=1, value=dict(zip('xy', TOWARD))), **{k: dict(override=1, value=white) for k in ('charMainLightOverrideColor', 'charShadowTintColor', 'charSkinShadowTintColor')}})})
    write(FOLDER+'light/light.json', dict(sphere_source=dict(file=FOLDER+'light/spheres.json'), shadow=dict(sample_mode=0, shader_bias=1., normal_bias=1.), desktop=dict(key_intensity=1., exposure=1.),
                                          environment=dict(file=FOLDER+'light/surroundings.json', diffuse_multiplier=0., specular_multiplier=0.),
                                          charinfo=dict(page=page, lights=dict(file=FOLDER+'light/lights.json'), environment=dict(file=FOLDER+'light/environment.json'))))
    return FOLDER+'light/light.json'


def frame(solid, lines, blended, casters):
    """The frame graph: her shadow's map, depth and motion, the picture, its colours and its sRGB. The numbers are of the source's draws."""
    width, height = SIZE
    def cleared(target, clear):return dict(target=target, load='clear', store='store', clear=clear)
    def kept(target):return dict(target=target, load='load', store='store')
    def step(id, colors, kind='render', front='counterClockwise', **more):return dict(dict(id=id, phase=id, kind=kind, colors=colors, reads=[], draws=[], front_facing=front), **more)
    def whole(id, program, read, target):return step(id, [cleared(target, [0, 0, 0, 0])], reads=[read], front='clockwise', texture_bindings={'separate_images:0:%d' % READS['scene'][1]: read},
                                                     fullscreen=[dict(vertex_adapter='unity-fullscreen-metal', stages=stages('fullscreen_vertex', program), native_state=state(BOTH_SIDES),
                                                                      resources=[dict(category='separate_images', set=0, binding=READS['scene'][1], names=['scene'])])])
    targets = [('layers', 2, 'rgba16Float'), ('hdr', 2, 'rgba16Float'), ('unused', 2, 'r8Unorm'), ('motion', 2, 'rgba16Float'), ('depth', 2, 'depth32Float_stencil8'), ('camera-depth', 2, 'r32Float'), ('l1', 1, 'rgba16Float')]
    return dict(width=2*width, height=2*height, output='l1', textures=[], semantic_textures={}, sampler_overrides={},
                targets=[*(dict(id=i, width=k*width, height=k*height, format=f) for i, k, f in targets),
                         *(dict(id=i, width=ATLAS, height=ATLAS, format=f) for i, f in (('atlas-depth', 'depth32Float'), ('atlas-raw', 'r32Float')))],
                passes=[step('character-atlas', [], depth=cleared('atlas-depth', [0]), geometry=casters, viewport=[0, 0, ATLAS, ATLAS]),
                        step('atlas-depth-copy', [cleared('atlas-raw', [0, 0, 0, 0])], 'depth_copy', reads=['atlas-depth']),
                        # A dance's stage draws its motion in the second of these.
                        step('pre-gbuffer', [cleared('unused', [0, 0, 0, 0]), cleared('motion', [.5, .5, 0, 0])], draws=solid, depth=cleared('depth', [0]), stencil=cleared('depth', [0])),
                        # The players read it as they show the picture.
                        step('depth-copy', [cleared('camera-depth', [0, 0, 0, 0])], 'depth_copy', reads=['depth']),
                        step('forward', [cleared('layers', [0, 0, 0, 0])], draws=[*(i+1 for i in solid), *lines, *blended], depth=kept('depth'), stencil=kept('depth')),
                        whole('straight', 'plain_straight', 'layers', 'hdr'), whole('uber-post', 'plain_post', 'hdr', 'l1')])


def write(work, model, fit, chosen, faces, conditions):
    """Write the documents of the plain look into the package copy `work` and its meshes into its palette; returns the bundle's references to them;
    work.source has its draws then, work.vertices part_mesh()'s of each mesh and work.segments what only some values of its switches draw. chosen: kit.parts()'s Parts; faces: mesh index -> (rig nodes, weights) of the meshes the face bones move;
    conditions: material -> its settings' values, all 0 at first."""
    smooth = smooth_normals(model); carried = [held(*faces[i] if i in faces else fit.bound(m)) for i, m in enumerate(model.meshes)]; made = {}
    top = max(float(fit.placed(model.meshes[i])[np.unique(model.meshes[i].triangles[mask]), 1].max()) for p in chosen if all(0 in v for v in conditions.get(p.material, {}).values()) for i, mask, _ in p.pieces); draws, casters, solid, lines, blended = [], [], [], [], []; work.palette['meshes'] = []; work.vertices, work.segments = {}, []
    def put(raw, name):
        if raw not in made:made[raw] = work.put(raw, FOLDER+name)
        return made[raw]
    def zeros(read):return put(bytes(READS[read][3]), READS[read][2]+'.bin')
    place = put(np.eye(4, dtype='<f4').tobytes()+bytes(READS['instance'][3]-64), 'place.bin')
    materials = [lit(m) if m.emission_factor.any() else m for m in settled(model)]
    for part in chosen:
        material = materials[part.material]; pixels, cutoff, thin, whole = layers(material); streams, indices, nodes, vertices = part_mesh(part, model, fit, carried, smooth)
        name = 'plain/'+part.name; work.vertices[name] = vertices; folder = 'meshes/'+part.name+'/'; count = len(streams[0]); kind = part.kind; lined = whole and material.outlined and kind not in UNLINED
        work.palette['meshes'].append(dict(mesh=name, bones=[dict(source_transform_id=fit.rest[n]['source_id'], bindpose_row_major=np.linalg.inv(fit.bind[n]).ravel().tolist()) for n in nodes]))
        attributes = [dict(put(s.astype('<u4' if f.endswith('UINT') else '<f4').tobytes(), folder+label+'.bin'), location=i, source_channel=channel, format=f, stride=4*size)
                      for i, (s, (channel, size, f, label)) in enumerate(zip(streams, STREAMS if lined else STREAMS[:-1]))]
        blob = kit.texture(pixels, True, 3 if cutoff == .5 else None)
        color = dict(put(blob.data, 'textures/'+part.name+'.tex'), texture=dict(name=part.name, dimension='2D', width=blob.width, height=blob.height, depth=1, mip_count=len(blob.mips), rd_format_name=blob.rd_format_name, mips=blob.mips))
        settings = put(np.array([cutoff, SHADE.get(kind, 1.), LINE*top, 0], '<f4').tobytes(), 'materials/'+part.name+'.bin'); index = put(indices.astype('<u4').tobytes(), folder+'indices.bin')
        if when := conditions.get(part.material):work.segments.append(dict(mesh=name, indices=index['file'], first=0, count=int(indices.size), visible_when=when))
        own = {'instance': place, 'skins': put(bytes(48+96*len(nodes)), 'skins%d.bin' % len(nodes)), 'material': settings, 'color': color}
        two = BOTH_SIDES if material.two_sided else OUTSIDE
        def draw(step, entries, culling, test, writes, over=OPAQUE):
            reads = dict.fromkeys(r for e in entries for r in PROGRAMS[e][1])
            return dict(mesh=name, material=material.name, pass_name=step, queue=2000, vertex_count=count, index_count=indices.size, index_component_bytes=4, native_state=state(culling, test, writes, over),
                        stages=stages(*entries), indices=index, attributes=attributes, source_sampler_carriers=[dict(stage=1, sampler_name='wrapped', filter='Trilinear', wrap='Repeat')],
                        resources=[dict(category=READS[r][0], set=0, binding=READS[r][1], names=[READS[r][2]], **(own.get(r) or zeros(r) if r != 'wrapped' else {})) for r in reads])
        def add(into, *row):into.append(len(draws)); draws.append(draw(*row))
        if whole:
            add(solid, 'PlainDepth', ('plain_vertex', 'plain_depth'), two, GREATER_EQUAL, True); draws.append(draw('PlainColor', ('plain_vertex', 'plain_color'), two, GREATER_EQUAL, True))
            casters.append(draw('PlainShadow', ('plain_shadow_vertex', 'plain_shadow'), BOTH_SIDES, GREATER_EQUAL, True))
            if lined:add(lines, 'PlainOutline', ('plain_outline_vertex', 'plain_outline'), INSIDE, GREATER_EQUAL, True)
        # What is solid of it stands at the same depth.
        if thin:add(blended, 'PlainBlend', ('plain_vertex', 'plain_blend'), two, GREATER, False, OVER)
    # The Mac's renderer takes the caster's block from a draw, which one that is nowhere solid leaves empty.
    if not casters:casters.append(draw('PlainShadow', ('plain_shadow_vertex', 'plain_shadow'), BOTH_SIDES, GREATER_EQUAL, True))
    order = {'plain/'+p.name: (model.materials[p.material].order, k) for k, p in enumerate(chosen)}; blended.sort(key=lambda i: order[draws[i]['mesh']])
    work.source = dict(draws=draws); camera = dict(follow=[0, top/2, 0], look_at=[0, top/2, 0], distance=2.35*top, vertical_fov=27., pitch=0., y_axis_value=1.5, reference_aspect=16/9, near=.1, far=100.)
    for name, doc in ((SOURCE, work.source), (FOLDER+'programs.json', programs()), (GRAPH, frame(solid, lines, blended, casters)), (FOLDER+'camera.json', dict(camera=dict(show_cam=camera)))):work.write(name, doc)
    lighting = light(work.write, work.pack['id']); work.write(FOLDER+'light/spheres.json', dict(spheres=spheres(model, fit, carried), capsules=capsules(fit)))
    work.pack['render'] = dict(manifest=dict(file=SOURCE), config=dict(file=FOLDER+'camera.json'))
    return dict(source=dict(file=SOURCE), graph=dict(file=GRAPH), library_ssaa1=dict(file=FOLDER+'programs.json'), lighting=dict(file=lighting))
