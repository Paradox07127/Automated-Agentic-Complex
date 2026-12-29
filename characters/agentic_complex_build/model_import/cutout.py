"""Materials that are cut out or lie over others."""
import copy
import struct

import numpy as np

from .. import outfit_compose
from .images import halved, stored
from .model import bad_model

# The least alpha that is kept in the textures the kit makes: what 0.5, the game's own threshold, is of 255.
HALF = 128
# The queue of the game's cloth that drops what its colour's alpha leaves under a threshold.
CLIPPED = 2450
# The queue of its see-through cloth.
SEE_THROUGH = 3000
# The place of that threshold in the UnityPerMaterial block of the depth and shadow programs.
THRESHOLD = 36
# The places in that block of the cloth's colour program that say its light is taken times its alpha and its surface is see-through.
PREMULTIPLIED, SEE_THROUGH_SURFACE = 24, 32
# The depth test of a frame's state overrides, whose depth is 1 at the camera.
NEARER = 7.
# How far each see-through layer is lifted off the one under it, in metres.
LIFT = 2e-4
# Unity's names of stencil tests.
EQUAL, NOT_EQUAL = 3., 6.


def moved(alpha, old, new):
    """uint8 alpha whose least kept value `old` becomes `new`, the values on both sides of it stretched to fit."""
    a = np.asarray(alpha, np.float32); over = new+(a-old)*(255-new)/max(255-old, 1e-6); under = a*new/max(old, 1e-6)
    return np.where(a >= old, np.ceil(over-1e-3).clip(new, 255), np.floor(under).clip(0, new-1)).astype(np.uint8)


def alpha(material):
    """The uint8 alpha that cuts a material out, HALF its least kept value; None for one that has no holes."""
    if material.alpha == 'opaque':return None
    pixels = np.full((8, 8), 255, np.uint8) if material.color is None else material.color[..., 3]
    a = np.arange(256)*float(material.factor[3]); least = 255*(material.cutoff if material.alpha == 'mask' else .5)
    if a[pixels.min() if material.factor[3] >= 0 else pixels.max()] >= least:return None
    return moved(a, least, HALF)[pixels]


def covered(level, channel, share):
    """A mip whose `channel` is scaled so that about `share` of it is HALF or more, or a thin strand would vanish from afar."""
    if share in (0, 1):return level
    # Scaled to HALF, the k-th value keeps those that round up to it as well.
    out = level.copy(); want = share*out[..., channel].size; a = np.sort(out[..., channel], axis=None); a = a[a > 0]; kept = len(a)-np.searchsorted(a, a*((HALF-.5)/HALF)); k = abs(kept-want).argmin()
    # To keep none may be the nearest.
    out[..., channel] *= HALF/a[k] if abs(kept[k]-want) <= want else (HALF-1)/a[-1]; return out


def filled(color, kept):
    """color with the texels that are not kept in the colour of the kept ones around them, for filtering mixes them in."""
    weight = kept[..., None].astype(np.float32); sums = color*weight; chain = []
    while max(weight.shape[:2]) > 1:
        sums, weight = halved(sums), halved(weight); chain.append((sums, weight))
    out = sums
    def under(h, w):return out[np.ix_(np.minimum(np.arange(h)//2, len(out)-1), np.minimum(np.arange(w)//2, out.shape[1]-1))]
    for sums, weight in reversed(chain):out = np.where(weight > 0, sums/np.maximum(weight, 1e-9), under(*weight.shape[:2]))
    return np.where(kept[..., None], color, under(*kept.shape))


def thickened(kept):
    """kept with every line under three texels a texel wider: the renderers read a mask's nearest texel and it has no mips."""
    def near(a, join):return join.reduce([np.roll(a, (y, x), (0, 1)) for y in (-1, 0, 1) for x in (-1, 0, 1)])
    def thin(a):return a & ~near(near(a, np.logical_and), np.logical_or)
    return kept | near(thin(kept), np.logical_or) & ~thin(~kept)


def lift(model, layers):
    """Move each see-through part, the lowest first, off the surface it lies on and off the part before it."""
    for k, part in enumerate(layers):
        for i, mask, _ in part.pieces:
            mesh = model.meshes[i]; at = np.unique(mesh.triangles[mask]); mesh.positions = mesh.positions.copy(); mesh.positions[at] += mesh.normals[at]*LIFT*(k+1)


def threshold(work, draw):
    """The alpha under which a draw of clipped cloth drops a pixel, as the least kept of 255."""
    block = next(r for r in draw['resources'] if 'UnityPerMaterial' in r['names'] and r.get('file'))
    return min(int(struct.unpack_from('<f', work.read_blob(block), THRESHOLD)[0]*255)+1, 255)


def testable(state):
    """The state of a draw with a mask, which takes a stencil bit: beside it the renderers can only test for equal, greater or always."""
    sides = {'common': ('stencilOp',), 'separate': ('stencilOpFront', 'stencilOpBack')}.get(state.get('stencilMode', 'common'))
    if sides is None:raise bad_model('stencil')
    fields = state['fields']; bits = int(fields['stencilReadMask']); unequal = [k for k in sides if state['stencil'][k]['comp'] == NOT_EQUAL]
    if not unequal:return state
    # The sides share one reference: another side may only ignore it.
    if bits.bit_count() != 1 or any(state['stencil'][s][k] for s in unequal for k in ('pass', 'fail', 'zFail')) or any(state['stencil'][s]['comp'] not in (0, 1, 8) for s in sides if s not in unequal):
        raise bad_model('stencil')
    return dict(state, fields=dict(fields, stencilRef=float(~int(fields['stencilRef']) & bits)), stencil=dict(state['stencil'], **{s: dict(state['stencil'][s], comp=EQUAL) for s in unequal}))


def strays(work, kind, mesh):
    """The materials of the pieces of the base's mesh other than the one a kind borrows: a clone has the draws of all."""
    rows = [(d['indices']['file'], d['material']) for d in work.source['draws'] if d['mesh'] == mesh and d['pass_name'] == 'ForwardLit']
    mine = next((piece for piece, material in rows if kind in material), None); return {m for piece, m in rows if mine is not None and piece != mine}


def cleared(work, mine):
    """Draw the solid cloth `mine` accepts as the game's see-through cloth is: by its own colour program, after all that is solid."""
    inputs, forward = work.graph['frame_inputs'], [p for p in work.graph['passes'] if p.get('phase') == 'forward']
    for n, d in enumerate(work.source['draws']):
        if not mine(d) or d['pass_name'] != 'ForwardLit':continue
        states = [o for o in inputs['state_overrides'] if o['draw_index'] == n]; blocks = d['resources']+[o['resource'] for o in inputs['overrides'] if o['draw_index'] == n]
        for r in blocks:
            if 'UnityPerMaterial' not in r['names'] or not r.get('file'):continue
            data = bytearray(work.read_blob(r))
            for at in (PREMULTIPLIED, SEE_THROUGH_SURFACE):struct.pack_into('<f', data, at, 1.)
            r.update(work.put(bytes(data), outfit_compose.entries(d['mesh'])+'.see-through.UnityPerMaterial.bin'))
        for row in [d, *states]:
            state = row['native_state'] = copy.deepcopy(row['native_state']); state['blend']['rtBlend0'].update(srcBlend=1., srcBlendAlpha=1., destBlend=10., destBlendAlpha=10.)
        for o in states:o['native_state']['fields']['zTest'] = NEARER
        d['queue'] = SEE_THROUGH; now = next(p for p in forward if n in p['draws']); late = [p for p in forward if (p['colors'], p['depth']) == (now['colors'], now['depth'])][-1]
        now['draws'].remove(n); outfit_compose.schedule_draw(work.source, late, n)
        if late is now:continue
        late['reads'] = [*late['reads'], *(r for r in now['reads'] if r not in late['reads'])]
        for field in ('texture_bindings', 'sampler_overrides'):
            for key in [k for k in now.get(field) or {} if k.startswith(f'draw:{n}:')]:late.setdefault(field, {})[key] = now[field].pop(key)


def write(work, model, drawn):
    """Add their masks to the draws of the package copy `work`; drawn: (kit part, its mesh, the index file of its draws) each."""
    for part, name, block in drawn:
        packed, stray, layer = {}, strays(work, part.kind, name.split('/', 1)[1]), part.kind == 'overlay'
        def mine(d):return d['mesh'] == name and d['indices']['file'] == block
        solid = part.kind in ('glass', 'overlay') and any(mine(d) and d['queue'] < SEE_THROUGH for d in work.source['draws'])
        # Only the colour of a layer is drawn: no outline, no depth, no shadow. Glass casts one.
        gone = {'ForwardLit': False, 'ShadowCaster': layer}
        outfit_compose.remove_draws(work.source, work.graph, lambda d: mine(d) and ((layer or solid) and gone.get(d['pass_name'], True) or d['material'] in stray))
        if solid:cleared(work, mine)
        if layer:continue
        draws = [(i, d) for i, d in enumerate(work.source['draws']) if mine(d)]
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
        left = {}
        for i, d in draws:
            # A draw that only colours what the depth pass left is cut with it.
            if not (clipped and (d is depth or d['native_state']['fields']['zTest'] == 3)):left[i] = d
        if not left:continue
        raw, lies = stored([np.repeat(np.where(thickened(holes >= HALF), 255, 0).astype(np.uint8)[::-1, :, None], 4, -1)], False)
        record = dict(work.put(raw, outfit_compose.entries(name)+'.cutout.tex'), channel=3, threshold=.5, texture=lies)
        # A frame may replace a draw's state.
        for row in [*left.values(), *(o for o in work.graph['frame_inputs']['state_overrides'] if o['draw_index'] in left)]:row['native_state'] = testable(row['native_state'])
        for d in left.values():d['cutout'] = record
