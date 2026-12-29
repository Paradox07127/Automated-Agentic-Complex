"""Draw a part of a mod as the game material it names. A package holds only the shader programs of its character's own materials, so the
part takes the nearest of those, with the named material's constants and with what else the program does turned off."""
import copy
from dataclasses import dataclass
import functools
import json
from pathlib import Path
import struct

from . import outfit_compose
from .model_import.cutout import testable

HERE = Path(__file__).resolve().parent
FILE = 'game-materials.json'
BLOCK = 'UnityPerMaterial'
BLEND, CLIP = '_ALPHABLEND_ON', '_ALPHATEST_ON'
BLEND_FACTORS = {'srcBlend': '_SrcBlend', 'destBlend': '_DstBlend', 'srcBlendAlpha': '_AlphaSrcBlend', 'destBlendAlpha': '_AlphaDstBlend'}
# The passes whose culling is the material's `_Cull`.
CULLED = ('ForwardLit', 'PreGBuffer')
WHITE, BLACK = (outfit_compose.TextureBlob(bytes([v])*64, 4, 4, 'R8G8B8A8_UNORM', [dict(level=0, width=4, height=4, offset=0, size=64)]) for v in (255, 0))
# Keyword -> the constants and textures under which a program compiled with it draws as one without.
OFF = {'_EMISSION': ({'_EmissionColor': [0.]*4}, {'_EmissionMap': BLACK}),
       '_PARALLAX_MAP': ({'_ParallaxMarchNum': [0.], '_ParallaxScale': [0.], '_ParallaxUseNormal': [0.], '_ParallaxColor': [0.]*4}, {'_ParallaxTex': BLACK}),
       # The direction is the lobe's anisotropy: at 0 the main lobe is the plain one.
       '_ANISOTROPY_SPECULAR_ON': ({'_AnisotropyDirectionMain': [0.], '_AnisotropyDirectionAdditional': [0.], '_AnisotropyOffsetAdditional': [0.],
                                    '_AnisotropyIntensityMultiplier': [1.], '_AnisotropyColorAdditional': [0.]*4}, {}),
       '_CLEARCOAT': ({}, {'_ClearCoatMask': BLACK}),
       '_OUTLINE_MASK': ({}, {'_OutlineMask': WHITE}),
       CLIP: ({'_AlphaClipThreshold': [0.]}, {})}


@functools.cache
def table():
    """The game's character materials; without materials where the build ships none."""
    path, root = HERE/FILE, HERE.parents[1]
    # A checkout has the table where its release profile names it.
    if not path.is_file() and (profile := root/'private/release/release.json').is_file():path = root/json.loads(profile.read_bytes()).get('game_materials', FILE)
    return json.loads(path.read_bytes()) if path.is_file() else dict(shaders={}, layouts=[], materials={})


@dataclass
class Look:
    # The template mesh and those of its materials whose draws draw the part.
    mesh: str
    materials: frozenset
    # The passes the material does not draw.
    without: frozenset = frozenset()
    # Shader property -> its value; None leaves the template's constants and state.
    values: dict | None = None
    # Whether it blends by its own factors, not the template's.
    blended: bool = False
    # The alpha under which a pixel is dropped, for a program without the test; None drops none.
    clip: float | None = None
    # Texture slot -> TextureBlob, of the slots the mod leaves.
    textures: dict | None = None
    # Whether something of the material is missing.
    partial: bool = False


def drawn(source, graph):
    scheduled = {i for p in graph['passes'] for i in p.get('draws', [])}
    return [d for i, d in enumerate(source['draws']) if i in scheduled and d['pass_name'] == 'ForwardLit' and not d['mesh'].startswith('outfit:')]


def beside(source, mesh, material):
    """The materials that draw the same indices of `mesh` as `material`: hair and the see-through layer over it."""
    blocks = {d['indices']['file'] for d in source['draws'] if d['mesh'] == mesh and d['material'] == material}
    return frozenset(d['material'] for d in source['draws'] if d['mesh'] == mesh and d['indices']['file'] in blocks)


def in_slot(source, mesh, slot):
    """The materials that draw submesh `slot` of `mesh`; those of the last submesh past it."""
    blocks = list(dict.fromkeys(d['indices']['file'] for d in source['draws'] if d['mesh'] == mesh))
    return frozenset(d['material'] for d in source['draws'] if d['mesh'] == mesh and d['indices']['file'] == blocks[min(slot, len(blocks)-1)])


def fitting(source, graph, mesh):
    """The (mesh, material) pairs whose every scheduled draw reads only vertex channels that `mesh` holds, in its layout."""
    def layout(d):return {(a['source_channel'], a['format'], a['stride']) for a in d['attributes']}
    held = set().union(*(layout(d) for d in source['draws'] if d['mesh'] == mesh))
    scheduled = [source['draws'][i] for p in graph['passes'] for i in p.get('draws', [])]
    return {(d['mesh'], d['material']) for d in scheduled}-{(d['mesh'], d['material']) for d in scheduled if not layout(d) <= held}


def record(source, name):
    """A package's own record of the game texture `name`, or None."""
    return next((r for d in source['draws'] if not d['mesh'].startswith('outfit:') for r in d['resources'] if r['category'] == 'separate_images' and r.get('file')
                 and r.get('texture', {}).get('name') == name and r['texture'].get('mips')), None)


def look(source, graph, mesh, material, read_blob):
    """The Look of a part of `mesh` under the eff_mod.Material `material`; None for one the table and the package lack."""
    known, name = table()['materials'], material.source_asset
    fits = fitting(source, graph, mesh)
    forward = [d for d in drawn(source, graph) if (d['mesh'], d['material']) in fits]
    homes = sorted(dict.fromkeys(d['mesh'] for d in forward if d['material'] == name), key=lambda m: m != mesh)
    changed = bool(material.floats or material.keywords)
    if homes and (not changed or name not in known):
        return Look(homes[0], frozenset(m for m in beside(source, homes[0], name) if (homes[0], m) in fits), partial=changed or bool(material.unread))
    if name not in known:return None
    wanted = known[name]; shader = table()['shaders'][wanted['shader']]
    keywords = {k for k in wanted['keywords'] if material.keywords.get(k) is not False} | {k for k, on in material.keywords.items() if on}
    values = {**shader['defaults'], **wanted['values'], **{k: [v] for k, v in material.floats.items()}}
    blended = BLEND in keywords
    if blended:values['_SurfaceType'] = [1.]
    def rank(d):
        held = set(known[d['material']]['keywords'])-{BLEND}
        missing, extra = keywords-held-{BLEND, CLIP}, held-keywords
        return len(missing)+len(extra-set(OFF)), d['material'] != name, d['mesh'] != mesh, len(extra)
    near = [d for d in forward if d['material'] in known and known[d['material']]['shader'] == wanted['shader']
            and (BLEND in known[d['material']]['keywords']) == blended]
    if not near:return None
    best = min(near, key=rank); template = known[best['material']]; held = set(template['keywords'])
    textures, partial = {}, bool(rank(best)[0] or material.unread)
    for keyword in held-keywords:
        constants, maps = OFF.get(keyword, ({}, {})); values.update(constants); textures.update(maps)
    if best['material'] != name:
        for slot in template['textures']:
            if slot in material.textures or slot in textures:continue
            found = record(source, own) if (own := wanted['textures'].get(slot)) else None
            if found is not None:
                t = found['texture']
                textures[slot] = outfit_compose.TextureBlob(read_blob(found), t['width'], t['height'], t['rd_format_name'], copy.deepcopy(t['mips']))
            elif slot in {r['names'][0] for r in best['resources'] if r['names']}:partial = True
    return Look(best['mesh'], beside(source, mesh, name) if (best['mesh'], best['material']) == (mesh, name) else frozenset({best['material']}),
                frozenset(wanted['without']), values, blended and (values['_DstBlend'][0] != 0 or '_DstBlend' in material.floats),
                values.get('_AlphaClipThreshold', [None])[0] if CLIP in keywords and CLIP not in held else None, textures, partial)


def constants(material, pass_name, values, size):
    """The constant block of the package material's program of the pass with `values`; None for one the table does not lay out so."""
    number = table()['materials'].get(material, {}).get('layouts', {}).get(pass_name)
    if number is None or table()['layouts'][number][0] != size:return None
    data = bytearray(size)
    for name, offset, count in table()['layouts'][number][1]:
        struct.pack_into(f'<{count}f', data, offset, *(list(values.get(name, []))+[0.]*count)[:count])
    return bytes(data)


def stated(state, look, pass_name):
    state = copy.deepcopy(state)
    if pass_name in CULLED:state['fields']['culling'] = look.values['_Cull'][0]
    if look.blended and pass_name == 'ForwardLit':
        state['blend']['rtBlend0'].update({k: look.values[p][0] for k, p in BLEND_FACTORS.items()})
    return state


def mask(blob, name, channel, threshold, put):
    """The cutout record of a draw of mesh `name` that drops the pixels whose `channel` of the texture is under the threshold."""
    level = blob.mips[0]
    return dict(**put(blob.data[level['offset']:level['offset']+level['size']], outfit_compose.entries(name)+'.cutout.tex'),
                channel=channel, threshold=threshold,
                texture=dict(width=level['width'], height=level['height'], rd_format_name=blob.rd_format_name, mip_count=1, mips=[dict(level, offset=0)]))


def cut(source, graph, mine, record):
    """Drop the pixels the cutout record() masks from the draws `mine` accepts; False, with nothing changed, for none or where the
    stencil test of one leaves the mask no bit."""
    overrides, draws = graph['frame_inputs']['state_overrides'], {n: d for n, d in enumerate(source['draws']) if mine(d)}
    rows = [*draws.values(), *(o for o in overrides if o['draw_index'] in draws)]
    try:states = [testable(row['native_state']) for row in rows]
    except ValueError:return False
    if not draws:return False
    holes = record()
    for row, state in zip(rows, states):row['native_state'] = state
    for d in draws.values():d['cutout'] = holes
    return True


def apply(source, graph, name, block, look, put, read_blob):
    """Give the draws and shadow casters of mesh `name` that draw the indices `block` the constants, state and holes of `look`; whether
    it got all of them."""
    if look.values is None:return True
    def mine(d):return d['mesh'] == name and d['indices']['file'] == block
    inputs, color = graph['frame_inputs'], None
    def fill(d, resources):
        for r in resources:
            if BLOCK not in r['names'] or not r.get('file'):continue
            data = constants(d['material'], d['pass_name'], look.values, len(read_blob(r)))
            if data is not None:r.update(put(data, f'{outfit_compose.entries(name)}.{d["pass_name"]}.{BLOCK}.bin'))
    for n, d in enumerate(source['draws']):
        if not mine(d):continue
        states = [o for o in inputs['state_overrides'] if o['draw_index'] == n]
        fill(d, d['resources']+[o['resource'] for o in inputs['overrides'] if o['draw_index'] == n])
        for row in [d, *states]:row['native_state'] = stated(row['native_state'], look, d['pass_name'])
        color = color or next((r for r in d['resources'] if '_BaseMap' in r['names'] and r.get('texture', {}).get('mips')), None)
    for p in graph['passes']:
        for e in p.get('geometry', []):
            if mine(e):fill(e, e['resources'])
    if look.clip is None or color is None:return True
    t = color['texture']
    return cut(source, graph, mine, lambda: mask(outfit_compose.TextureBlob(read_blob(color), t['width'], t['height'], t['rd_format_name'], t['mips']), name, 3, look.clip, put))
