"""How little of the sky reaches the skin and the clothes of a model: the shade the game's artists paint into their occlusion."""
import numpy as np

from . import cutout, images, skeleton
from .parts import KINDS

# Directions a point looks for open sky in.
RAYS = 64
# How finely the surface that closes the sky is covered, in metres on the base character's size.
COVER = .004
# Kind -> (the open sky over a surface, the occlusion the game paints there): the same shares of its characters' surface lie under both.
CLOTH, SKIN = ((0, .1, .45, .82, .98), (20, 98, 192, 232, 244)), ((0, .2, .5, .75, .95), (112, 209, 242, 255, 255))
PAINTED = {'skin': SKIN, 'cloth': CLOTH, 'cut': CLOTH, 'emit': CLOTH}
# Metres of surface on one texel of the baked picture, and the sides it may have.
TEXEL = .004
SIDES = 64, 1024
# How many times too coarse a picture may be: a surface whose every colour is one spot of its texture has no room for more.
CRAMPED = 8
# The most points one covering takes, and the most cells of a picture of the walls: what needs more is covered more coarsely.
POINTS, CELLS = 2**23, 2**24
STEPS = np.array([1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048])


def coarse(corners, step):
    """Step and grids for spread() within POINTS; None for triangles whose sides cannot be measured."""
    with np.errstate(over='ignore', invalid='ignore'):
        edges = corners[:, [2, 0, 1]]-corners[:, [1, 2, 0]]; squares = (edges**2).sum(-1)
        if not np.isfinite(squares).all():return None
    apex = squares.argmax(1); rows = np.arange(len(corners)); long = squares[rows, apex]
    beside = edges[rows, (apex+1) % 3]; high = np.sqrt(np.maximum((beside**2).sum(-1)-(edges[rows, apex]*beside).sum(-1)**2/np.maximum(long, 1e-20), 0))
    length = np.sqrt(long)
    while True:
        along, across = (np.minimum(np.searchsorted(STEPS, v/step), len(STEPS)-1) for v in (length, high))
        if (STEPS[along]*STEPS[across]).sum() <= max(POINTS, len(corners)):return step, spread(apex, along, across)
        step *= 2**.5


def spread(apex, along, across):
    """Yield (triangles, (m, 3) weights of the corners, shares of the area) per grid."""
    n = len(STEPS)
    group = (apex*n+along)*n+across; order = np.argsort(group, kind='stable'); keys, first = np.unique(group[order], return_index=True)
    for key, mine in zip(keys, np.split(order, first[1:])):
        top, a, b = key//n**2, STEPS[key//n % n], STEPS[key % n]; r, t = (v.ravel() for v in np.meshgrid((np.arange(b)+.5)/b, (np.arange(a)+.5)/a, indexing='ij'))
        weights = np.empty((len(r), 3), np.float32); weights[:, top], weights[:, (top+1) % 3], weights[:, (top+2) % 3] = 1-r, r*(1-t), r*t; yield mine, weights, (r/r.sum()).astype(np.float32)


def sky(points, normals, walls, step, stands):
    """How much of the sky over each point the (n, 3, 3) triangles leave open, 0 to 1. stands: (triangles, weights of their corners) ->
    which of these points are no hole."""
    if (grid := coarse(walls, step)) is None:return np.ones(len(points), np.float32)
    step, groups = grid
    cover = np.concatenate([np.einsum('mc,ncd->nmd', w, walls[at])[stands(at, w)].astype(np.float32) for at, w, _ in groups])
    if not len(cover):return np.ones(len(points), np.float32)
    k = np.arange(RAYS)+.5; up = 1-2*k/RAYS; turn = k*np.pi*(3-5**.5); span = float(np.linalg.norm(np.ptp(cover, axis=0))); pixel = max(1.5*step, span/CELLS**.5)
    start, normals = (points+normals*pixel).astype(np.float32), normals.astype(np.float32); seen = np.zeros(len(points), np.float32)
    lib = images.library()
    def visible(ray):
        side = np.cross(ray, np.eye(3, dtype=np.float32)[np.argmin(abs(ray))]); side /= np.linalg.norm(side); plane = side/pixel, np.cross(ray, side)/pixel
        x, y = (cover@axis for axis in plane); left, low = x.min(), y.min(); wide, high = int(x.max()-left)+1, int(y.max()-low)+1
        reach = np.full(wide*high, -np.inf, np.float32); depth = cover@ray
        lib.image_reach(reach.ctypes.data, wide, high, left, low, x.ctypes.data, y.ctypes.data, depth.ctypes.data, len(cover))
        del x, y, depth
        facing = normals@ray; mine = np.flatnonzero(facing > 0); facing, eye = facing[mine], start[mine]
        x, y = np.floor(eye@plane[0]-left).astype(np.int32), np.floor(eye@plane[1]-low).astype(np.int32); inside = (x >= 0) & (x < wide) & (y >= 0) & (y < high)
        # A slanted wall reaches differently far across one pixel.
        slant = np.minimum(np.sqrt(np.maximum(1-facing**2, 0))/facing, 3)*pixel
        light = np.zeros_like(seen); light[mine] = facing*~(inside & (reach[np.where(inside, y*wide+x, 0)] > eye@ray+slant))
        return light
    # Bound the simultaneous projections, depth grids and eye samples. Add each ray in its original order.
    rays = np.stack([np.sqrt(1-up*up)*np.cos(turn), up, np.sqrt(1-up*up)*np.sin(turn)], 1).astype(np.float32)
    per_ray = max(cover.nbytes, len(points)*64)+4*(int(span/pixel)+1)**2
    batch = 1+(160 << 20)//per_ray
    for i in range(0, RAYS, batch):
        for light in images.workers().map(visible, rays[i:i+batch]):seen += light
    return np.minimum(seen*4/RAYS, 1)


def texels(uvs, area, side):
    """(the texel, the triangle, the weights of its corners, the surface) of points covering the (n, 3, 2) triangles; None for
    triangles too large to cover."""
    if (grid := coarse(uvs*side, 1.)) is None:return None
    rows = [(np.repeat(at, len(w)), np.tile(w, (len(at), 1)), (area[at, None]*share).ravel()) for at, w, share in grid[1]]
    triangle, weights, surface = (np.concatenate(c) for c in zip(*rows)); at = np.floor(np.einsum('mc,mcd->md', weights, uvs[triangle])*side).astype(int) % side
    return at[:, 1]*side+at[:, 0], triangle, weights, surface


def picture(texel, values, surface, side):
    """The mean of the points' values on each texel, by their surface; those without a point take the ones' around them."""
    total = np.bincount(texel, surface, side*side); kept = total > 0
    out = np.bincount(texel, surface*values, side*side)/np.maximum(total, 1e-20)
    if not kept.any():return np.full((side, side), 255, np.float32)
    return cutout.filled(out.reshape(side, side, 1).astype(np.float32), kept.reshape(side, side))[..., 0]


class Shade:
    def __init__(self, model, fit, decisions):
        self.model, self.unit = model, float(fit.scale); self.places, self.uvs = np.concatenate([fit.placed(m) for m in model.meshes]), np.concatenate([m.uvs for m in model.meshes])
        self.first = np.cumsum([0]+[len(m.positions) for m in model.meshes]); normals = np.concatenate([m.normals@skeleton.RIG for m in model.meshes]); carriers = fit.carriers()
        nodes, weights = np.concatenate([carriers[m.joints] for m in model.meshes]), np.concatenate([m.weights for m in model.meshes])
        # Where the vertices stand once the arms hang as the game's own do in the pose its artists paint in.
        moves = skeleton.world(fit.rest)@np.linalg.inv(fit.bind); stood, turned = np.zeros_like(self.places), np.zeros_like(self.places)
        for k in range(4):
            move = moves[nodes[:, k]]; stood += weights[:, k:k+1]*(np.einsum('nij,nj->ni', move[:, :3, :3], self.places)+move[:, :3, 3]); turned += weights[:, k:k+1]*np.einsum('nij,nj->ni', move[:, :3, :3], normals)
        turned /= np.maximum(np.linalg.norm(turned, axis=1, keepdims=True), 1e-9); self.open = np.ones(len(stood))
        masks = [cutout.alpha(m) for m in model.materials]
        def of(*kinds):return np.concatenate([model.meshes[d.mesh].triangles[np.isin(d.kinds, [KINDS.index(k) for k in kinds])]+self.first[d.mesh] for d in decisions])
        def stands(at, weights):
            out = np.ones((len(at), len(weights)), bool)
            for i in np.unique(material[at]):
                if masks[i] is None:continue
                mine = material[at] == i; u, v = np.moveaxis(np.einsum('mc,ncd->nmd', weights, self.uvs[walls[at[mine]]]) % 1, -1, 0); h, w = masks[i].shape
                out[mine] = masks[i][(v*h).astype(int).clip(0, h-1), (u*w).astype(int).clip(0, w-1)] >= cutout.HALF
            return out
        # Hair swings: it shades neither the body nor the clothes.
        used, walls = np.unique(of('skin', 'cloth', 'emit')), of('face', 'skin', 'cloth', 'emit'); material = np.repeat([m.material for m in model.meshes], [len(m.positions) for m in model.meshes])[walls[:, 0]]
        if len(used):self.open[used] = sky(stood[used], turned[used], stood[walls], COVER*self.unit, stands)
        self.values = {}

    def __call__(self, part):
        """The picture, 0 to 255, of a part's occlusion, None for a kind that has none. A part of one colour gets a ramp and, as its
        texture coordinates, its place on it."""
        if part.kind not in PAINTED:return None
        curve = PAINTED[part.kind]
        if curve not in self.values:self.values[curve] = np.interp(self.open, *curve)
        value = self.values[curve]
        if all(getattr(self.model.materials[part.material], a) is None for a in ('color', 'metal_map', 'normal', 'emission')):
            for i, mask, _ in part.pieces:
                mesh = self.model.meshes[i]; at = np.unique(mesh.triangles[mask]); mesh.uvs = mesh.uvs.copy(); mesh.uvs[at] = np.stack([(value[self.first[i]+at]+.5)/256*.96+.02, np.full(len(at), .5)], 1)
            return np.tile(((np.arange(256)+.5)/256-.02)/.96*256-.5, (4, 1)).clip(0, 255)
        t = np.concatenate([self.model.meshes[i].triangles[mask]+self.first[i] for i, mask, _ in part.pieces])
        p, uv = self.places[t], self.uvs[t]; area = np.linalg.norm(np.cross(p[:, 1]-p[:, 0], p[:, 2]-p[:, 0]), axis=1); a, b = uv[:, 1]-uv[:, 0], uv[:, 2]-uv[:, 0]
        side = np.sqrt(area.sum()/max(abs(a[:, 0]*b[:, 1]-a[:, 1]*b[:, 0]).sum(), 1e-9))/(TEXEL*self.unit)
        if side > CRAMPED*SIDES[1]:return None
        side = int(np.clip(2**np.ceil(np.log2(max(side, 1))), *SIDES))
        if (covered := texels(uv, area, side)) is None:return None
        texel, at, w, surface = covered; return picture(texel, (value[t][at]*w).sum(1), surface, side)
