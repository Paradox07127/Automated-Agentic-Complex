"""Looks at every place a garment covers with the garment taken away: is something missing there, does bare skin show."""
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from . import geometry as g
from .parts import LIMBS, LIMITS

TRUNK = ['hips', 'spine', 'chest', 'upperChest', 'neck']; COVERED = [*TRUNK[:-1], 'leftUpperLeg', 'rightUpperLeg']
FINGERS = [[finger+bone for bone in bones] for finger, bones in [('Thumb', ('Metacarpal', 'Proximal', 'Distal')), *((f, ('Proximal', 'Intermediate', 'Distal')) for f in ('Index', 'Middle', 'Ring', 'Little'))]]


def bones(package, garment, base):
    """(start, end, reach) of the bones to look at: of each limb in the garment, and of the whole body when it has more than
    one, or a switch: what a switch takes off may end anywhere."""
    names = [limb.name for limb in garment.limbs]; whole = len(names) > 1 or garment.switch is not None; chains = [TRUNK] if whole else []
    for name in LIMBS if whole else names:
        side = name.partition('_')[0]
        chains += [[side+'Shoulder', *LIMBS[name][:3]], *([side+'Hand', *(side+b for b in finger)] for finger in FINGERS)] if name.endswith('arm') else [LIMBS[name]]
    found = []
    for chain in chains:
        at = [j for j in (package.joint(slot, base) for slot in chain) if j is not None]
        found += [(a, b, LIMITS['trunk' if chain is TRUNK else 'reach']) for a, b in zip(at, at[1:])]
    return found


class Look:
    """Rays from places on a garment to the bone inside, one for about each square centimetre, and all they meet in any
    state of the switches."""
    def __init__(self, package, garment, base, scene):
        points = [g.spread(p.points, p.faces, .01) for p in garment.parts]; own = np.repeat([p in garment.own for p in garment.parts], [len(p) for p in points])
        points = np.concatenate(points); once = np.unique(np.floor(points/.01), axis=0, return_index=True)[1]; points, own = points[once], own[once]
        nearest, goal = np.full(len(points), np.inf), np.zeros((len(points), 3))
        for a, b, reach in bones(package, garment, base):
            t = np.clip((points-a)@(b-a)/((b-a)@(b-a)), 0, 1); on = a+t[:, None]*(b-a); d = np.linalg.norm(points-on, axis=1); mine = (d < nearest) & (d < reach)
            nearest[mine], goal[mine] = d[mine], on[mine]
        self.near = np.isfinite(nearest); self.goal = goal[self.near]; points = points[self.near]; away = nearest[self.near]; self.count = len(points)
        self.parts = [p for p in scene if p not in garment.parts]; self.own = own[self.near]
        corners = np.concatenate([p.points[p.faces] for p in self.parts]); part = np.repeat(np.arange(len(self.parts)), [len(p.faces) for p in self.parts]); bare = []
        for p in self.parts:
            first = np.zeros(len(p.points), int); first[p.of] = np.arange(len(p.of)); bare.append(p.slots[p.shares[first[p.faces]].sum(1).argmax(1)] if p.skin else np.full(len(p.faces), '-'))
        box = np.concatenate([points-LIMITS['inside'], points+LIMITS['inside'], self.goal]); close = np.flatnonzero((corners.min(1) <= box.max(0)).all(1) & (corners.max(1) >= box.min(0)).all(1))
        self.ray, face, self.at, self.front = g.cast(points, self.goal, corners[close], LIMITS['inside']/np.maximum(away, 1e-6)); self.at = self.at*away[self.ray]
        self.part, self.bare = part[close[face]], np.concatenate(bare)[close[face]]

    def seen(self, state, gone=()):
        """With the switches so and the parts gone away: (for each ray how far inside the garment it meets a surface from
        outside, inf where it meets none or the back of one first; the number of the part it meets; the main bone there
        where that is skin). A place that is inside what is left misses nothing: cloth often reaches into her."""
        kept = np.array([p.drawn(state) and p not in gone for p in self.parts])[self.part]; met = kept & (self.at >= -LIMITS['touch'])
        order = np.flatnonzero(met); order = order[np.lexsort((self.at[order], self.ray[order]))]
        back = order[~self.front[order] & (self.at[order] > 0)]; order = order[self.front[order]]; depth = np.full(self.count, np.inf); hit = np.full(self.count, -1)
        ray, first = np.unique(self.ray[order], return_index=True); hit[ray] = order[first]; depth[ray] = self.at[order[first]]
        ray, first = np.unique(self.ray[back], return_index=True); ray = ray[self.at[back[first]] < depth[ray]]; depth[ray], hit[ray] = np.inf, -1
        out = np.flatnonzero(kept & (self.at < 0)); out = out[np.lexsort((-self.at[out], self.ray[out]))]; ray, first = np.unique(self.ray[out], return_index=True); out = out[first]
        inside = ray[self.front[out] & np.isinf(depth[ray])]; depth[inside] = 0
        return depth, np.where(hit < 0, -1, self.part[hit]), np.where(hit < 0, '-', self.bare[hit])

    def share(self, state, other):
        """How much of the garment lies straight on another one."""
        met = self.seen(state)[1]; mine = [k for k, p in enumerate(self.parts) if p in other.own]
        return (np.isin(met, mine) & self.own).sum()/max(len(met), 1)


def judge(package, garments, base, scene):
    """Gives each garment its mode, and over: the garments to take off first. It comes off when nothing is missing behind it
    and no covered skin of the trunk or the upper legs becomes bare; where the trunk does, it has no mode. What is behind it
    is what its switch the other way draws, with all other switches as they are at first. Of a garment with a switch only the
    trunk is asked: who made the switch made what is under it."""
    # NumPy lets the other threads run while it works on arrays as large as these.
    with ThreadPoolExecutor(4) as pool:looks = dict(zip(garments, pool.map(lambda one:Look(package, one, base, scene), garments)))
    for one in garments:
        state = {**package.state, **dict([one.switch] if one.switch else ())}; others = [o for o in garments if o is not one and (not o.switch or state[o.switch[0]] == o.switch[1])]
        one.direct = [o for o in others if looks[o].share(state, one) > max(LIMITS['covers'], looks[one].share(state, o))]
    for one in garments:
        one.over = []; new = [one]
        while new:fresh = [o for o in new.pop().direct if o is not one and o not in one.over]; one.over += fresh; new += fresh
    for one in garments:
        state = package.state
        if one.switch:setting, value = one.switch; state = {**state, setting: next(v for v in package.values[setting] if v != value)}
        depth, _, bare = looks[one].seen(state, [p for o in one.over for p in o.parts])
        one.mode = 'off' if one.switch or np.isinf(depth).sum() <= LIMITS['hole'] and np.isin(bare, COVERED).sum() <= LIMITS['bare'] else 'pull'
        if np.isin(bare, TRUNK[:-1]).sum() > LIMITS['bare']:one.mode = None
    for one in [o for o in garments if o.mode and any(x.mode != 'off' for x in o.over)]:one.mode = 'pull'
