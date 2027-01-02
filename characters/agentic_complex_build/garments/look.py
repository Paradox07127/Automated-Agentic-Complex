"""Looks at every place a garment covers with the garment taken away: is something missing there, does bare skin show."""
import numpy as np
from . import geometry as g
from .parts import LIMBS, LIMITS

TRUNK = ['hips', 'spine', 'chest', 'upperChest', 'neck']; COVERED = ['hips', 'spine', 'chest', 'upperChest', 'leftUpperLeg', 'rightUpperLeg']
FINGERS = [[finger+bone for bone in bones] for finger, bones in [('Thumb', ('Metacarpal', 'Proximal', 'Distal')), *((f, ('Proximal', 'Intermediate', 'Distal')) for f in ('Index', 'Middle', 'Ring', 'Little'))]]


def bones(package, garment, base):
    """(start, end, reach) of the bones to look at: of each limb in the garment, and of the whole body when it has more than one."""
    names = [limb.name for limb in garment.limbs]; chains = [TRUNK] if len(names) > 1 else []
    for name in LIMBS if len(names) > 1 else names:
        side = name.partition('_')[0]
        chains += [[side+'Shoulder', *LIMBS[name][:3]], *([side+'Hand', *(side+b for b in finger)] for finger in FINGERS)] if name.endswith('arm') else [LIMBS[name]]
    found = []
    for chain in chains:
        at = [j for j in (package.joint(slot, base) for slot in chain) if j is not None]
        found += [(a, b, LIMITS['trunk' if chain is TRUNK else 'reach']) for a, b in zip(at, at[1:])]
    return found


class Look:
    """Rays from places on a garment to the bone inside, one for about each square centimetre, and all they meet."""
    def __init__(self, package, garment, base, scene):
        points = np.concatenate([g.spread(p.points, p.faces, .01) for p in garment.parts]); points = points[np.unique(np.floor(points/.01), axis=0, return_index=True)[1]]
        nearest, goal = np.full(len(points), np.inf), np.zeros((len(points), 3))
        for a, b, reach in bones(package, garment, base):
            t = np.clip((points-a)@(b-a)/((b-a)@(b-a)), 0, 1); on = a+t[:, None]*(b-a); d = np.linalg.norm(points-on, axis=1); mine = (d < nearest) & (d < reach)
            nearest[mine], goal[mine] = d[mine], on[mine]
        self.near = np.isfinite(nearest); self.goal = goal[self.near]; points = points[self.near]; away = nearest[self.near]; self.count = len(points)
        others = [p for p in scene if p.group != garment.number]; corners = np.concatenate([p.points[p.faces] for p in others])
        groups = np.concatenate([np.full(len(p.faces), p.group) for p in others]); bare = []
        for p in others:
            first = np.zeros(len(p.points), int); first[p.of] = np.arange(len(p.of)); bare.append(p.slots[p.shares[first[p.faces]].sum(1).argmax(1)] if p.skin else np.full(len(p.faces), '-'))
        bare = np.concatenate(bare); ray, face, self.at, self.front = g.cast(points, self.goal, corners, LIMITS['touch']/np.maximum(away, 1e-6)); self.at = self.at*away[ray]
        self.ray, self.group, self.bare = ray, groups[face], bare[face]

    def seen(self, gone):
        """Without the garments gone: (for each ray how far inside the garment it meets a surface from outside, inf where
        it meets none or the back of one first; the group of what it meets; the main bone there where that is skin)."""
        kept = ~np.isin(self.group, list(gone)); order = np.flatnonzero(kept); order = order[np.lexsort((self.at[order], self.ray[order]))]
        back = order[~self.front[order] & (self.at[order] > 0)]; order = order[self.front[order]]; depth = np.full(self.count, np.inf); hit = np.full(self.count, -1)
        ray, first = np.unique(self.ray[order], return_index=True); hit[ray] = order[first]; depth[ray] = self.at[order[first]]
        ray, first = np.unique(self.ray[back], return_index=True); ray = ray[self.at[back[first]] < depth[ray]]; depth[ray], hit[ray] = np.inf, -1
        return depth, np.where(hit < 0, -1, self.group[hit]), np.where(hit < 0, '-', self.bare[hit])


def judge(package, garments, base, scene):
    """Gives each garment its mode, and over: the garments to take off first. It comes off when nothing is missing behind it
    and no covered skin of the trunk or the upper legs becomes bare."""
    looks = {one.number: Look(package, one, base, scene) for one in garments}; lies = {}
    for one in garments:
        met = looks[one.number].seen(())[1]
        for other in garments:lies[one.number, other.number] = (met == other.number).sum()/max(len(met), 1)
    for one in garments:one.direct = [o for o in garments if lies[o.number, one.number] > max(LIMITS['covers'], lies[one.number, o.number])]
    for one in garments:
        one.over = []; new = [one]
        while new:fresh = [o for o in new.pop().direct if o is not one and o not in one.over]; one.over += fresh; new += fresh
    for one in garments:
        depth, _, bare = looks[one.number].seen({o.number for o in one.over})
        one.mode = 'off' if np.isinf(depth).sum() <= LIMITS['hole'] and np.isin(bare, COVERED).sum() <= LIMITS['bare'] else 'pull'
    for one in [o for o in garments if any(x.mode == 'pull' for x in o.over)]:one.mode = 'pull'
