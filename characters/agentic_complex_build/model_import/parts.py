"""What each piece of a model is: every triangle gets a kind, and every decision keeps its reason."""
from dataclasses import dataclass
import re

import numpy as np

KINDS = ('face', 'skin', 'eyes', 'brow', 'hair', 'cloth', 'emit', 'glass')
# A gaze expression moves an iris by more than this (metres).
GAZE_MOVES = 5e-4


@dataclass
class Decision:
    """One mesh's triangles by kind."""
    mesh: int
    # A kind (index into KINDS) a triangle.
    kinds: np.ndarray
    # Triangles of an open sheet, seen from both sides.
    sheet: np.ndarray
    reason: str


def skin_likeness(rgb):
    """0 to 1: how much each colour (…, 3; 0 to 255) looks like an anime character's skin."""
    r, g, b = np.moveaxis(rgb, -1, 0); top = np.maximum(rgb.max(-1), 1); saturation = (top-rgb.min(-1))/top
    def ramp(v):return np.clip(v, 0, 1)
    return ramp((top-120)/40)*ramp((saturation-.07)/.05)*ramp((.62-saturation)/.1)*ramp((g-b+14)/10)*ramp((r-g)/8)


def srgb(linear):
    """0 to 1 linear light as 0 to 1 sRGB."""
    linear = np.asarray(linear, float); return np.where(linear <= .0031308, 12.92*linear, 1.055*np.maximum(linear, 1e-9)**(1/2.4)-.055)


def base_color(material):
    """(height, width, 3) float pixels, 0 to 255 sRGB, of the material's colour texture times its factor."""
    factor = srgb(material.factor[:3])
    return np.tile(factor*255, (8, 8, 1)) if material.color is None else material.color[..., :3]*factor


def sampled(pixels, mesh):
    """The colour at each triangle's middle."""
    uv = mesh.uvs[mesh.triangles].mean(1) % 1; h, w = pixels.shape[:2]
    return pixels[(uv[:, 1]*h).astype(int).clip(0, h-1), (uv[:, 0]*w).astype(int).clip(0, w-1)]


def components(mesh):
    """(each triangle's connected piece, whether it has an edge no other triangle shares); vertices at one place are one."""
    _, vertex = np.unique(np.round(mesh.positions, 4), axis=0, return_inverse=True); t = vertex.reshape(-1)[mesh.triangles]
    edges = np.concatenate([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]]); root = np.arange(vertex.max()+1)
    while True:
        low = np.minimum(root[edges[:, 0]], root[edges[:, 1]]); new = root.copy()
        np.minimum.at(new, edges[:, 0], low); np.minimum.at(new, edges[:, 1], low); new = new[new]
        if (new == root).all():break
        root = new
    _, edge, count = np.unique(np.sort(edges, 1), axis=0, return_inverse=True, return_counts=True)
    return np.unique(root[t[:, 0]], return_inverse=True)[1].reshape(-1), (count[edge.reshape(-1)] == 1).reshape(3, -1).any(0)


def glows(material):
    """Whether a material adds light of its own: files name black textures and textures times nothing too."""
    return bool(material.emission_factor.any()) and (material.emission is None or bool((material.emission[..., :3] > 8).any()))


def head_bones(model):
    """The head bone and every bone under it."""
    under = np.zeros(len(model.bones), bool)
    for i, bone in enumerate(model.bones):under[i] = i == model.humanoid['head'] or bone.parent >= 0 and under[bone.parent]
    return under


def decide(model):
    """A Decision per mesh that is drawn: by the material's name and type first, then by the skin colour of each connected piece."""
    under_head, out = head_bones(model), []
    for i, mesh in enumerate(model.meshes):
        # An expression's prop that waits shrunk to a point.
        if not len(mesh.triangles) or np.ptp(mesh.positions, axis=0).max() < .001:continue
        material = model.materials[mesh.material]; name = material.name.lower(); n = len(mesh.triangles)
        p = mesh.positions[mesh.triangles]; area = np.linalg.norm(np.cross(p[:, 1]-p[:, 0], p[:, 2]-p[:, 0]), axis=1)
        piece, open_edge = components(mesh); total = np.maximum(np.bincount(piece, area), 1e-12)
        def share(flag):return (np.bincount(piece, area*flag)/total)[piece]
        on_head = (mesh.weights*under_head[mesh.joints]).sum(1).mean() > .9
        def skin():return share(skin_likeness(sampled(base_color(material), mesh)) > .5)
        if material.alpha == 'blend' or 'glass' in name:kinds, reason = 'glass', 'see-through material'
        elif re.search('brow|lash|eyeline|eyelid', name):kinds, reason = 'brow', 'material name'
        elif re.search('eye.?white|sclera', name):kinds, reason = 'face', 'material name'
        elif re.search('eye|iris', name):kinds, reason = 'eyes', 'material name'
        elif 'hair' in name:kinds, reason = 'hair', 'material name'
        elif re.search('teeth', name):kinds, reason = 'cloth', 'material name'
        elif re.search('mouth|tongue|(?<![a-z])lips?(?![a-z])', name):kinds, reason = 'face', 'material name'
        elif glows(material) or 'emit' in name:kinds, reason = 'emit', 'it glows'
        elif mesh.morphs and on_head:kinds, reason = np.where(skin() > .35, 'face', 'cloth'), 'expression mesh, split by skin colour'
        elif not material.toon:kinds, reason = 'cloth', 'realistic material'
        else:kinds, reason = np.where(skin() > .55, 'skin', 'cloth'), 'split by skin colour'
        kinds = np.broadcast_to(kinds, n).copy()
        moves = mesh.gaze[mesh.triangles].min(1) > GAZE_MOVES
        if moves.any():
            iris = share(moves) > .9; reason += ', irises by gaze'
            # An eye material's lashes and lids do not move with the gaze.
            if (kinds == 'eyes').all():kinds = np.where(iris, 'eyes', 'brow')
            else:kinds = np.where(iris & np.isin(kinds, ('face', 'cloth')), 'eyes', kinds)
        sheet = material.two_sided & (share(open_edge) > 0) & (kinds != 'face')
        out.append(Decision(i, np.array([KINDS.index(k) for k in kinds]), sheet, reason))
    return out
