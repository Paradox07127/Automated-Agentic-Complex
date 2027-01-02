"""An even triangle mesh over a sheet: edges of one length, the open edges of the sheet kept."""
import numpy as np
from . import geometry as g


class Surface:
    """A triangle mesh while it is changed: p the points, f the faces by number, at the faces round each point."""
    def __init__(self, points, faces):
        self.p = [np.array(p, float) for p in points]; self.f = {}; self.at = [set() for _ in points]
        for face in faces.tolist():self.add(*face)

    def add(self, a, b, c):
        number = self.next = getattr(self, 'next', -1)+1; self.f[number] = (a, b, c)
        for v in (a, b, c):self.at[v].add(number)

    def drop(self, number):
        for v in self.f.pop(number):self.at[v].discard(number)

    def edges(self):return sorted({(min(f[k], f[k-1]), max(f[k], f[k-1])) for f in self.f.values() for k in range(3)})
    def length(self, a, b):d = self.p[a]-self.p[b]; return float(d@d)**.5
    def round(self, v):return {u for n in self.at[v] for u in self.f[n]}-{v}
    def open(self, v):return [u for u in self.round(v) if len(self.at[v] & self.at[u]) == 1]

    def normal(self, face):
        a, b, c = (self.p[v] for v in face); u, v = b-a, c-a
        n = np.array([u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0]]); l = float(n@n)**.5
        return n/max(l, 1e-20), l

    def thin(self, face):
        longest = max(self.length(face[k], face[k-1]) for k in range(3))
        return self.normal(face)[1]/max(longest*longest, 1e-20)

    def turn(self, v):
        """How much the open edge bends at v: 0 straight, 2 folded back."""
        ends = self.open(v)
        if len(ends) != 2:return 2.
        a, b = self.p[v]-self.p[ends[0]], self.p[ends[1]]-self.p[v]
        return 1-float(a@b)/max(float(a@a)**.5*float(b@b)**.5, 1e-20)

    def split(self, a, b):
        shared = self.at[a] & self.at[b]; self.p.append((self.p[a]+self.p[b])/2); self.at.append(set()); m = len(self.p)-1
        for n in list(shared):
            face = self.f[n]; self.drop(n); self.add(*(m if v == a else v for v in face)); self.add(*(m if v == b else v for v in face))

    def collapse(self, a, b, longest, thinnest=.05):
        """Takes edge a-b away where the surface stays one sheet, keeps its open edge and does not fold."""
        shared = self.at[a] & self.at[b]
        if not shared or len(self.round(a) & self.round(b)) != len(shared):return False
        open_a, open_b = bool(self.open(a)), bool(self.open(b))
        if open_a and open_b:
            if len(shared) == 2 or len(self.f) < 3:return False
            if self.turn(a) > self.turn(b):a, b = b, a
            place = self.p[b]
        elif open_a:a, b = b, a; place = self.p[b]
        elif open_b:place = self.p[b]
        else:place = (self.p[a]+self.p[b])/2
        old = self.p[a], self.p[b]; touched = (self.at[a] | self.at[b])-shared; before = {n: self.normal(self.f[n])[0] for n in touched}
        self.p[a] = self.p[b] = place
        good = all(self.normal(self.f[n])[0]@before[n] > .5 and self.thin(self.f[n]) > thinnest for n in touched) and \
            all(self.length(b, u) < longest for u in (self.round(a) | self.round(b))-{a, b})
        if not good:self.p[a], self.p[b] = old; return False
        for n in shared:self.drop(n)
        for n in list(self.at[a]):face = self.f[n]; self.drop(n); self.add(*(b if v == a else v for v in face))
        return True

    def flip(self, a, b, better):
        """Turns edge a-b to join the two other corners, where better(old faces, new faces) says so."""
        shared = list(self.at[a] & self.at[b])
        if len(shared) != 2:return False
        one, two = (self.f[n] for n in shared)
        if one[(one.index(a)+1) % 3] != b:one, two = two, one
        c, d = (next(v for v in face if v not in (a, b)) for face in (one, two)); new = ((a, d, c), (d, b, c))
        if self.at[c] & self.at[d] or two[(two.index(b)+1) % 3] != a:return False
        n1, n2, m1, m2 = (self.normal(f)[0] for f in (one, two, *new)); mean = n1+n2
        if n1@n2 < .5 or m1@mean < .7 or m2@mean < .7 or not better((one, two), new):return False
        for n in shared:self.drop(n)
        for face in new:self.add(*face)
        return True

    def arrays(self):
        used, faces = np.unique(np.array(list(self.f.values())), return_inverse=True)
        return np.array([self.p[v] for v in used]), faces.reshape(-1, 3)


def even(points, faces, spacing, thinnest, rounds=8):
    """(points, faces) of an even mesh over the sheet, no triangle thinner than thinnest (height over longest edge)."""
    surface = Surface(points, faces); corners, normal = points[faces], g.normals(points, faces)[0]; line = points[g.open_edges(faces)]
    def valence(old, new):
        (a, b), (c, d) = set(old[0]) & set(old[1]), (set(old[0]) ^ set(old[1]))
        off = lambda v, more:abs(len(surface.round(v))+more-(4 if surface.open(v) else 6))
        return off(a, -1)+off(b, -1)+off(c, 1)+off(d, 1) < off(a, 0)+off(b, 0)+off(c, 0)+off(d, 0) and min(map(surface.thin, new)) > thinnest
    def rounder(old, new):return min(map(surface.thin, new)) > min(map(surface.thin, old))*1.05
    for _ in range(rounds):
        while long := [e for e in surface.edges() if surface.length(*e) > spacing*4/3]:
            for e in sorted(long, key=lambda e:-surface.length(*e)):
                if surface.at[e[0]] & surface.at[e[1]]:surface.split(*e)
        for e in sorted(surface.edges(), key=lambda e:surface.length(*e)):
            if surface.length(*e) < spacing*4/5:surface.collapse(*e, spacing*4/3)
        for e in surface.edges():surface.flip(*e, valence)
        smooth(surface, corners, normal, line)
    for _ in range(30):
        thin = [f for f in surface.f.values() if surface.thin(f) < thinnest*1.1]
        if not thin:break
        for face in thin:
            if face not in surface.f.values():continue
            sides = sorted(((face[k], face[k-1]) for k in range(3)), key=lambda e:surface.length(*e))
            if not surface.flip(*sides[2], rounder):surface.collapse(*sides[0], spacing*2) or surface.collapse(*sides[1], spacing*2)
    return surface.arrays()


def smooth(surface, corners, normal, line):
    """Each point to the middle of its neighbours and back onto the sheet; a point of an open edge stays on that edge."""
    inner, goal, facing = [], [], []; moved = {}
    for v, faces in enumerate(surface.at):
        if not faces:continue
        ends = surface.open(v)
        if not ends:
            inner.append(v); goal.append(np.mean([surface.p[u] for u in surface.round(v)], 0))
            facing.append(sum(surface.normal(surface.f[n])[0] for n in faces))
        elif len(ends) == 2 and surface.turn(v) < .3:
            middle = (surface.p[ends[0]]+surface.p[ends[1]])/2; side = line[:, 1]-line[:, 0]
            t = np.clip(((middle-line[:, 0])*side).sum(1)/(side*side).sum(1), 0, 1); on = line[:, 0]+t[:, None]*side
            moved[v] = on[((on-middle)**2).sum(1).argmin()]
    if inner:
        facing = np.array(facing); facing /= np.maximum(np.linalg.norm(facing, axis=1), 1e-20)[:, None]
        found, weights, distance = g.nearest(np.array(goal), corners, lambda rows:facing[rows]@normal.T > .3)
        moved.update({v: w@corners[k] for v, k, w, d in zip(inner, found, weights, distance) if d < np.inf})
    for v, place in moved.items():
        old = surface.p[v]; before = {n: surface.normal(surface.f[n])[0] for n in surface.at[v]}; surface.p[v] = place
        if any(surface.normal(surface.f[n])[0]@before[n] < .5 for n in before):surface.p[v] = old
