"""The style kit: how each kind of piece is drawn with the shaders of the game character it is taken from.

_MetallicGlossMap: red metal, green reflectance, blue occlusion, alpha smoothness; on hair green masks the highlight and alpha the
second one."""
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
import functools
import hashlib
import re

import numpy as np

from ..outfit_compose import TextureBlob
from ..texture_mips import decode_level
from . import cutout
from .images import library, resized, stored
from .parts import KINDS, LIGHT, areas, base_color, linear, paleness, sampled, settled, share, shone, skin_likeness, srgb

BORROWED = {'face': '_face_', 'skin': '_body_', 'eyes': '_iris_', 'brow': 'brow_', 'hair': '_hair_', 'cloth': '_cloth_', 'emit': '_cloth_',
            'glass': '_cloth_', 'overlay': '_cloth_'}
# The game's lit skin on the face texture, sRGB: the median of the characters' own.
SKIN = np.array([208., 185, 173])
# On the body it is painted lighter than on the face, which its shader keeps out of the shade.
BODY = SKIN*(1.02, 1.09, 1.10)
# White cloth in the game is not white: the bright end of a model's cloth goes to WHITE, black to BLACK.
BLACK, WHITE = 22., 214.
# How smooth the game paints dark cloth, other cloth and metal, medians of its characters', and the least of realistic materials.
DARK, PALE, METAL, ROUGHEST = 76, 94, 138, 60
SECOND_HIGHLIGHT = 59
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
    # painted()'s, of the base's cloth whose material it takes.
    lent: tuple | None = None


def borrowed(source):
    """Kind -> (mesh, whether its draws show both sides) of the base character's source manifest, for the kinds it can lend."""
    lit = [d for d in source['draws'] if d['pass_name'] == 'ForwardLit' and d['mesh'].startswith('S_actor_')]
    def samples(d, name):return any(name in r['names'] for r in d['resources'])
    def both(d):return d['native_state']['fields']['culling'] == 0
    def rank(kind, d):
        """Lower is better."""
        return (samples(d, '_EmissionMap') != (kind == 'emit'), kind == 'cloth' and not both(d), kind == 'brow' and 'brow' not in d['material'])
    out = {}
    for kind, name in BORROWED.items():
        found = [d for d in lit if name in d['mesh'] and (d['queue'] >= cutout.SEE_THROUGH) == (kind in ('glass', 'overlay')) and (kind != 'emit' or samples(d, '_EmissionMap'))]
        if not found:continue
        best = min(found, key=lambda d: rank(kind, d)); out[kind] = best['mesh'], both(best)
    # Cloth with holes: cloth that cuts itself by its colour's alpha, in its shadow too, else cloth that cutout.write cuts.
    solid = {d['mesh'] for d in lit if d['queue'] != cutout.CLIPPED}; found = [d for d in lit if '_cloth_' in d['mesh'] and d['mesh'] not in solid]
    if found:best = min(found, key=lambda d: rank('cloth', d)); out['cut'] = best['mesh'], both(best)
    elif 'cloth' in out:out['cut'] = out['cloth']
    # cutout.write lets the light through a cloth that is solid.
    if 'cloth' in out:
        for kind in ('glass', 'overlay'):out.setdefault(kind, out['cloth'])
    return out


def painted(source, kind, name):
    """(mesh, whether its draws show both sides) of the base's largest cloth that is painted with the texture `name` and drawn as a part of
    `kind` is; None without one."""
    if kind not in ('cloth', 'cut', 'emit', 'glass'):return None
    def fits(d):
        used = {n: r for r in d['resources'] for n in r['names']}
        return '_BaseMap' in used and used['_BaseMap'].get('texture', {}).get('name', '').lower() == name.lower() and (kind != 'emit' or '_EmissionMap' in used)
    found = [d for d in source['draws'] if d['pass_name'] == 'ForwardLit' and d['mesh'].startswith('S_actor_') and '_cloth_' in d['mesh'] and (d['queue'] >= cutout.SEE_THROUGH) == (kind == 'glass') and fits(d)]
    if not found:return None
    best = max(found, key=lambda d: (kind == 'cut' and d['queue'] == cutout.CLIPPED, d['index_count'])); return best['mesh'], best['native_state']['fields']['culling'] == 0


def mask(source, name, read):
    """The alpha, from 0 to 255, of the base's colour texture `name`, top row first. Its cloth's material reads it as a mask, not as how
    clear the cloth is, and a file for MMD has it filled. read: a resource's bytes."""
    r = next(r for d in source['draws'] for r in d['resources'] if '_BaseMap' in r['names'] and r.get('texture', {}).get('name', '').lower() == name.lower()); t = r['texture']; top = t['mips'][0]
    return 255*decode_level(t['rd_format_name'], read(r)[top['offset']:top['offset']+top['size']], t['width'], t['height'])[::-1, :, 3]


def lends(source, model, decisions):
    """Whether the base has a material for a piece of the model's cloth."""
    worn = {(KINDS[k], game.name) for d in decisions if (game := model.materials[model.meshes[d.mesh].material].game) for k in np.unique(d.kinds)}
    return any(painted(source, *piece) for piece in worn)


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
    toned: its colours are the game's already; lent: it takes a material of the base's, which keeps its own maps where the model has none; mask: mask() for its
    colour."""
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
        if kind in ('face', 'skin'):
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
            pixels = np.concatenate([a if toned or kind == 'glass' else a*.9, opacity*material.factor[3]], -1)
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
        dull = material.shine is not None and material.shine < SHINY; out['_MetallicGlossMap'] = solid((0, 0, 255, DARK) if dull else (0, 255, 255, 235))
        if dull:out['_ClearCoatMask'] = solid((0, 0, 0, 0))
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


def parts(model, decisions):
    """(the model's Parts in the order they are drawn, what paint() gives them their textures by); lifts the see-through layers off the face."""
    materials = settled(model); measured = levels(model, materials, decisions); out = {}
    model.decisions = model.settled = None
    for d in decisions:
        material = model.meshes[d.mesh].material
        for k in np.unique(d.kinds):
            kind = 'cut' if KINDS[k] == 'cloth' and cutout.alpha(materials[material]) is not None else KINDS[k]
            part = out.setdefault((kind, material), Part(f'{kind}{material}', kind, material)); part.pieces.append((d.mesh, d.kinds == k, d.sheet))
    layers = sorted((p for p in out.values() if p.kind == 'overlay'), key=lambda p: materials[p.material].order); cutout.lift(model, layers)
    return layers+[p for p in out.values() if p.kind != 'overlay'], (materials, measured, [*out.values()])


def paint(model, told, shade=lambda part: None, source=None, read=None):
    """Give the Parts of parts() their textures. source: the base's manifest, to take its cloth's materials for what is painted with
    their textures; read: the bytes of a resource of it."""
    materials, measured, out = told; made = {}
    # A game character's face is on a model that wears the game's textures, renamed as those of its clothes may be.
    toned = any(m.game and m.game.part == 'face' for m in model.materials)
    # Prepare the next picture while the previous one is being mipmapped and compressed. Keep only one in flight.
    pending = None; masks = functools.cache(lambda name: mask(source, name, read))
    def bake(pixels, color, holes=None):
        nonlocal pending
        if pending is not None:pending.result()
        pending = encoder.submit(texture, pixels, color, holes); return pending
    with ThreadPoolExecutor(1) as encoder:
        for part in out:
            game = model.materials[part.material].game
            if source is not None and game:part.lent = painted(source, part.kind, game.name)
            lent = part.lent is not None; part.textures = textures(materials[part.material], part.kind, *measured, None if lent else shade(part), made, bake, toned or lent, lent, masks(game.name) if lent and part.kind in ('cloth', 'emit') else None)
    for part in out:
        for slot, blob in part.textures.items():
            if isinstance(blob, Future):part.textures[slot] = blob.result()
