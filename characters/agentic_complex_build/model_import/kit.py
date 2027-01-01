"""The style kit: how each kind of piece is drawn with the shaders of the game character it is taken from.

_MetallicGlossMap: red metal, green reflectance, blue occlusion, alpha smoothness; on hair green masks the highlight and alpha the
second one."""
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field, replace
import functools
import hashlib
import re

import numpy as np

from ..outfit_compose import TextureBlob
from ..texture_mips import decode_level
from . import cutout
from .images import halved, library, resized, stored
from .parts import KINDS, LIGHT, areas, base_color, linear, paleness, sampled, settled, share, shone, skin_likeness, srgb

BORROWED = {'face': '_face_', 'skin': '_body_', 'eyes': '_iris_', 'brow': 'brow_', 'hair': '_hair_', 'cloth': '_cloth_', 'emit': '_cloth_',
            'glass': '_cloth_', 'overlay': '_cloth_'}
# The kinds that take the material of the base's piece with the same colour texture. A file draws its brows on coordinates of its own.
LENT = {k: BORROWED[k] for k in ('face', 'skin', 'eyes', 'hair', 'cloth', 'emit', 'glass')} | {'cut': '_cloth_'}
CLOTHS = 'cloth', 'cut', 'emit', 'glass'
# A material wears a texture of the base's under another name where so much of it lies on that one's coordinates, met within a cell of a grid
# this fine; one of fewer places than FEWEST may lie there by chance. About LOOKS of its triangles tell.
WORN, GRID, FEWEST, LOOKS = .9, 2048, 100, 2000
# The size two pictures are compared at, and how far apart, of 255, one may be that its author only touched up.
SMALL, COPY = 64, 20.
# One painted over somewhere is off by REPAINT there, on more than PATCH of it.
REPAINT, PATCH = 64., .01
# The game's lit skin on the face texture, sRGB: the median of the characters' own.
SKIN = np.array([208., 185, 173])
# On the body it is painted lighter than on the face, which its shader keeps out of the shade.
BODY = SKIN*(1.02, 1.09, 1.10)
# White cloth in the game is not white: the bright end of a model's cloth goes to WHITE, black to BLACK.
BLACK, WHITE = 22., 214.
# How smooth the game paints dark cloth, other cloth and metal, medians of its characters', and the least of realistic materials.
DARK, PALE, METAL, ROUGHEST = 76, 94, 138, 60
SECOND_HIGHLIGHT = 59
# The game's cloth takes its highlight whole however clear it is. Black metal alone has none, and a see-through piece is that where its alpha is 0, itself from CLEAR.
CLEAR, CLEAR_CLOTH = 26, np.array((255, 0, 255, DARK), np.float32)
# A toon material whose file makes it shine this strongly is polished, and one it makes shine less than MATTE is cloth, gold as it may look.
MATTE, SHINY = .1, .3
FLAT_NORMAL = (128, 128, 255, 255)
NEUTRAL = {'face': {'_SDFLightmap': ((128, 128, 128, 128), False), '_SDFMask': ((0, 0, 0, 0), False), '_HighlightMap': ((0, 0, 0, 255), False),
                    '_EmotionMap': ((0, 0, 0, 0), True)},
           'hair': {'_SplitNormalMap': ((127, 127, 129, 105), False)}}
# The base's own maps painted on its texture coordinates: where its outline thins, where its fringe opens over the brows, where it glows.
PAINTED = {**{name: ((255, 255, 255, 255), False) for name in ('_OutlineMask', '_HairBrowMask', '_ClearCoatMask')}, '_EmissionMap': ((0, 0, 0, 255), True)}
# How far a hair's texture coordinates may stray from its strands before the strand lines would run across them.
ALONG_STRANDS = .8
# The most bones of a draw, and the most pieces that the player draws only under a condition.
BONES, MAX_SEGMENTS = 256, 1024
LINEAR = LIGHT.astype(np.float32)
BINS = np.rint(255*srgb(np.arange(4097)/4096)).astype(np.uint8)
THRESHOLDS = linear((np.arange(256)+.5)/255)


@dataclass
class Part:
    """The pieces of one kind and material, drawn together."""
    name: str
    kind: str
    material: int
    # [(mesh index, triangle mask, sheet mask)]
    pieces: list = field(default_factory=list)
    textures: dict = field(default_factory=dict)
    # painted()'s, of the base's piece whose material it takes.
    lent: tuple | None = None


def borrowed(source):
    """Kind -> (mesh, whether its draws show both sides) of the base character's source manifest, for the kinds it can lend."""
    draws = lit(source)
    def samples(d, name):return any(name in r['names'] for r in d['resources'])
    def both(d):return d['native_state']['fields']['culling'] == 0
    def rank(kind, d):
        """Lower is better."""
        return (samples(d, '_EmissionMap') != (kind == 'emit'), kind == 'cloth' and not both(d), kind == 'brow' and 'brow' not in d['material'])
    out = {}
    for kind, name in BORROWED.items():
        found = [d for d in draws if name in d['mesh'] and (d['queue'] >= cutout.SEE_THROUGH) == (kind in ('glass', 'overlay')) and (kind != 'emit' or samples(d, '_EmissionMap'))]
        if not found:continue
        best = min(found, key=lambda d: rank(kind, d)); out[kind] = best['mesh'], both(best)
    # Cloth with holes: cloth that cuts itself by its colour's alpha, in its shadow too, else cloth that cutout.write cuts.
    solid = {d['mesh'] for d in draws if d['queue'] != cutout.CLIPPED}; found = [d for d in draws if '_cloth_' in d['mesh'] and d['mesh'] not in solid]
    if found:best = min(found, key=lambda d: rank('cloth', d)); out['cut'] = best['mesh'], both(best)
    elif 'cloth' in out:out['cut'] = out['cloth']
    # cutout.write lets the light through a cloth that is solid.
    if 'cloth' in out:
        for kind in ('glass', 'overlay'):out.setdefault(kind, out['cloth'])
    return out


def colored(d, name=None):
    """The resource of a draw's colour texture, None without one or where it is not `name`."""
    r = next((r for r in d['resources'] if '_BaseMap' in r['names'] and r.get('texture', {}).get('name')), None)
    return r if r is None or name is None or r['texture']['name'].lower() == name.lower() else None


def lit(source):return [d for d in source['draws'] if d['pass_name'] == 'ForwardLit' and d['mesh'].startswith('S_actor_')]


def painted(source, kind, name):
    """(mesh, whether its draws show both sides) of the base's largest piece that is painted with the texture `name` and drawn as a part of
    `kind` is; None without one."""
    if kind not in LENT:return None
    def fits(d):return LENT[kind] in d['mesh'] and colored(d, name) and (kind != 'emit' or any('_EmissionMap' in r['names'] for r in d['resources'])) and (kind not in CLOTHS or (d['queue'] >= cutout.SEE_THROUGH) == (kind == 'glass'))
    found = [d for d in lit(source) if fits(d)]
    if not found:return None
    best = max(found, key=lambda d: (kind == 'cut' and d['queue'] == cutout.CLIPPED, d['index_count'])); return best['mesh'], best['native_state']['fields']['culling'] == 0


def worn(source, model, read):
    """Material -> the name of the base's colour texture it is painted with: by its file's name, or by where its triangles lie on it. read: a resource's bytes."""
    out = {i: m.game.name for i, m in enumerate(model.materials) if m.game}; looks = {}
    def cells(uv, x=0, y=0):at = np.rint(uv*GRID).astype(np.int64); return (at[..., 1]+y)%GRID*GRID+(at[..., 0]+x)%GRID
    for i, m in enumerate(model.materials):
        mine = [mesh for mesh in model.meshes if mesh.material == i]
        if i in out or m.color is None or not mine:continue
        step = max(1, sum(len(mesh.triangles) for mesh in mine)//LOOKS); at = np.concatenate([cells(mesh.uvs[mesh.triangles[::step]]*[1, -1]+[0, 1]) for mesh in mine])
        if len(np.unique(at)) >= FEWEST:looks[i] = at
    taken, best = {}, {}
    for d in lit(source) if looks else ():
        a = next((a for a in d['attributes'] if a['source_channel'] == 4 and a['format'] == 'R32G32_SFLOAT'), None)
        # Draws of several textures may share one stream.
        if (r := colored(d)) and a:taken.setdefault(r['texture']['name'], {})[a['file'], d['indices']['file']] = a, d
    for name, draws in taken.items():
        uv = np.concatenate([np.frombuffer(read(a), '<f4').reshape(-1, 2)[np.unique(np.frombuffer(read(d['indices']), '<u%d' % d['index_component_bytes']))] for a, d in draws.values()]); on = np.zeros(GRID*GRID, bool)
        for x in (-1, 0, 1):
            for y in (-1, 0, 1):on[cells(uv, x, y)] = True
        for i, at in looks.items():best[i] = max(best.get(i, (0., '')), (float(on[at].all(1).mean()), name))
    out.update({i: name for i, (share, name) in best.items() if share >= WORN})
    # So do the small pieces that are painted with the same picture.
    pictures = {id(model.materials[i].color): name for i, name in out.items()}
    return {**{i: pictures[id(m.color)] for i, m in enumerate(model.materials) if m.color is not None and id(m.color) in pictures}, **out}


def sheet(source, name, read, small=False):
    """The pixels, from 0 to 255, of the base's colour texture `name`, top row first; small: of the level that is about SMALL wide."""
    r = next(r for d in source['draws'] if (r := colored(d, name))); t = r['texture']; level = max(0, int(np.log2(max(t['width'], t['height'])/SMALL))) if small else 0; level = min(level, len(t['mips'])-1); mip = t['mips'][level]
    out = decode_level(t['rd_format_name'], read(r)[mip['offset']:mip['offset']+mip['size']], max(1, t['width'] >> level), max(1, t['height'] >> level))[::-1]
    return 255*np.concatenate([srgb(out[..., :3]), out[..., 3:]], -1)


def copied(material, pixels, clear):
    """Whether a material shows the picture of the base whose small level is `pixels`, and shows it as it is. clear: its alpha is seen."""
    if (material.factor != 1).any():return False
    # A picture the file names and does not have is the base's.
    if material.color is None:return True
    h, w = pixels.shape[:2]; seen = slice(4 if clear else 3); mine = material.color[..., seen]
    while min(mine.shape[0]//h, mine.shape[1]//w) > 1:mine = halved(mine)
    off = abs(resized(mine, h, w)-pixels[..., seen]); return float(off.mean()) < COPY and float((off.max(-1) > REPAINT).mean()) <= PATCH


def lends(source, model, decisions, read):
    """Whether the base has a material for a piece of the model."""
    names = worn(source, model, read)
    return any(painted(source, KINDS[k], names[i]) for d in decisions if (i := model.meshes[d.mesh].material) in names for k in np.unique(d.kinds))


def texture(pixels, color, holes=None):
    """The TextureBlob of pixels from 0 to 255, stored bottom row first as Unity does, a colour's mips averaged in linear light.
    holes: the channel that cuts it out."""
    pixels = np.ascontiguousarray(pixels, np.float32); h, w, channels = pixels.shape
    level = np.empty((h, w, 4), np.float32); first = np.empty(level.shape, np.uint8); lib = library()
    lib.image_base(pixels.ctypes.data, channels, w, h, LINEAR.ctypes.data if color else None, first.ctypes.data, level.ctypes.data)
    levels = [first]; share = None if holes is None else (first[..., holes] >= cutout.HALF).mean()
    while max(level.shape[:2]) > 1:
        h, w = level.shape[:2]; small = np.empty((max(1, h//2), max(1, w//2), 4), np.float32)
        lib.image_half(level.ctypes.data, w, h, small.ctypes.data)
        level = small; shown = level if holes is None else cutout.covered(level, holes, share)
        if color:
            mip = np.empty(level.shape, np.uint8)
            lib.image_srgb(level.ctypes.data, shown.ctypes.data, mip.size//4, BINS.ctypes.data, THRESHOLDS.ctypes.data, mip.ctypes.data)
            levels.append(mip)
        else:levels.append(np.rint(shown.clip(0, 255)).astype(np.uint8))
    # cutout.write moves the alpha of cloth that cuts itself, which it can only do to plain pixels, and stores it compressed.
    raw, lies = stored(levels, color, color and holes is not None)
    return TextureBlob(raw, lies['width'], lies['height'], lies['rd_format_name'], lies['mips'])


def light_taken(material):
    """(height, width, 1): how much of the light each texel of a see-through piece takes, by its picture: a lens is as clear all over."""
    return np.ones((1, 1, 1), np.float32) if material.color is None else (material.color[..., 3:].astype(np.float32)/CLEAR).clip(0, 1)


@functools.cache
def solid(rgba, color=False):return texture(np.tile(np.array(rgba, np.float32), (4, 4, 1)), color)


def gold(a, top):
    """Where a toon texture paints gold trim."""
    r, g, b = np.moveaxis(a, -1, 0); saturation = (top-np.minimum(np.minimum(r, g), b))/np.maximum(top, 1)
    return (r > 150) & (g > 110) & (r-b > 45) & (g-b > 30) & (saturation < .7) & (r >= g)


def muted(a, scale, offset):
    """A little less saturated, as the game's textures are."""
    out = np.empty_like(a); library().image_muted(a.ctypes.data, a.size//3, scale, offset, out.ctypes.data); return out


def surface(material, a):
    """The (metal, reflectance, occlusion, smoothness) pixels of a cloth material whose colour is a."""
    out = np.zeros((*a.shape[:2], 4), np.float32); out[..., 1:3] = 255; name = material.name.lower()
    if not material.toon:
        metal, rough = material.metallic, material.roughness
        if material.metal_map is not None:
            h, w = material.metal_map.shape[:2]; out = np.tile(out[:1, :1], (*np.maximum(a.shape[:2], (h, w)), 1)); near = resized(material.metal_map, *out.shape[:2])/255
            metal, rough = metal*near[..., 2], rough*near[..., 1]
        out[..., 0], out[..., 3] = 215*metal, np.maximum(ROUGHEST, 255*(1-rough))
    elif re.search('metal|金属|金屬|メタル', name):out[..., 0], out[..., 3] = 215, METAL
    else:
        top = np.maximum(np.maximum(a[..., 0], a[..., 1]), a[..., 2])
        if re.search('plastic|robo|gear', name):out[..., 3] = np.where(top < 90, 150, 175)
        elif (material.shine or 0) >= SHINY:out[..., 3] = METAL
        else:
            trim = False if 0 < (material.shine or 0) < MATTE else gold(a, top)
            out[..., 0], out[..., 3] = np.where(trim, 215, 0), np.where(trim, METAL, np.where(top < 90, DARK, PALE))
    return out


def about_eyes(model, decisions):
    """Per decision its skin about her eyes that is seen from the front; all of the face's without eyes."""
    face, bare = ([np.isin(d.kinds, [KINDS.index(k) for k in kinds]) for d in decisions] for kinds in (('face',), ('face', 'skin'))); middles = [model.meshes[d.mesh].positions[model.meshes[d.mesh].triangles].mean(1) for d in decisions]
    eyes = np.concatenate([m[d.kinds == KINDS.index('eyes')] for d, m in zip(decisions, middles)])
    if not len(eyes):return face
    middle = (eyes.min(0)+eyes.max(0))/2; reach = 1.8*float(abs(eyes-middle)[:, 0].mean()); near = [f & (np.linalg.norm(m-middle, axis=1) < reach) for f, m in zip(bare, middles)]
    if not any(n.any() for n in near):return face
    # The foremost of what lies in each square of a grid over the face.
    size = reach/16; at = np.concatenate([m[n] for m, n in zip(middles, near)])-middle; _, square = np.unique(np.floor(at[:, :2]/size), axis=0, return_inverse=True); square = square.reshape(-1)
    front = np.full(square.max()+1, -np.inf); np.maximum.at(front, square, at[:, 2]); seen = np.split(at[:, 2] > front[square]-size, np.cumsum([n.sum() for n in near])[:-1])
    for n, s in zip(near, seen):n[n] = s
    return near


def levels(model, materials, decisions):
    """(her skin's median colour, None without skin; skin_likeness's `pale` for it; the brightness of her white cloth)."""
    rows = [(sampled(materials[model.meshes[d.mesh].material], model.meshes[d.mesh]), areas(model.meshes[d.mesh])) for d in decisions]
    def of(masks):return tuple(np.concatenate(v) for v in zip(*((c[m], a[m]) for (c, a), m in zip(rows, masks))))
    # One colour for the whole body keeps the parts matching: the face's when it has one.
    for masks in (about_eyes(model, decisions), [np.isin(d.kinds, (KINDS.index('face'), KINDS.index('skin'))) for d in decisions]):
        colors, area = of(masks); pale = paleness(colors, area); mine = skin_likeness(colors, pale) > .6
        if mine.any():break
    skin = np.array([share(v, area[mine], .5) for v in colors[mine].T]) if mine.any() else None
    cloth = np.concatenate([c[(d.kinds == KINDS.index('cloth')) & ~(skin_likeness(c, pale) > .6)].mean(-1) for d, (c, _) in zip(decisions, rows)])
    return skin, pale, max(190., float(np.percentile(cloth, 96))) if len(cloth) else 255.


def textures(material, kind, skin, pale, white, shade=None, made=None, bake=texture, toned=False, lent=False, mask=None):
    """Slot name -> TextureBlob of one part; skin, pale, white: levels(); shade: the (height, width) picture of its occlusion.
    toned: its colours are the game's already; lent: it takes a material of the base's, which keeps its own maps where the model has none; mask: the alpha of that
    one's colour, 0 to 255, which it reads as a mask, not as how clear the piece is, and which a file for MMD has filled."""
    if made is None:made = {}
    shade = np.full((4, 4), 255, np.float32) if shade is None else np.ascontiguousarray(shade, np.float32)
    # Materials of this model share decoded maps. Only the skin's colour and the cloth's gloss carry the part's shade.
    source = id(material.color), tuple(material.factor), material.alpha, material.cutoff
    shadow = shade.shape, hashlib.sha256(shade).digest()
    base = ('cloth' if kind == 'emit' else kind, source, shadow if kind == 'skin' else None, toned, id(mask))
    out = {'_BumpMap': solid(FLAT_NORMAL), **{k: solid(*v) for k, v in {**PAINTED, **NEUTRAL.get(kind, {})}.items()}}
    def paint():
        # A material split across kinds only needs its holes filled once.
        layer = kind in ('glass', 'overlay'); key = source, layer
        if made.get('paint') != key:
            a = base_color(material); alpha = None if layer else cutout.alpha(material)
            if alpha is not None:a = cutout.filled(a, alpha >= cutout.HALF)
            made['paint'], made['pixels'] = key, (a, alpha)
        return made['pixels']
    if base not in made:
        a, alpha = paint()
        if mask is not None and kind not in CLOTHS:pixels = np.dstack((a, resized(mask, *a.shape[:2])))
        elif kind in ('face', 'skin'):
            if skin is not None and not toned:
                k = skin_likeness(a, pale); ratio = np.clip((BODY if kind == 'skin' else SKIN)/skin, .6, 1.35)
                tinted = np.empty_like(a)
                for i in range(3):
                    channel = a[..., i]; tinted[..., i] = channel*(1-k)+channel*ratio[i:i+1]*k
                a = tinted
            pixels = a
            if kind == 'skin':
                h, w = np.maximum(a.shape[:2], shade.shape)
                pixels = np.dstack((resized(a, h, w), resized(shade, h, w)))
        # The alpha of an iris texture is how much it glows.
        elif kind == 'eyes':pixels = np.concatenate([a if toned else a*.82, np.full((*a.shape[:2], 1), 10, np.float32)], -1)
        elif kind == 'brow':pixels = a if toned else a*.9
        elif kind == 'hair':pixels = a if toned else muted(a, .86, 12)
        elif kind in ('glass', 'overlay'):
            opacity = np.full((*a.shape[:2], 1), 255, np.float32) if material.color is None else material.color[..., 3:].astype(np.float32)
            pixels = np.concatenate([a*light_taken(material) if kind == 'glass' else a if toned else a*.9, opacity*material.factor[3]], -1)
        else:
            cloth = a if toned else muted(a, (WHITE-BLACK)/white, BLACK)
            if mask is not None:alpha = resized(mask, *a.shape[:2])
            pixels = np.dstack((cloth, alpha)) if kind == 'cut' or mask is not None else cloth
        made[base] = bake(pixels, True, 3 if kind == 'cut' else None)
    out['_BaseMap'] = made[base]
    if lent:out = {'_BaseMap': made[base]}
    elif kind == 'hair':
        out['_MetallicGlossMap'] = solid((0, 200, 248, SECOND_HIGHLIGHT))
        key = 'mask', source
        if key not in made:
            _, alpha = paint()
            made[key] = None if alpha is None else bake(np.repeat(alpha[..., None], 4, -1), False, 0)
        if made[key] is not None:out['_HairBrowMask'] = made[key]
    elif kind == 'overlay':out['_MetallicGlossMap'] = solid((0, 255, 255, 0))
    elif kind == 'glass':
        # The lent gauze has an iridescent highlight, which its reflectance lets through at any smoothness.
        dull = material.shine is not None and material.shine < SHINY; key = 'sheen', source, dull
        if key not in made:
            share = light_taken(material); full, coat = ((0, 0, 255, DARK), 0) if dull else ((0, 255, 255, 235), 255)
            made[key] = (solid(full), solid((coat,)*4)) if (share == 1).all() else (bake(CLEAR_CLOTH+share*(np.array(full, np.float32)-CLEAR_CLOTH), False), bake(np.repeat(share*coat, 4, -1), False))
        out['_MetallicGlossMap'], out['_ClearCoatMask'] = made[key]
    elif kind in ('cloth', 'cut', 'emit'):
        finish = (material.name, material.shine) if material.toon else (material.metallic, material.roughness, id(material.metal_map))
        size = (8, 8) if material.color is None else material.color.shape[:2]
        key = 'surface', source if material.toon else size, finish, shadow
        if key not in made:
            surface_map = surface(material, paint()[0])
            h, w = np.maximum(surface_map.shape[:2], shade.shape)
            surface_map = resized(surface_map, h, w); surface_map[..., 2] = resized(shade, h, w)
            made[key] = bake(surface_map, False)
        out['_MetallicGlossMap'] = made[key]
        if kind == 'emit':
            key = 'emit', id(material.emission), tuple(material.emission_factor)
            if key not in made:made[key] = bake(shone(material), True)
            out['_EmissionMap'] = made[key]
    if material.normal is not None and kind not in ('eyes', 'face'):
        key = 'normal', id(material.normal)
        if key not in made:made[key] = bake(material.normal, False)
        out['_BumpMap'] = made[key]
    if material.game and kind not in ('eyes', 'brow', 'overlay'):
        for slot, pixels in material.game.maps.items():
            key = slot, id(pixels)
            if key not in made:made[key] = bake(pixels, False)
            out[slot] = made[key]
    return out


def painted_hair():
    """Hair whose texture coordinates do not follow its strands: no strand lines, and a weak highlight."""
    return {'_LineMap': solid((36, 36, 36, 255)), '_MetallicGlossMap': solid((0, 53, 248, SECOND_HIGHLIGHT))}


def drawn_as(model, variant, kind):
    """The kind that a piece of `kind` is drawn as in a Variant."""
    # Hair and eyes are cut out by a soft picture's alpha; only a switch that makes them thinner has them drawn see-through.
    made = variant.made; thinner = made.factor[3] < model.materials[variant.material].factor[3]
    if made.alpha == 'blend' and kind in ('face', 'brow') or thinner and kind == 'eyes':return 'overlay'
    if made.alpha == 'blend' and kind in ('skin', *CLOTHS) or thinner and kind == 'hair':return 'glass'
    return ('cloth' if cutout.alpha(made) is None else 'cut') if kind in ('cloth', 'cut') else kind


def roomy(model, made, lent):
    """The model's Variants without those of the last switches where the player would have to draw more than MAX_SEGMENTS pieces under a condition. lent: borrowed()
    of the base, None for the plain look, which draws a part as one piece."""
    @functools.cache
    def held(k):return len(np.unique(np.concatenate([model.meshes[i].joints[np.unique(model.meshes[i].triangles[mask])].ravel() for i, mask, _ in made[k].pieces]))), any(sheet[mask].any() for _, mask, sheet in made[k].pieces)
    def pieces(k, kind):
        if lent is None:return 1
        # The back sides of its sheets are left out of its outline, which is a piece more then.
        bones, sheets = held(k); return -(-bones//BONES)*(1+(sheets and not lent.get(kind, (None, True))[1]))
    out = model.variants; switched = {i for s in model.switches for i in (*s.shows, *s.hides)}.union(v.material for v in out)
    count = sum(pieces(k, p.kind) for k, p in enumerate(made) if p.material in switched) if out else 0; sizes = [(v, sum(pieces(k, drawn_as(model, v, p.kind)) for k, p in enumerate(made) if p.material == v.material)) for v in out]
    while sizes and count+sum(n for _, n in sizes) > MAX_SEGMENTS:
        last = max(k for v, _ in sizes for k in v.on); model.left_out.append('material_morph:'+model.switches[last].name)
        sizes = [(replace(v, off=[k for k in v.off if k != last]), n) for v, n in sizes if last not in v.on]
    return [v for v, _ in sizes]


def varied(model, made):
    """The Parts `made`, each before those of its material's Variants. The model takes their materials, meshes and switches in here, after it is measured,
    for a look that is off must not change the others."""
    switches, copies, repainted = model.switches, [], {}
    for v in model.variants:
        at = len(model.materials); copies.append((v, at)); repainted.setdefault(v.material, set()).update(v.on); model.materials.append(v.made)
        for n, s in enumerate(switches):
            # Of two that raise her the later does nothing beside the earlier.
            if s.raises and any(k < n and switches[k].raises for k in v.on):continue
            for held in (s.hides, *(() if v.alone else (s.shows,))):held += [at]*(v.material in held)
        for k in v.on:switches[k].shows.append(at)
        for k in v.off:switches[k].hides.append(at)
    for i, on in repainted.items():
        for k in sorted(on):switches[k].hides.append(i)
    @functools.cache
    def copy(i, n):
        """Mesh i as the n-th of the copies has it."""
        v, at = copies[n]; mesh = model.meshes[i]; moves, normals = v.shapes.get(i, (0, mesh.normals)); model.meshes.append(replace(mesh, material=at, uvs=v.uvs.get(i, mesh.uvs), positions=mesh.positions+moves, normals=normals, like=i))
        for e in model.expressions.values():e.binds += [(len(model.meshes)-1, key, weight) for j, key, weight in e.binds if j == i]
        return len(model.meshes)-1
    out, copied = [], {}
    for p in made:
        out.append(p)
        for n, (v, at) in enumerate(copies):
            if v.material != p.material:continue
            kind = drawn_as(model, v, p.kind)
            if (kind, at) not in copied:copied[kind, at] = Part(f'{kind}{at}', kind, at); out.append(copied[kind, at])
            copied[kind, at].pieces += [(copy(i, n), mask, sheet) for i, mask, sheet in p.pieces]
    return out


def parts(model, decisions, lent=None):
    """(the model's Parts in the order they are drawn, what paint() gives them their textures by); lifts the see-through layers off the face. lent: roomy()'s."""
    materials = settled(model); measured = levels(model, materials, decisions); out = {}
    model.decisions = model.settled = None
    for d in decisions:
        material = model.meshes[d.mesh].material
        for k in np.unique(d.kinds):
            kind = 'cut' if KINDS[k] == 'cloth' and cutout.alpha(materials[material]) is not None else KINDS[k]
            part = out.setdefault((kind, material), Part(f'{kind}{material}', kind, material)); part.pieces.append((d.mesh, d.kinds == k, d.sheet))
    layers = sorted((p for p in out.values() if p.kind == 'overlay'), key=lambda p: materials[p.material].order); cutout.lift(model, layers)
    made = layers+[p for p in out.values() if p.kind != 'overlay']; model.variants = roomy(model, made, lent); made = varied(model, made); return made, (materials, measured, made)


def paint(model, told, shade=lambda part: None, source=None, read=None):
    """Give the Parts of parts() their textures. source: the base's manifest, to take its materials for what is painted with
    their textures; read: the bytes of a resource of it."""
    materials, measured, out = told; made = {}; names = worn(source, model, read) if source is not None else {}
    # A game character's face is on a model that wears the game's textures, renamed as those of its clothes may be.
    toned = any(m.game and m.game.part == 'face' for m in model.materials) or any('_face_' in n.lower() for n in names.values())
    # Prepare the next picture while the previous one is being mipmapped and compressed. Keep only one in flight.
    pending = None; masks = functools.cache(lambda name: sheet(source, name, read)[..., 3].copy()); small = functools.cache(lambda name: sheet(source, name, read, True))
    def bake(pixels, color, holes=None):
        nonlocal pending
        if pending is not None:pending.result()
        pending = encoder.submit(texture, pixels, color, holes); return pending
    with ThreadPoolExecutor(1) as encoder:
        for part in out:
            name = names.get(part.material); part.lent = painted(source, part.kind, name) if name else None; lent = part.lent is not None
            # cutout.write cuts by plain pixels, which the base's are not.
            if lent and part.kind != 'cut' and copied(model.materials[part.material], small(name), part.kind == 'glass'):continue
            part.textures = textures(materials[part.material], part.kind, *measured, None if lent else shade(part), made, bake, toned or lent, lent, masks(name) if lent and part.kind not in ('cut', 'glass') else None)
    for part in out:
        for slot, blob in part.textures.items():
            if isinstance(blob, Future):part.textures[slot] = blob.result()
