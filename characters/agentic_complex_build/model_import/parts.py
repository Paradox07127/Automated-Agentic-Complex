"""What each piece of a model is: every triangle gets a kind, and every decision keeps its reason."""
from dataclasses import dataclass, replace
import re

import numpy as np

from . import cutout
from .images import library, resized
from .model import bad_model, below

KINDS = ('face', 'skin', 'eyes', 'brow', 'hair', 'cloth', 'emit', 'glass', 'overlay')
# A gaze expression moves an iris by more than this (metres).
GAZE_MOVES = 5e-4
# A see-through layer painted on the face lies closer to it than this (metres); a lens stands off.
ON_FACE = 4e-3


def words(names):
    """A pattern of whole English words in a lowered name."""
    return f'(?<![a-z])(?:{names})(?![a-z])'


# What a material's name says it is, in English, Japanese and Chinese; the first that matches.
LINES = words('(eye)?(brow|lash)(e?s)?')+'|eye.?(line|lid|wing|crease)|眉|まつ|マツ|睫|アイライン|二重'
WHITES = 'eye.?white|sclera|白目|目白|眼白'
ON_TOP = 'eye.?(high|light|extra|trans|shadow)|highlight|blush|cheek|makeup|freckle|ハイライト|高光|頬|ほほ|照れ|チーク|腮红|shadow|影'
EYES = words('(left|right|[lr])?eyes?(balls?)?|iris(es)?')+'|目|瞳|眼(?![鏡镜帯罩])|虹彩'
HAIR = words('(front|back|side)?hairs?(front|back|side)?')+'|髪|髮|发(?![光饰夹带箍卡簪绳圈])|ヘア|刘海|鬓|鬢|辫|辮|马尾|馬尾'
# Fur, which a see-through material leaves soft at its edge.
FUR = words('tails?|furs?')+'|尾|しっぽ|シッポ|耳毛|绒|絨|ファー'
MOUTH = 'mouth|(?<![a-z])tongue(?!.*inset)|(?<![a-z])lips?(?![a-z])|(?<!袖)口(?!袋)|舌|唇'
FACE = '^(顔|頭|脸|臉|面部|颜)|'+words('face(skin)?')
SKIN = '肌|皮肤|皮膚|素体|手足|裸足'
# Of a toon material so named, what no skin colour lies on is a painted stocking or glove.
ENGLISH_SKIN = words('(body|face)?skins?')
# Of a material so named, what is as pale as her face is skin.
HERS = 'skin|^(body|身体)$'
WORN = '(?<![a-z])cloth|cardigan|jacket|blazer|coat|skirt|shirt|dress|pants|trousers|shoe|boot|glove|sock|button|ribbon|clip|metal|necklace|金属|金屬|メタル|トップス|ボトムス|スカート|シャツ|ズボン|パンツ|服|衣|裙|裤|靴|鞋|袜|帽|リボン|袖|领|領|环|環|饰|飾'
# The largest share of the model's surface that a lamp takes.
LAMP = .02


@dataclass
class Decision:
    """One mesh's triangles by kind."""
    mesh: int
    # A kind (index into KINDS) a triangle.
    kinds: np.ndarray
    # Triangles of an open sheet, seen from both sides.
    sheet: np.ndarray
    reason: str
    piece: np.ndarray


def skin_likeness(rgb, pale=1.):
    """0 to 1: how much each colour (…, 3; 0 to 255) looks like an anime character's skin; pale: under 1 for a paler one."""
    r, g, b = np.moveaxis(rgb, -1, 0); top = np.maximum(np.maximum(r, g), np.maximum(b, 1)); saturation = (top-np.minimum(np.minimum(r, g), b))/top
    def ramp(v):return np.clip(v, 0, 1)
    return ramp((top-120)/40)*ramp((saturation-.07*pale)/(.05*pale))*ramp((.62-saturation)/.1)*ramp((g-b+14)/10)*ramp((r-g)/8)


def share(values, weights, part):
    """The value that `part` of the weight lies at or below."""
    order = np.argsort(values); up = np.cumsum(weights[order]); return float(values[order][min(np.searchsorted(up, part*up[-1]), len(up)-1)])


def paleness(colors, area):
    """skin_likeness's `pale`: the palest of her own skin still counts as skin in full."""
    mine = skin_likeness(colors, .3) > 0; colors, area = colors[mine], area[mine]
    return min(1., max(.3, .75*share(1-colors.min(-1)/np.maximum(colors.max(-1), 1), area, .1)/.12)) if area.sum() else 1.


def srgb(linear):
    """0 to 1 linear light as 0 to 1 sRGB."""
    linear = np.asarray(linear, float); return np.where(linear <= .0031308, 12.92*linear, 1.055*np.maximum(linear, 1e-9)**(1/2.4)-.055)


def linear(srgb):
    return np.where(srgb <= .04045, srgb/12.92, ((srgb+.055)/1.055)**2.4)


WHITE = np.full((8, 8, 4), 255, np.uint8)
LIGHT = linear(np.arange(256)/255)


def tint(factor):
    """For each byte and channel, its sRGB brightness after applying the linear factor."""
    return 255*srgb(LIGHT[:, None]*factor[:3])


def tinted(pixels, factor):
    return tint(factor)[pixels[..., :3], np.arange(3)]


def base_color(material):
    pixels = WHITE if material.color is None else np.ascontiguousarray(material.color)
    table = tint(material.factor).astype(np.float32)
    out = np.empty((*pixels.shape[:2], 3), np.float32)
    library().image_tint(pixels.ctypes.data, pixels.size//4, table.ctypes.data, out.ctypes.data)
    return out


def sampled(material, mesh, light=False):
    """The colour, or the light, at each triangle's middle, 0 to 255 sRGB."""
    pixels, factor = (material.emission, material.emission_factor) if light else (material.color, material.factor)
    if pixels is None:pixels = WHITE
    uv = mesh.uvs[mesh.triangles].mean(1) % 1; h, w = pixels.shape[:2]
    return tinted(pixels[(uv[:, 1]*h).astype(int).clip(0, h-1), (uv[:, 0]*w).astype(int).clip(0, w-1)], factor)


def joined(count, edges):
    """Each of `count` things' group, by the pairs of them that belong together."""
    root = np.arange(count)
    while True:
        low = np.minimum(root[edges[:, 0]], root[edges[:, 1]]); new = root.copy()
        np.minimum.at(new, edges[:, 0], low); np.minimum.at(new, edges[:, 1], low); new = new[new]
        if (new == root).all():return np.unique(root, return_inverse=True)[1].reshape(-1)
        root = new


def components(mesh):
    """(each triangle's connected piece, whether it has an edge no other triangle shares); vertices at one place are one."""
    points = np.round(mesh.positions, 4); order = np.lexsort(points.T[::-1]); sorted_points = points[order]
    vertex = np.empty_like(order); vertex[order] = np.cumsum(np.r_[False, (sorted_points[1:] != sorted_points[:-1]).any(1)])
    t = vertex[mesh.triangles]
    edges = np.concatenate([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]]); root = joined(vertex.max()+1, edges)
    a, b = edges.T
    _, edge, count = np.unique(np.minimum(a, b)*len(root)+np.maximum(a, b), return_inverse=True, return_counts=True)
    return np.unique(root[t[:, 0]], return_inverse=True)[1].reshape(-1), (count[edge.reshape(-1)] == 1).reshape(3, -1).any(0)


def areas(mesh):
    """Twice each triangle's area."""
    p = mesh.positions[mesh.triangles]; return np.linalg.norm(np.cross(p[:, 1]-p[:, 0], p[:, 2]-p[:, 0]), axis=1)


def shone(material):
    return tinted(WHITE if material.emission is None else material.emission, material.emission_factor)


def lit(material):
    """A material whose light is part of its colour."""
    color, glow = (WHITE if a is None else a for a in (material.color, material.emission)); h, w = np.maximum(color.shape[:2], glow.shape[:2])
    def light(pixels, factor):
        table = linear(tint(factor)/255)
        return table[resized(pixels, h, w)[..., :3], np.arange(3)]
    # What is too bright keeps its hue.
    both = light(color, material.factor)+light(glow, material.emission_factor); out = np.full((h, w, 4), 255, np.uint8); out[..., :3] = np.rint(255*srgb(both/np.maximum(both.max(-1, keepdims=True), 1)))
    if material.color is not None:out[..., 3] = resized(material.color, h, w)[..., 3]
    return replace(material, color=out, factor=np.array([1, 1, 1, material.factor[3]]))


def settled(model):
    """The model's materials, of which only what glows keeps its light: a few bright spots, or a small bright piece that is no skin."""
    if (made := getattr(model, 'settled', None)) is not None:return made
    if not any(m.emission_factor.any() for m in model.materials):return model.materials
    used, out = {}, []
    for mesh in model.meshes:used.setdefault(mesh.material, []).append((mesh, areas(mesh)))
    size = {i: sum(a.sum() for _, a in rows) for i, rows in used.items()}; whole = sum(size.values())
    def same(i):
        """The surface under material i's one colour of light."""
        m = model.materials[i]; return size[i] if m.emission is not None else sum(size[j] for j in used if model.materials[j].emission is None and np.array_equal(model.materials[j].emission_factor, m.emission_factor))
    for i, m in enumerate(model.materials):
        if m.emission_factor.any():
            rows = used.get(i, ()); area = np.concatenate([[0], *(a for _, a in rows)]); light = np.concatenate([[0], *(sampled(m, mesh, True).max(-1) for mesh, _ in rows)])
            spots = m.emission is not None and area[light > 8].sum() <= .5*area.sum() and (light > 64).any()
            if not (spots or i in used and same(i) <= LAMP*whole and np.median(light[1:]) > 64 and
                    np.median(np.concatenate([skin_likeness(sampled(m, mesh)) for mesh, _ in rows])) < .5):
                m = replace(lit(m) if area[light > 8].sum() > .5*area.sum() and m.emission is not None else m, emission=None, emission_factor=np.zeros(3))
        out.append(m)
    if getattr(model, 'grown', False):model.settled = out
    return out


def expressive(mesh):
    return any(len(at) for at, _ in mesh.morphs.values())


def on_face(model, mesh, under_head):
    """Whether a see-through mesh of the head is part of the face: an expression moves it, or it lies on the solid surface."""
    if expressive(mesh):return True
    solid = [m.positions[(m.weights*under_head[m.joints]).sum(1) > .9] for m in model.meshes if model.materials[m.material].alpha != 'blend' and 'hair' not in model.materials[m.material].name.lower()]
    solid = np.concatenate([np.zeros((0, 3)), *solid]); mine = mesh.positions[::len(mesh.positions)//200+1]
    return len(solid) > 0 and float(np.median([np.linalg.norm(solid-p, axis=1).min() for p in mine])) < ON_FACE


def lowered(material):
    return re.sub('(?<=[a-z0-9])(?=[A-Z])', '_', material.name).lower()


def decide(model):
    """A Decision per drawn mesh: by the material's name, place and type first, then by the skin colour of each connected piece."""
    if (decisions := getattr(model, 'decisions', None)) is not None:return decisions
    under_head, materials, out = below(model.bones, model.humanoid['head']), settled(model), []
    def carried(mesh):return (mesh.weights*under_head[mesh.joints]).sum(1).mean() > .9
    def pale():
        """The paleness of the faces decided so far."""
        faces = [(sampled(materials[m.material], m)[on], areas(m)[on]) for d in out if (on := d.kinds == KINDS.index('face')).any() for m in [model.meshes[d.mesh]]]
        return paleness(*map(np.concatenate, zip(*faces))) if faces else 1.
    # What is split by her face's paleness comes after her face.
    def split(at):
        mesh = model.meshes[at]; material = materials[mesh.material]; name = lowered(material); on_head = carried(mesh); face = on_head and (re.search(FACE, name) or material.game and material.game.part == 'face')
        return not on_head, bool(re.search(HERS, name) and not face), not (face or expressive(mesh))
    for i in sorted(range(len(model.meshes)), key=split):
        mesh = model.meshes[i]
        # An expression's prop that waits shrunk to a point.
        if not len(mesh.triangles) or np.ptp(mesh.positions, axis=0).max() < .001:continue
        material = materials[mesh.material]; holes = cutout.alpha(material)
        if holes is not None and holes.max() < (cutout.HALF if material.alpha == 'mask' else 1):continue
        name = lowered(material); n = len(mesh.triangles)
        area, layer = areas(mesh), material.alpha == 'blend'
        piece, open_edge = components(mesh); total = np.maximum(np.bincount(piece, area), 1e-12)
        def portion(flag):return (np.bincount(piece, area*flag)/total)[piece]
        on_head = carried(mesh); painted = material.game and material.game.part
        def skin(pale=1.):return portion(skin_likeness(sampled(material, mesh), pale) > .5)
        # The body's skin material with stockings painted on it is one piece.
        some = .1 if 'skin' in name else .55
        if 'glass' in name:kinds, reason = 'glass' if layer else 'cloth', 'material name'
        elif re.search(LINES, name):kinds, reason = 'overlay' if layer else 'brow', 'material name'
        elif layer and re.search(ON_TOP, name):kinds, reason = 'overlay', 'material name'
        elif re.search(WHITES, name):kinds, reason = 'face', 'material name'
        elif re.search(EYES, name) or painted == 'iris':kinds, reason = 'eyes', 'material name'
        # Hair is cut out by its alpha: a veil of one that is thin all over is none.
        elif (re.search(HAIR, name) or painted == 'hair' or layer and re.search(FUR, name)) and (holes is None or holes.max() >= cutout.HALF):kinds, reason = 'hair', 'material name'
        elif re.search('teeth|歯|牙', name):kinds, reason = 'cloth', 'material name'
        elif re.search(MOUTH, name):kinds, reason = 'overlay' if layer else 'face', 'material name'
        elif layer and on_head and on_face(model, mesh, under_head):kinds, reason = 'overlay', 'see-through layer on the face'
        elif layer:kinds, reason = 'glass', 'see-through material'
        elif material.emission_factor.any() or 'emit' in name:kinds, reason = np.where(skin() > .55, 'face' if expressive(mesh) and on_head else 'skin', 'emit'), 'it glows'
        elif re.search(WORN, name) and 'skin' not in name or painted == 'cloth':kinds, reason = 'cloth', 'material name'
        elif (re.search(FACE, name) or painted == 'face') and on_head:kinds, reason = 'face', 'material name'
        elif re.search(SKIN, name) or painted == 'body':kinds, reason = 'skin', 'material name'
        elif expressive(mesh) and on_head:kinds, reason = np.where(skin() > .35, 'face', 'cloth'), 'expression mesh, split by skin colour'
        elif not material.toon and re.search(ENGLISH_SKIN, name):kinds, reason = 'skin', 'material name'
        elif not material.toon:kinds, reason = 'cloth', 'realistic material'
        else:
            # The rest of a material that is mostly skin may be as pale as her face too.
            hers = re.search(HERS, name) or np.average(skin() > some, weights=np.maximum(area, 1e-12)) > .5
            kinds, reason = np.where(skin(pale() if hers else 1.) > some, 'skin', 'cloth'), 'split by skin colour'
        kinds = np.broadcast_to(kinds, n).copy()
        moves = mesh.gaze[mesh.triangles].min(1) > GAZE_MOVES
        if moves.any():
            iris = portion(moves) > .9; reason += ', irises by gaze'
            # An eye material's lashes and lids do not move with the gaze.
            if (kinds == 'eyes').all():kinds = np.where(iris, 'eyes', np.where(portion(sampled(material, mesh).mean(-1) > 150) > .5, 'face', 'brow'))
            else:kinds = np.where(iris & np.isin(kinds, ('face', 'cloth')), 'eyes', kinds)
        if holes is not None and not np.isin(kinds, ('glass', 'overlay')).all():reason += ', cut out by its alpha'
        sheet = material.two_sided & (portion(open_edge) > 0) & (kinds != 'face')
        indices = np.fromiter(map(KINDS.index, kinds.tolist()), int, n)
        out.append(Decision(i, indices, sheet, reason, piece))
    # What only a switch shows is off at first, and she cannot stand in nothing.
    off = {m for s in model.switches for m in s.shows}
    if all(model.meshes[d.mesh].material in off for d in out):raise bad_model('no_mesh')
    out.sort(key=lambda d: d.mesh)
    if getattr(model, 'grown', False):model.decisions = out
    return out
