"""The style kit: how each kind of piece is drawn with the shaders of the game character the kit is taken from.

A kind borrows the draws of one of that character's meshes; the model's textures are converted to what those shaders read:
_BaseMap in the game's brightness, _MetallicGlossMap (red metal, green reflectance, blue occlusion, alpha smoothness; on hair
green masks the highlight and alpha the second one) and flat stand-ins for the maps only the game's artists paint."""
from dataclasses import dataclass, field
import hashlib
import re
import weakref

import numpy as np

from ..outfit_compose import TextureBlob
from . import cutout
from .images import halved, stored
from .parts import KINDS, areas, base_color, linear, sampled, settled, shone, skin_likeness, srgb

# The name part of the borrowed mesh of each kind.
BORROWED = {'face': '_face_', 'skin': '_body_', 'eyes': '_iris_', 'brow': 'brow_', 'hair': '_hair_', 'cloth': '_cloth_', 'emit': '_cloth_',
            'glass': '_cloth_', 'overlay': '_cloth_'}
SEE_THROUGH = 3000
# The game's lit skin on the face texture, sRGB: the median of the characters' own.
SKIN = np.array([208., 185, 173])
# On the body it is painted lighter than on the face, which its shader keeps out of the shade.
BODY = SKIN*(1.02, 1.09, 1.10)
# White cloth in the game is not white: the bright end of a model's cloth goes to WHITE, black to BLACK.
BLACK, WHITE = 22., 214.
# How smooth the game paints dark cloth, other cloth and metal, medians of its characters', and the least of realistic materials.
DARK, PALE, METAL, ROUGHEST = 76, 94, 138, 60
SECOND_HIGHLIGHT = 59
FLAT_NORMAL = (128, 128, 255, 255)
# What the shaders read of the maps a model does not have.
NEUTRAL = {'face': {'_SDFLightmap': ((128, 128, 128, 128), False), '_SDFMask': ((0, 0, 0, 0), False), '_HighlightMap': ((0, 0, 0, 255), False),
                    '_EmotionMap': ((0, 0, 0, 0), True)},
           'hair': {'_SplitNormalMap': ((127, 127, 129, 105), False)}}
# The base's own maps painted on its texture coordinates: where its outline thins, where its fringe opens over the brows, where it glows.
PAINTED = {**{name: ((255, 255, 255, 255), False) for name in ('_OutlineMask', '_HairBrowMask', '_ClearCoatMask')}, '_EmissionMap': ((0, 0, 0, 255), True)}
# How far a hair's texture coordinates may stray from its strands before the strand lines would run across them.
ALONG_STRANDS = .8
# The textures in use, by what they were made of.
MADE = weakref.WeakValueDictionary()


@dataclass
class Part:
    """The pieces of one kind and material, drawn together."""
    name: str
    kind: str
    material: int
    # [(mesh index, triangle mask, sheet mask)]
    pieces: list = field(default_factory=list)
    textures: dict = field(default_factory=dict)


def borrowed(source):
    """Kind -> (mesh, whether its draws show both sides) of the base character's source manifest, for the kinds it can lend."""
    lit = [d for d in source['draws'] if d['pass_name'] == 'ForwardLit' and d['mesh'].startswith('S_actor_')]
    def samples(d, name):return any(name in r['names'] for r in d['resources'])
    def both(d):return d['native_state']['fields']['culling'] == 0
    def rank(kind, d):
        """Lower is better: glass that glows is still glass; then a kind's own glow, then cloth that shows both sides, then the piece of a mesh
        that cutout.strays keeps."""
        return (samples(d, '_EmissionMap') != (kind == 'emit'), kind == 'cloth' and not both(d), kind == 'brow' and 'brow' not in d['material'])
    out = {}
    for kind, name in BORROWED.items():
        found = [d for d in lit if name in d['mesh'] and (d['queue'] >= SEE_THROUGH) == (kind in ('glass', 'overlay')) and (kind != 'emit' or samples(d, '_EmissionMap'))]
        if not found:continue
        best = min(found, key=lambda d: rank(kind, d)); out[kind] = best['mesh'], both(best)
    # Cloth with holes: cloth that cuts itself by its colour's alpha, in its shadow too, else cloth that cutout.write cuts.
    solid = {d['mesh'] for d in lit if d['queue'] != cutout.CLIPPED}; found = [d for d in lit if '_cloth_' in d['mesh'] and d['mesh'] not in solid]
    if found:best = min(found, key=lambda d: rank('cloth', d)); out['cut'] = best['mesh'], both(best)
    elif 'cloth' in out:out['cut'] = out['cloth']
    return out


def texture(pixels, color, holes=None):
    """The TextureBlob of (height, width, 3 or 4) pixels from 0 to 255, stored bottom row first as Unity does, with its mips, a colour's averaged
    in linear light. holes: the channel that cuts it out; every mip leaves as much of it standing as the first. The same pixels give the same blob while it is in use."""
    pixels = np.ascontiguousarray(pixels, np.float32); key = hashlib.sha256(pixels).digest(), pixels.shape, color, holes
    if (made := MADE.get(key)) is not None:return made
    if pixels.shape[2] == 3:pixels = np.concatenate([pixels, np.full((*pixels.shape[:2], 1), 255, np.float32)], -1)
    level = pixels[::-1]; levels = [np.rint(level.clip(0, 255)).astype(np.uint8)]; share = None if holes is None else (levels[0][..., holes] >= cutout.HALF).mean()
    if color:level = level.copy(); level[..., :3] = linear(np.arange(256)/255)[levels[0][..., :3]]
    while max(level.shape[:2]) > 1:
        level = halved(level); shown = level if holes is None else cutout.covered(level, holes, share)
        if color:shown = np.concatenate([255*srgb(level[..., :3]), shown[..., 3:]], -1)
        levels.append(np.rint(shown.clip(0, 255)).astype(np.uint8))
    # cutout.write moves the alpha of cloth that cuts itself, which it can only do to plain pixels, and stores it compressed.
    raw, lies = stored(levels, color, color and holes is not None)
    made = MADE[key] = TextureBlob(raw, lies['width'], lies['height'], lies['rd_format_name'], lies['mips']); return made


def solid(rgba, color=False):return texture(np.tile(np.array(rgba, np.float32), (4, 4, 1)), color)


def gold(a):
    """Where a toon texture paints gold trim."""
    r, g, b = np.moveaxis(a, -1, 0); top = a.max(-1); saturation = (top-a.min(-1))/np.maximum(top, 1)
    return (r > 150) & (g > 110) & (r-b > 45) & (g-b > 30) & (saturation < .7) & (r >= g)


def muted(a):
    """a a little less saturated, as the game's textures are."""
    grey = a.mean(-1, keepdims=True); return grey+(a-grey)*.9


def surface(material, a):
    """The (metal, reflectance, occlusion, smoothness) pixels of a cloth material whose colour is a; nothing shades it."""
    out = np.zeros((*a.shape[:2], 4), np.float32); out[..., 1:3] = 255; name = material.name.lower(); top = a.max(-1)
    if not material.toon:
        metal, rough = material.metallic, material.roughness
        if material.metal_map is not None:
            h, w = material.metal_map.shape[:2]; out = np.tile(out[:1, :1], (*np.maximum(a.shape[:2], (h, w)), 1)); near = material.metal_map[np.ix_(np.arange(len(out))*h//len(out), np.arange(out.shape[1])*w//out.shape[1])]/255
            metal, rough = metal*near[..., 2], rough*near[..., 1]
        out[..., 0], out[..., 3] = 215*metal, np.maximum(ROUGHEST, 255*(1-rough))
    elif 'metal' in name:out[..., 0], out[..., 3] = 215, METAL
    elif re.search('plastic|robo|gear', name):out[..., 3] = np.where(top < 90, 150, 175)
    else:trim = gold(a); out[..., 0], out[..., 3] = np.where(trim, 215, 0), np.where(trim, METAL, np.where(top < 90, DARK, PALE))
    return out


def share(values, weights, part):
    """The value that `part` of the weight lies at or below."""
    order = np.argsort(values); up = np.cumsum(weights[order]); return float(values[order][min(np.searchsorted(up, part*up[-1]), len(up)-1)])


def about_eyes(model, decisions):
    """Per decision its skin about her eyes that is seen from the front: ears and a tail may be painted as skin is, and so is the inside of the
    mouth. All of the face's without eyes."""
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


def paleness(colors, area):
    """skin_likeness's `pale` for the skin among the colours: the palest of her own skin still counts as skin in full."""
    mine = skin_likeness(colors, .3) > 0; colors, area = colors[mine], area[mine]
    return min(1., max(.3, .75*share(1-colors.min(-1)/np.maximum(colors.max(-1), 1), area, .1)/.12)) if area.sum() else 1.


def levels(model, materials, decisions):
    """(her skin's median colour, None without skin; skin_likeness's `pale` for it; the brightness of her white cloth)."""
    rows = [(sampled(base_color(materials[model.meshes[d.mesh].material]), model.meshes[d.mesh]), areas(model.meshes[d.mesh])) for d in decisions]
    def of(masks):return tuple(np.concatenate(v) for v in zip(*((c[m], a[m]) for (c, a), m in zip(rows, masks))))
    # One colour for the whole body keeps the parts matching: the face's when it has one.
    colors, area = of(about_eyes(model, decisions))
    if not (skin_likeness(colors, .3) > 0).any():colors, area = of([np.isin(d.kinds, (KINDS.index('face'), KINDS.index('skin'))) for d in decisions])
    pale = paleness(colors, area) if len(area) else 1.; mine = skin_likeness(colors, pale) > .6
    skin = np.array([share(v, area[mine], .5) for v in colors[mine].T]) if mine.any() else None
    cloth = np.concatenate([c[(d.kinds == KINDS.index('cloth')) & ~(skin_likeness(c, pale) > .6)].mean(-1) for d, (c, _) in zip(decisions, rows)])
    return skin, pale, max(190., float(np.percentile(cloth, 96))) if len(cloth) else 255.


def joined(*pictures):
    """The channels of pictures of any size as one picture of the largest."""
    h, w = np.max([a.shape[:2] for a in pictures], 0)
    return np.concatenate([np.atleast_3d(a[np.ix_(np.arange(h)*len(a)//h, np.arange(w)*a.shape[1]//w)]) for a in pictures], -1)


def textures(material, kind, skin, pale, white, shade=None):
    """Slot name -> TextureBlob of one part; skin, pale, white: levels(); shade: the (height, width) picture of its occlusion."""
    if shade is None:shade = np.full((4, 4), 255, np.float32)
    a = base_color(material).astype(np.float32); alpha = cutout.alpha(material)
    if alpha is not None and kind not in ('glass', 'overlay'):a = cutout.filled(a, alpha >= cutout.HALF)
    out = {'_BumpMap': solid(FLAT_NORMAL), **{k: solid(*v) for k, v in {**PAINTED, **NEUTRAL.get(kind, {})}.items()}}
    if kind in ('face', 'skin'):
        k = skin_likeness(a, pale)[..., None] if skin is not None else 0
        if skin is not None:a = a*(1-k)+a*np.clip((BODY if kind == 'skin' else SKIN)/skin, .6, 1.35)*k
        # The alpha of a body texture is its occlusion.
        out['_BaseMap'] = texture(joined(a, shade) if kind == 'skin' else a, True)
    # The alpha of an iris texture is how much it glows.
    elif kind == 'eyes':out['_BaseMap'] = texture(np.concatenate([a*.82, np.full((*a.shape[:2], 1), 10, np.float32)], -1), True)
    elif kind == 'brow':out['_BaseMap'] = texture(a*.9, True)
    elif kind == 'hair':
        out['_BaseMap'], out['_MetallicGlossMap'] = texture(12+muted(a)*.86, True), solid((0, 200, 248, SECOND_HIGHLIGHT))
        # The hair's own programs drop what this mask leaves out.
        if alpha is not None:out['_HairBrowMask'] = texture(np.repeat(alpha[..., None], 4, -1), False, 0)
    elif kind in ('glass', 'overlay'):
        alpha = np.full((*a.shape[:2], 1), 255, np.float32) if material.color is None else material.color[..., 3:].astype(np.float32)
        out['_BaseMap'], out['_MetallicGlossMap'] = texture(np.concatenate([a if kind == 'glass' else a*.9, alpha*material.factor[3]], -1), True), solid((0, 255, 255, 235 if kind == 'glass' else 0))
    else:
        cloth = BLACK+muted(a)*((WHITE-BLACK)/white)
        out['_BaseMap'] = texture(np.concatenate([cloth, alpha[..., None]], -1), True, 3) if kind == 'cut' else texture(cloth, True)
        made = surface(material, a); out['_MetallicGlossMap'] = texture(joined(made[..., :2], shade, made[..., 3]), False)
        if kind == 'emit':out['_EmissionMap'] = texture(shone(material), True)
    if material.normal is not None and kind not in ('eyes', 'face'):
        # glTF's normal maps point up the image, as Unity's do once the rows are turned over.
        out['_BumpMap'] = texture(material.normal, False)
    return out


def painted_hair():
    """The textures of hair whose texture coordinates do not follow its strands: no strand lines, and a weak highlight over the
    one its own texture paints."""
    return {'_LineMap': solid((36, 36, 36, 255)), '_MetallicGlossMap': solid((0, 53, 248, SECOND_HIGHLIGHT))}


def parts(model, decisions, shade=lambda part: None):
    """The model's Parts, their textures converted, in the order they are drawn; lifts the see-through layers off the face. shade: a Part's
    occlusion, as textures() takes it."""
    materials = settled(model); measured = levels(model, materials, decisions); out = {}
    for d in decisions:
        material = model.meshes[d.mesh].material
        for k in np.unique(d.kinds):
            kind = 'cut' if KINDS[k] == 'cloth' and cutout.alpha(materials[material]) is not None else KINDS[k]
            part = out.setdefault((kind, material), Part(f'{kind}{material}', kind, material)); part.pieces.append((d.mesh, d.kinds == k, d.sheet))
    for part in out.values():part.textures = textures(materials[part.material], part.kind, *measured, shade(part))
    layers = sorted((p for p in out.values() if p.kind == 'overlay'), key=lambda p: materials[p.material].order); cutout.lift(model, layers)
    return layers+[p for p in out.values() if p.kind != 'overlay']
