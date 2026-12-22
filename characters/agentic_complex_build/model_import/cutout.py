"""Materials that are cut out or lie over others."""
import struct

import numpy as np

from .. import outfit_compose
from .images import halved, stored
from .model import bad_model

# The least alpha that is kept in the textures the kit makes: what 0.5, the game's own threshold, is of 255.
HALF = 128
# The queue of the game's cloth that drops what its colour's alpha leaves under a threshold.
CLIPPED = 2450
# The place of that threshold in the UnityPerMaterial block of the depth and shadow programs.
THRESHOLD = 36
# How far each see-through layer is lifted off the one under it, in metres.
LIFT = 2e-4
# Unity's names of stencil tests.
EQUAL, NOT_EQUAL = 3., 6.


def moved(alpha, old, new):
    """uint8 alpha whose least kept value `old` becomes `new`, the values on both sides of it stretched to fit."""
    a = np.asarray(alpha, np.float32); over = new+(a-old)*(255-new)/max(255-old, 1e-6); under = a*new/max(old, 1e-6)
    return np.where(a >= old, np.ceil(over-1e-3).clip(new, 255), np.floor(under).clip(0, new-1)).astype(np.uint8)


def alpha(material):
    """The (height, width) uint8 alpha that cuts a material out, HALF its least kept value; None for one that has no holes. A kind that
    cannot be see-through is cut where a 'blend' material is half clear."""
    if material.alpha == 'opaque' or material.color is None:return None
    a = material.color[..., 3]*float(material.factor[3]); least = 255*(material.cutoff if material.alpha == 'mask' else .5)
    return moved(a, least, HALF) if (a < least).any() else None


def covered(level, channel, share):
    """A mip whose `channel` is scaled so that `share` of it is HALF or more, or a thin strand would vanish from afar."""
    least = np.quantile(level[..., channel], 1-share, method='lower'); out = level.copy(); out[..., channel] *= HALF/max(float(least), 1); return out


def filled(color, kept):
    """(height, width, 3) color with the texels that are not kept in the colour of the kept ones around them, for filtering mixes them in."""
    weight = kept[..., None].astype(np.float32); chain = [(color*weight, weight)]
    while max(chain[-1][1].shape[:2]) > 1:chain.append(tuple(halved(v) for v in chain[-1]))
    out = chain[-1][0]
    for sums, weight in reversed(chain):
        h, w = weight.shape[:2]; under = out[np.ix_(np.minimum(np.arange(h)//2, len(out)-1), np.minimum(np.arange(w)//2, out.shape[1]-1))]
        out = np.where(weight > 0, sums/np.maximum(weight, 1e-9), under)
    return np.where(kept[..., None], color, out)


def thickened(kept):
    """kept with every line under three texels a texel wider on both sides: the renderers read a mask's nearest texel and it has no mips.
    A gap as thin stays open."""
    def near(a, join):return join.reduce([np.roll(a, (y, x), (0, 1)) for y in (-1, 0, 1) for x in (-1, 0, 1)])
    def thin(a):return a & ~near(near(a, np.logical_and), np.logical_or)
    return kept | near(thin(kept), np.logical_or) & ~thin(~kept)


def lift(model, layers):
    """Move each of the see-through parts, the lowest first, off the surface it lies on and off the part before it."""
    for k, part in enumerate(layers):
        for i, mask, _ in part.pieces:
            mesh = model.meshes[i]; at = np.unique(mesh.triangles[mask]); mesh.positions = mesh.positions.copy(); mesh.positions[at] += mesh.normals[at]*LIFT*(k+1)


def threshold(work, draw):
    """The alpha under which a draw of clipped cloth drops a pixel, as the least kept of 255."""
    block = next(r for r in draw['resources'] if 'UnityPerMaterial' in r['names'] and r.get('file'))
    return int(struct.unpack_from('<f', work.read_blob(block), THRESHOLD)[0]*255)+1


def testable(state):
    """The native state of a draw with a mask: one that is drawn where a stencil bit is not its own tests for the other value instead. The
    mask takes a bit of the stencil, beside which the renderers can only test for equal, greater or always."""
    test, fields = state['stencil']['stencilOp'], state['fields']; bits = int(fields['stencilReadMask'])
    if test['comp'] != NOT_EQUAL:return state
    if bits.bit_count() != 1 or any(test[k] for k in ('pass', 'fail', 'zFail')):raise bad_model('stencil')
    return dict(state, fields=dict(fields, stencilRef=float(~int(fields['stencilRef']) & bits)), stencil=dict(state['stencil'], stencilOp=dict(test, comp=EQUAL)))


def write(work, model, drawn):
    """Add their masks to the draws of the package copy `work`; drawn: (kit part, its mesh, the index file of its draws) each."""
    for part, name, block in drawn:
        packed = {}
        def mine(d):return d['mesh'] == name and d['indices']['file'] == block
        draws = [(i, d) for i, d in enumerate(work.source['draws']) if mine(d)]
        if part.kind == 'overlay':
            # Only the colour of a layer is drawn: no outline, no depth, no shadow.
            gone = {i for i, d in draws if d['pass_name'] != 'ForwardLit'}
            for p in work.graph['passes']:
                if 'draws' in p:p['draws'] = [i for i in p['draws'] if i not in gone]
                if 'geometry' in p:p['geometry'] = [g for g in p['geometry'] if not mine(g)]
            continue
        holes = None if part.kind == 'glass' else alpha(model.materials[part.material])
        if holes is None:continue
        depth = next(d for _, d in draws if d['pass_name'] == 'PreGBuffer'); clipped = part.kind == 'cut' and depth['queue'] == CLIPPED
        if part.kind == 'cut':
            least = threshold(work, depth) if clipped else HALF
            for d in [d for _, d in draws]+[g for p in work.graph['passes'] for g in p.get('geometry', []) if mine(g)]:
                for r in d['resources']:
                    if '_BaseMap' not in r['names']:continue
                    if r['file'] not in packed:
                        pixels = np.frombuffer(work.read_blob(r), np.uint8).reshape(-1, 4).copy()
                        if least != HALF:pixels[:, 3] = moved(pixels[:, 3], HALF, least)
                        raw, row = stored([pixels[m['offset']//4:][:m['width']*m['height']].reshape(m['height'], m['width'], 4) for m in r['texture']['mips']], True)
                        packed[r['file']] = work.put(raw, outfit_compose.texture_entry(name, r), r), row
                    kept, row = packed[r['file']]; r.update(kept, texture=dict(r['texture'], **row))
        def masked(d):return any('_HairBrowMask' in r['names'] for r in d['resources'])
        own = clipped or masked(depth); left = {}
        for i, d in draws:
            # A draw that only colours what the depth pass left is cut with it.
            if not (masked(d) or own and (d is depth or d['native_state']['fields']['zTest'] == 3)):left[i] = d
        if not left:continue
        raw, lies = stored([np.repeat(np.where(thickened(holes >= HALF), 255, 0).astype(np.uint8)[::-1, :, None], 4, -1)], False)
        record = dict(work.put(raw, outfit_compose.entries(name)+'.cutout.tex'), channel=3, threshold=.5, texture=lies)
        # A frame may replace a draw's state.
        for row in [*left.values(), *(o for o in work.graph['frame_inputs']['state_overrides'] if o['draw_index'] in left)]:row['native_state'] = testable(row['native_state'])
        for d in left.values():d['cutout'] = record
