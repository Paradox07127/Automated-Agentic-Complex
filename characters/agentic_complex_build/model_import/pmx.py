"""Read a PMX 2.0 or 2.1 file (MikuMikuDance) into a Model."""
from dataclasses import dataclass
import hashlib
import heapq
from importlib import resources
from itertools import combinations
import json
import posixpath
import re
import struct
import unicodedata

import numpy as np

from ..mmd.rotation import as_matrix, qmul
from . import images
from .bone_names import ancestors
from .model import REQUIRED, Bone, Collider, Constraint, Expression, Info, Material, Mesh, Model, Painted, Rigid, Spring, Switch, Variant, bad_model, check, known, normals
from .parts import linear

# Metres in the file's unit, and the height in metres of a model that comes out no person's size with it.
UNIT, HEIGHT = .08, 1.6
HEIGHTS = .3, 3.
# The file's axes are left-handed, Y up, facing -Z, her left at +X.
AXES = np.array([1., 1, -1])
# The most rows of a file's group morphs, those of the morphs in them counted again for each group.
MAX_SPREAD = 2**26
# Up to this many switches that repaint one material mix: each doubles its copies.
MIXED = 3
# Copies of materials a model has at most: the player takes 1024 pieces, and a copy may be one more in the outlines.
MAX_COPIES = 384
# The part of the face each of the file's lists of morphs is for; what is in no such list, such as a blush, goes with the brows, which speech leaves alone.
PANELS = {1: 'brow', 2: 'eye', 3: 'mouth'}
# Bone flags.
TAIL_BONE, IK, APPEND_TURN, APPEND_MOVE, FIXED_AXIS, OWN_AXES, OUTER_PARENT = 1, 0x20, 0x100, 0x200, 0x400, 0x800, 0x2000
# MikuMikuDance's light on the diffuse colour; it adds the ambient one.
LIGHT = 154/255
# The fall of its physics, 98 units/s², as the speed a spring gains in 1/60 s.
FALL = 98*UNIT/60
CUTOFF = .5
# How the game names a character's colour, and by the shader's name the letters that its other maps have in place of D.
GAME = re.compile(r'(T_actor_\w+_(face|body|hair|iris|cloth)_\d+_)D(\.\w+)$', re.I)
MAPS = {'_BumpMap': 'N', '_MetallicGlossMap': 'P', '_SplitNormalMap': 'HN', '_OutlineMask': 'ST'}
# The least share, of what shows of a surface, half clear that makes it a layer over another.
SOFT = .25
INSIDE = np.array([(a, b, 7-a-b) for a in range(1, 6) for b in range(1, 7-a)])/7
# The material flag that draws its outline.
OUTLINED = 0x10
# How much of its angle the solver gives back at a joint that may not turn: MikuMikuDance's own yields a little under a weight.
LOCKED = 1.
# A blink moves the lids at least this share of the way in an expression that closes the eyes.
CLOSES = .4


class Data:
    """The file's bytes from the front; every length is checked against what is left before it is used."""

    def __init__(self, data):self.data, self.at = data, 0

    def take(self, size):
        if not 0 <= size <= len(self.data)-self.at:raise bad_model('truncated', self.at)
        self.at += size; return self.data[self.at-size:self.at]

    def one(self, form):
        values = struct.unpack('<'+form, self.take(struct.calcsize('<'+form))); return values if len(values) > 1 else values[0]

    def count(self, least):
        n = self.one('i')
        if not 0 <= n*least <= len(self.data)-self.at:raise bad_model('truncated', self.at)
        return n

    def rows(self, dtype, n):return np.frombuffer(self.take(np.dtype(dtype).itemsize*n), dtype)


@dataclass
class PmxBone:
    name: str
    english: str
    head: np.ndarray
    parent: int
    flags: int
    # The bone it points at, else the way to its end.
    tail: int | tuple
    # (the bone whose turn it adds to its own, its share).
    append: tuple | None = None
    # (the bone that is brought to this one's place, the bones that turn for it).
    ik: tuple | None = None


@dataclass
class Body:
    name: str
    bone: int
    group: int
    mask: int
    # 0 sphere, 1 box, 2 capsule along its Y.
    shape: int
    size: np.ndarray
    place: np.ndarray
    turn: np.ndarray
    damping: float
    # 0 follows its bone; 1 and 2 move it.
    mode: int
    # Its mass, the dampings of its way and its turn, its restitution and its friction.
    traits: np.ndarray


class File:
    """The records of a PMX file in the file's own axes, units and numbering. damaged: the names of what is not her body and has a number of
    something that is not there, or a number that is none: the file is read without it."""

    def __init__(self, data):
        d = self.d = Data(data)
        if d.take(4) != b'PMX ':raise bad_model('not_pmx')
        self.version = round(d.one('f'), 2)
        if self.version not in (2., 2.1):raise bad_model('pmx_version', self.version)
        header = d.take(d.one('B'))
        if len(header) < 8 or header[0] > 1 or header[1] > 4 or any(w not in (1, 2, 4) for w in header[2:8]):raise bad_model('pmx_header')
        self.encoding, self.extra = ('utf-16-le', 'utf-8')[header[0]], header[1]
        # A vertex number has no value for none; in the others that is -1.
        self.vertex = f'<u{header[2]}'; self.texture, self.material, self.bone, self.morph, self.body = (f'<i{w}' for w in header[3:8])
        self.name, english, comment, other = (self.text() for _ in range(4)); self.name, self.comment = self.name or english, comment or other
        self.vertices(); n = d.count(int(self.vertex[2])); self.triangles = d.rows(self.vertex, n).astype(np.int64)
        if n % 3 or n and self.triangles.max() >= len(self.positions):raise bad_model('index', 'pmx')
        self.triangles = self.triangles.reshape(-1, 3); self.textures = [self.text() for _ in range(d.count(4))]

    def text(self):return self.d.take(self.d.one('i')).decode(self.encoding, 'replace').replace('\0', '')

    def index(self, form):return int(self.d.rows(form, 1)[0])

    def vertices(self):
        d = self.d; w = int(self.bone[2]); front = 32+16*self.extra
        # How much of a vertex follows the number of its kind: bones, weights and, for SDEF, three places; then its outline's width.
        sizes = [w+4, 2*w+8, 4*w+20, 2*w+44, 4*w+20]; n = d.count(front+1+sizes[0]); at, starts, kinds = d.at, np.empty(n, np.int64), np.empty(n, np.uint8)
        for i in range(n):
            if at+front >= len(d.data) or (kind := d.data[at+front]) >= len(sizes):raise bad_model('vertex', i)
            starts[i], kinds[i] = at, kind; at += front+1+sizes[kind]
        raw = np.frombuffer(d.data, np.uint8); d.take(at-d.at); self.positions, self.normals, self.uvs = np.empty((n, 3)), np.empty((n, 3)), np.empty((n, 2))
        self.joints, self.weights = np.full((n, 4), -1), np.zeros((n, 4))
        for kind, (bones, stored) in enumerate(((1, 0), (2, 1), (4, 4), (2, 1), (4, 4))):
            mine = np.flatnonzero(kinds == kind)
            if not len(mine):continue
            row = np.dtype([('v', '<f4', 8), ('extra', 'V%d' % (16*self.extra)), ('kind', 'u1'), ('bones', self.bone, (bones,)), ('weights', '<f4', (stored,))])
            r = np.concatenate([raw[starts[part, None]+np.arange(row.itemsize)] for part in np.array_split(mine, len(mine)//65536+1)]).view(row)[:, 0]
            self.positions[mine], self.normals[mine], self.uvs[mine] = r['v'][:, :3], r['v'][:, 3:6], r['v'][:, 6:]; self.joints[mine, :bones] = r['bones']
            self.weights[mine, :bones] = 1 if not stored else np.c_[r['weights'], 1-r['weights']] if stored == 1 else r['weights']

    def rest(self):
        d = self.d
        self.materials = [self.read_material() for _ in range(d.count(80))]; self.bones = [self.read_bone() for _ in range(d.count(26))]; self.damaged = []
        self.morphs, self.bodies, self.joined, self.ties, self.soft, self.panels = [], [], [], [], [], []
        if sum(m[5] for m in self.materials) < 3*len(self.triangles):self.damaged.append(self.name or 'pmx')
        # Her body is whole here; a file cut short after it goes without the rest.
        try:self.extras()
        except ValueError:self.damaged.append(self.name or 'pmx')
        self.settle()

    def extras(self):
        d = self.d
        for _ in range(d.count(14)):self.morphs.append(self.read_morph())
        for _ in range(d.count(13)):
            # A panel of its window.
            self.text(); self.text(); d.one('B')
            for _ in range(d.count(2)):self.index(self.morph if d.one('B') else self.bone)
        for _ in range(d.count(70)):self.bodies.append(self.read_body())
        for _ in range(d.count(107)):self.joined.append(self.read_joint())
        # Some write a file of the later version without the part it has more.
        if self.version > 2 and d.at < len(d.data):
            for _ in range(d.count(120)):self.soft.append(self.read_soft())

    def settle(self):
        """Take out what names something that is not there or holds a number that is none."""
        n = len(self.bones); parent = [b.parent for b in self.bones]; lost = (self.joints >= n) | (self.joints < -1)
        if not n or any(not -1 <= i < n for i in parent) or (self.weights[lost] > 0).any():raise bad_model('joint', 'pmx')
        self.joints[lost] = -1
        for i in range(n):ancestors(parent, i)
        def within(i, count, name, *numbers):
            """i, or -1 for none where there are not so many or one of numbers is none."""
            if -1 <= i < count and np.isfinite(np.concatenate([np.ravel(v) for v in (0, *numbers)])).all():return i
            self.damaged.append(name); return -1
        for b in self.bones:
            if b.flags & TAIL_BONE:b.tail = within(b.tail, n, b.name)
            elif not np.isfinite(b.tail).all():b.tail = (0., 0., 0.); self.damaged.append(b.name)
            if b.append:b.append = within(b.append[0], n, b.name, b.append[1]), b.append[1]
            if b.ik:b.ik = within(b.ik[0], n, b.name), [within(i, n, b.name) for i in b.ik[1]]
        broken = set()
        for k, b in enumerate(self.bodies):
            told = len(self.damaged); b.bone = within(b.bone, n, b.name, b.size, b.place, b.turn, b.traits)
            if len(self.damaged) > told:broken.add(k); b.size, b.place, b.turn, b.damping, b.mode, b.traits = np.ones(3), np.zeros(3), np.zeros(3), 0., 0, np.zeros(5)
        self.joined = [row for name, *row in self.joined if all([within(i, len(self.bodies), name, *row[2:]) == i for i in row[:2]]) and not broken.intersection(row[:2])]
        self.ties = [(a, b, numbers) for a, b, *_, numbers in self.joined]; self.joined = [row[:-1] for row in self.joined]
        self.materials = [(*m[:4], within(m[4], len(self.textures), m[0]), *m[5:]) for m in self.materials]
        for k, (name, kind, rows) in enumerate(self.morphs):
            # A group may hold none, and a change of a material may be one of all.
            least, count = {0: (-1, len(self.morphs)), 1: (0, len(self.positions)), 2: (0, n), 3: (0, len(self.positions)), 8: (-1, len(self.materials))}.get(kind, (None, 0))
            if least is None or not len(rows):continue
            sound = (rows['i'] >= least) & (rows['i'] < count)
            for column in set(rows.dtype.names)-{'i', 'adds'}:sound &= np.isfinite(rows[column]).reshape(len(rows), -1).all(1)
            if not sound.all():self.damaged.append(name); self.morphs[k] = name, kind, rows[sound]

    def read_material(self):
        """(name, diffuse RGBA, ambient RGB, whether two-sided, texture, how many corners it draws, whether it has an outline, how strongly it shines,
        specular RGB and power, its line's RGBA and width)."""
        d = self.d; name, english = self.text(), self.text()
        diffuse = np.array(d.one('4f')); shine = d.one('4f'); ambient = np.array(d.one('3f')); flags = d.one('B'); line = d.one('5f'); texture = self.index(self.texture)
        self.index(self.texture); d.one('B'); shared = d.one('B'); d.one('B') if shared else self.index(self.texture); self.text(); return name or english, diffuse, ambient, bool(flags & 1), texture, d.one('i'), bool(flags & OUTLINED), float(np.clip(max(shine[:3]), 0, 1)), shine, line

    def read_bone(self):
        d = self.d; name, english = self.text(), self.text(); head = np.array(d.one('3f')); parent = self.index(self.bone); d.one('i'); flags = d.one('H')
        bone = PmxBone(name or english, english, head, parent, flags, self.index(self.bone) if flags & TAIL_BONE else d.one('3f'))
        if flags & (APPEND_TURN | APPEND_MOVE):bone.append = self.index(self.bone), d.one('f')
        if flags & FIXED_AXIS:d.one('3f')
        if flags & OWN_AXES:d.one('6f')
        if flags & OUTER_PARENT:d.one('i')
        if flags & IK:
            target = self.index(self.bone); d.one('if'); links = []
            for _ in range(d.count(2)):
                links.append(self.index(self.bone))
                if d.one('B'):d.one('6f')
            bone.ik = target, links
        return bone

    def read_morph(self):
        """(name, kind, its rows): 0 group, 1 vertex, 2 bone, 3 to 7 texture coordinates, 8 material, 9 flip, 10 impulse."""
        name = self.text(); english = self.text(); panel = self.d.one('B'); kind = self.d.one('B')
        if kind > 10:raise bad_model('morph', name)
        row = {0: [('i', self.morph), ('w', '<f4')], 1: [('i', self.vertex), ('v', '<f4', 3)], 2: [('i', self.bone), ('v', '<f4', 3), ('q', '<f4', 4)], 8: [('i', self.material), ('adds', 'u1'), ('v', '<f4', 28)],
               9: [('i', self.morph), ('w', '<f4')], 10: [('i', self.body), ('v', 'V25')]}.get(kind, [('i', self.vertex), ('v', '<f4', 4)])
        self.panels.append(PANELS.get(panel, 'brow')); return name or english, kind, self.d.rows(row, self.d.count(np.dtype(row).itemsize))

    def read_body(self):
        d = self.d; name = self.text(); self.text(); bone, (group, mask, shape) = self.index(self.bone), d.one('BHB'); size, place, turn = (np.array(d.one('3f')) for _ in range(3))
        traits = np.array(d.one('5f')); return Body(name, bone, group, mask, shape, size, place, turn, max(traits[1:3]), d.one('B'), traits)

    def read_joint(self):
        """(name, body, body, its spring, whether it lets neither move or turn against the other, how far it lets one turn about each of its
        axes, in degrees, its axes: a matrix's columns, its place, its turn, the least and most it moves and turns and the springs of both)."""
        d = self.d; name = self.text(); self.text(); kind, a, b = d.one('B'), self.index(self.body), self.index(self.body); numbers = np.array(d.one('24f')); ends = numbers[6:18]; springs = numbers[21:]
        # An axis whose least angle is over its most turns freely.
        low, high = np.degrees(ends[6:9]), np.degrees(ends[9:]); turns = np.where(low > high, 180., np.maximum(abs(low), abs(high))) if kind < 2 else np.full(3, 180.)
        # Of the springs of the axes it turns on the one about the bone's own length is often the odd one out.
        return name, a, b, float(np.median(springs[turns > 0] if turns.any() else springs)), not any(ends) and kind < 2, turns, rotation(numbers[3:6]), numbers

    def read_soft(self):
        d = self.d; name = self.text(); self.text(); d.one('B'); self.index(self.material); d.one('BHB'); d.one('2i2fi'); d.one('18f'); d.one('4i'); d.one('3f')
        d.rows([('body', self.body), ('vertex', self.vertex), ('near', 'u1')], d.count(3)); d.rows(self.vertex, d.count(1)); return name


def textures(data):
    return File(data).textures


def beside(member, texture):
    texture = texture.replace('\\', '/'); return posixpath.join(posixpath.dirname(member.replace('\\', '/')), texture)


def key(name):return re.sub(r'[\s_]', '', unicodedata.normalize('NFKC', name)).replace('〜', '~')


def names():return json.loads(resources.files(__package__).joinpath('pmx_names.json').read_text(encoding='utf-8'))


def sided(name):
    name = key(name)
    for side, marks in dict(left='左L', right='右R').items():
        if name[:1] == marks[0]:return side, name[1:]
        if name[-1:] == marks[0] or re.search(r'[^A-Za-z]\.?'+marks[1]+'$', name):return side, name[:-1].rstrip('.')
    return '', name


def same(bones, a, b):return np.linalg.norm(bones[a].head-bones[b].head) < .02


def copies(bones):
    """Bone -> the bone at its place whose whole turn it takes, once: the legs' skin hangs on such copies of the leg bones."""
    parent = [b.parent for b in bones]
    return {i: b.append[0] for i, b in enumerate(bones) if b.flags & APPEND_TURN and b.append[0] >= 0 and abs(b.append[1]-1) < 1e-3 and same(bones, i, b.append[0]) and b.append[0] not in ancestors(parent, i)}


def humanoid(bones, weight):
    """Slot -> bone of the file; weight: how much skin each holds."""
    # It takes this module's sizes.
    from . import humanoid as general
    table = names(); found = {}
    for label in ('name', 'english'):
        for read in (sided, general.known):
            for i, b in enumerate(bones):found.setdefault(read(getattr(b, label)), i)
    slots = {slot: ('', wanted) for slot, wanted in table['bones'].items()} | {side+slot: (side, wanted) for slot, wanted in table['sided_bones'].items() for side in ('left', 'right')}
    out = {slot: next(found[side, n] for n in wanted if (side, n) in found) for slot, (side, wanted) in slots.items() if any((side, n) in found for n in wanted)}
    parent = [b.parent for b in bones]; usable = np.zeros(len(bones), bool); twins = copies(bones)
    for i in np.flatnonzero(weight > 0):
        for b in {i, twins.get(i, i)}:usable[[b, *ancestors(parent, b)]] = True
    def own(slots):return {s: twins.get(b, b) for s, b in slots.items()}
    # Those with a fixed axis spread a limb's twist.
    usable &= [not b.flags & (IK | FIXED_AXIS) for b in bones]
    if general.required(out) < len(REQUIRED):
        return max([out]+[own(general.body([Bone(getattr(b, label) or b.name, b.parent, b.head) for b in bones], usable, weight)[1]) for label in ('name', 'english')], key=general.required)
    for label in ('name', 'english'):out = general.joined(out, own(general.named([getattr(b, label) for b in bones], parent, np.flatnonzero(usable))[1]), parent)
    for side in ('left', 'right'):
        base, tip, wrist, knuckle = (out.get(side+s) for s in ('ThumbProximal', 'ThumbDistal', 'Hand', 'IndexProximal'))
        if side+'ThumbMetacarpal' in out or None in (base, tip, wrist, knuckle):continue
        # Without a bone 0 the thumb's bone 1 may be the one in the palm.
        if np.linalg.norm(bones[base].head-bones[wrist].head) < .5*np.linalg.norm(bones[knuckle].head-bones[wrist].head):
            out[side+'ThumbMetacarpal'], out[side+'ThumbProximal'] = base, tip; del out[side+'ThumbDistal']
    return out


class Skeleton:
    """bones, humanoid: the Model's. to: file bone -> the Model's bone that carries what it moves."""

    def __init__(self, file, place, left_out):
        raw = file.bones; n = len(raw); parent = [b.parent for b in raw]; weight = np.zeros(n); held = file.weights > 0; np.add.at(weight, file.joints[held], file.weights[held])
        self.slots = humanoid(raw, weight); body = set(self.slots.values()); driven = {b.bone for b in file.bodies if b.mode}; into = list(range(n))
        def last(b):
            while into[b] != b:b = into[b]
            return b
        def join(b, other):
            # What `other` hangs from once the bones joined so far stand for each other: two branches may hold copies of each other's bones.
            at = other
            while at >= 0 and at != b:at = into[at] if into[at] != at else parent[at]
            if at != b and b not in body and b not in driven:into[b] = other
        for i, source in copies(raw).items():join(i, source)
        for i, b in enumerate(raw):
            # A sleeve's or a cape's bones that IK keeps along the arm, whose bones lie at the same places.
            for link in b.ik[1] if b.ik and b.ik[0] >= 0 else ():
                if link < 0 or link in body:continue
                if (twin := next((a for a in ancestors(parent, i) if a in body and same(raw, a, link)), None)) is not None:join(link, twin)
                elif weight[link] > 0:left_out.append('ik:'+raw[link].name)
        for i in range(n):
            if last(i) != i:weight[last(i)] += weight[i]; weight[i] = 0
        on = {last(b.bone) for b in file.bodies if b.bone >= 0}; gone = {i for i, b in enumerate(raw) if b.flags & IK and weight[i] <= 0 and i not in body and i not in on}
        def kept(b):
            while b >= 0 and (last(b) != b or b in gone):b = last(b) if last(b) != b else parent[b]
            return b
        up = [kept(p) for p in parent]; hips = self.slots.get('hips')
        for slot in ('spine', 'leftUpperLeg', 'rightUpperLeg') if hips is not None else ():
            # In the file the torso and the pelvis hang side by side.
            if (b := self.slots.get(slot)) is not None and hips not in ancestors(up, b) and b not in ancestors(up, hips):up[b] = hips
        index = {}
        for i in range(n):
            if last(i) == i and i not in gone:
                for b in [*ancestors(up, i)[::-1], i]:index.setdefault(b, len(index))
        order = list(index); self.to = np.array([index.get(kept(b), -1) for b in range(n)]); self.order = order
        self.bones = [Bone(raw[b].name, index.get(up[b], -1), place(raw[b].head)) for b in order]; self.humanoid = {s: index[b] for s, b in self.slots.items()}
        self.weight = weight[order]; self.body = set(self.humanoid.values()); parents = [b.parent for b in self.bones]; self.above = {a for b in self.body for a in ancestors(parents, b)}
        self.carries = self.weight > 0
        for i in range(len(order)-1, -1, -1):
            if self.carries[i] and parents[i] >= 0:self.carries[parents[i]] = True
        self.constraints = []; waiting = np.flatnonzero(self.carries).tolist()
        while waiting:
            i = waiting.pop(); b = raw[order[i]]
            if not b.flags & (APPEND_TURN | APPEND_MOVE) or b.append[0] < 0 or i in self.body or i in self.above:continue
            source = int(self.to[b.append[0]])
            if source in (i, -1) or not b.append[1]:continue
            self.constraints.append(Constraint(i, source, float(b.append[1]), turns=bool(b.flags & APPEND_TURN), moves=bool(b.flags & APPEND_MOVE)))
            # What moves skin only through another bone's share swings too.
            while source >= 0 and not self.carries[source]:self.carries[source] = True; waiting.append(source); source = parents[source]


def powers(q, share):
    """The turn of the unit quaternion q (x, y, z, w) times share."""
    q = np.asarray(q, float); q = q/max(np.linalg.norm(q), 1e-9); q = -q if q[3] < 0 else q; size = np.linalg.norm(q[:3]); half = np.arctan2(size, q[3])*share
    return np.append(q[:3]/max(size, 1e-9)*np.sin(half), np.cos(half))


def posed(file, moves, points=None):
    """How far each vertex, or the point given for it, goes when bones move: [(bone, move, turn, share)], in the file's axes."""
    points = file.positions if points is None else points
    bones = file.bones; still = np.zeros(3), np.array([0., 0, 0, 1]); own, whole = {}, {}
    for b, move, turn, share in moves:
        before = own.get(b, still); own[b] = before[0]+np.asarray(move, float)*share, qmul(before[1], powers(turn, share))
    for b in range(len(bones)):
        line = {}
        while b >= 0 and b not in whole and b not in line:line[b] = None; b = bones[b].append[0] if bones[b].append else -1
        for b in reversed(line):
            # What a bone adds of another's holds what that one adds.
            move, turn = own.get(b, still); source = whole.get(bones[b].append[0], still) if bones[b].append else still
            if source is not still and bones[b].flags & APPEND_TURN:turn = qmul(turn, powers(source[1], bones[b].append[1]))
            if source is not still and bones[b].flags & APPEND_MOVE:move = move+source[0]*bones[b].append[1]
            whole[b] = still if move is still[0] and turn is still[1] else (move, turn)
    out = [None]*len(bones); parent = [b.parent for b in bones]; level = np.eye(3)
    def at(i):
        b = bones[i]; move, turn = whole[i]; turn = level if turn is still[1] else as_matrix(turn)
        local = turn, b.head+move-turn@b.head
        if b.parent < 0:return local
        above = out[b.parent]; return above[0]@local[0], above[0]@local[1]+above[1]
    for i in range(len(bones)):
        for b in [*ancestors(parent, i)[::-1], i]:
            if out[b] is None:out[b] = at(b)
    turns, shifts = np.array([o[0] for o in out]), np.array([o[1] for o in out]); held = np.maximum(file.joints, 0); total = np.zeros_like(points)
    for k in range(4):
        w = np.where(file.joints[:, k] >= 0, file.weights[:, k], 0)[:, None]; total += w*(np.einsum('nij,nj->ni', turns[held[:, k]], points)+shifts[held[:, k]]-points)
    return total


def spread(morphs, i):
    """{morph: its whole share in the morph i}; what leads back to a group it is in counts nothing."""
    waiting, opened, left = [i], set(), {}
    while waiting:
        j = waiting[-1]
        if j in opened:waiting.pop(); left.setdefault(j, len(left)); continue
        opened.add(j)
        if morphs[j][1] == 0:waiting += [k for k in morphs[j][2]['i'].tolist() if k >= 0 and k not in opened]
    shares = dict.fromkeys(reversed(left), 0.); shares[i] = 1.
    for j in shares:
        for k, w in morphs[j][2].tolist() if morphs[j][1] == 0 else ():
            if k >= 0 and left[k] < left[j]:shares[k] += shares[j]*w
    return shares


def displacements(file, left_out):
    """Name -> (vertices, moves, the part of the face it is listed under) of each morph that moves some, in the file's axes."""
    out, rows_left, names = {}, MAX_SPREAD, {m[0] for m in file.morphs}; total = np.zeros_like(file.positions)
    for i, (name, kind, rows) in enumerate(file.morphs):
        if kind == 8:continue
        # Those of a picture's places are switches.
        if kind == 3:continue
        if kind > 2:left_out.append(('uv_morph:' if kind < 8 else 'physics_morph:' if kind == 10 else 'flip_morph:')+name); continue
        bones, touched = [], np.zeros(len(total), bool)
        shares = spread(file.morphs, i) if kind == 0 else {i: 1.}; rows_left -= sum(len(file.morphs[j][2]) for j in shares) if kind == 0 else 0
        if rows_left < 0:raise bad_model('morph', name)
        for j, share in shares.items():
            _, k, rows = file.morphs[j]
            if k == 1:
                touched[rows['i']] = True; np.add.at(total, rows['i'], rows['v'].astype(float)*share)
            elif k == 2:bones += [(int(r['i']), r['v'], r['q'], share) for r in rows]
        if bones:total += posed(file, bones); touched[:] = True
        indices = np.flatnonzero(touched); at = indices[np.linalg.norm(total[indices], axis=1) > 1e-5]
        moves = total[at]; total[indices] = 0
        if not len(at):continue
        base, k = name, 2
        while name in out or k > 2 and name in names:name, k = f'{base}_{k}', k+1
        out[name] = at, moves, file.panels[i]
    return out


def changes(file, k):
    """(material -> (what the morph k multiplies its 28 numbers by, what it adds to them), (the vertices whose place on their picture it moves,
    how far, the triangles that look another way for it), None where none does): diffuse RGBA, specular RGB and power, ambient RGB, the line's RGBA and width, then an RGBA of its picture, sphere and ramp."""
    marks, moved = {}, None
    for j, share in (spread(file.morphs, k) if file.morphs[k][1] == 0 else {k: 1.}).items():
        _, kind, rows = file.morphs[j]
        if kind == 3 and len(rows):
            if moved is None:moved = np.zeros_like(file.uvs)
            np.add.at(moved, rows['i'], rows['v'][:, :2]*share)
        elif kind == 8:
            for r in rows:
                for i in range(len(file.materials)) if r['i'] < 0 else [int(r['i'])]:
                    factors, sums = marks.setdefault(i, (np.ones(28), np.zeros(28)))
                    if r['adds']:sums += share*r['v']
                    else:factors *= 1-share+share*r['v']
    # A picture repeats: a triangle that moves by whole ones as it is shows nothing.
    if moved is not None:ways = moved[file.triangles]; seen = (abs(ways-np.rint(ways[:, :1])) > 1e-5).any((1, 2)); at = np.flatnonzero((abs(moved) > 1e-5).any(1)); moved = (at, moved[at], seen) if seen.any() else None
    return marks, moved


def carriers(file, slots):
    """(the bones that carry all of her: her hips hang from them, and what IK brings her feet to; the bones of her feet)."""
    parent = [b.parent for b in file.bones]; legs = {slots.get(side+'LowerLeg') for side in ('left', 'right')}-{None}; twins = copies(file.bones)
    if 'hips' not in slots or not legs:return set(), set()
    ankles = {slots.get(side+'Foot') for side in ('left', 'right')}-{None}; feet = {i for i in range(len(parent)) if ankles & {twins.get(b, b) for b in (i, *ancestors(parent, i))}}
    return set.intersection(*({b, *ancestors(parent, b)} for b in [slots['hips'], *(i for i, b in enumerate(file.bones) if b.ik and {twins.get(k, k) for k in b.ik[1]} & legs)])), feet


def stance(file, k, whole, feet):
    """(how far the group k moves her whole body up in the file's unit, what else it does to her shape: (the vertices it moves, how far, their normals
    then) or None); the first is 0 for a group that does not raise her, and for one that poses more of her than her feet, which her motions do. whole, feet: carriers()."""
    up, bones, total = 0., [], np.zeros_like(file.positions)
    for j, share in spread(file.morphs, k).items():
        _, kind, rows = file.morphs[j]
        if kind == 1:np.add.at(total, rows['i'], rows['v'].astype(float)*share)
        for r in rows if kind == 2 else ():
            if int(r['i']) in whole and abs(r['v'][[0, 2]]).max() < 1e-4 and np.linalg.norm(powers(r['q'], 1)[:3]) < 1e-4:up += float(r['v'][1])*share
            else:bones.append((int(r['i']), r['v'], r['q'], share))
    if abs(up) < 1e-4 or not feet.issuperset(b for b, *_ in bones):return 0., None
    normals = file.normals
    if bones:way = posed(file, bones); total += way; normals = normals+posed(file, bones, file.positions+normals)-way
    at = np.flatnonzero(np.linalg.norm(total, axis=1) > 1e-5); return up, (at, total[at], normals[at]) if len(at) else None


def dressed(row, marks):
    """(a material's record after changes(), what multiplies its picture, what is added to it)."""
    name, diffuse, ambient, both, texture, corners, outlined, _, specular, line = row
    factors, sums = np.prod([f for f, _ in marks], 0)*np.ones(28), np.sum([s for _, s in marks], 0)+np.zeros(28); v = np.r_[diffuse, specular, ambient, line]*factors[:16]+sums[:16]
    # A file may leave the line's numbers empty and still ask for one.
    outlined = outlined and not min(v[14:]) <= 1e-3 < min(line[3:]); return (name, v[:4], v[8:11], both, texture, corners, outlined, float(np.clip(max(v[4:7]), 0, 1)), v[4:8], v[11:]), factors[16:20], sums[16:20]


def repainted(pixels, factor, added):
    """A picture as MikuMikuDance shows it once a morph changes it: the alphas are how much of the picture, and how much more of it, is left."""
    out = 1+(pixels[..., :3]/255*factor[:3]-1)*factor[3]; out = np.clip(out+(out-1)*added[3], 0, 1)+added[:3]
    return np.concatenate([np.rint(255*out.clip(0, 1)).astype(np.uint8), pixels[..., 3:]], -1)


def switches(file, left_out, held):
    """(the Switches of the morphs that show, hide or repaint materials, material -> what the switch that shows it changes of it,
    material -> [(the number of a switch that repaints it, what that changes of it or None, changes()' places or None, stance()'s shape or None, whether it
    shows it by itself, whether it is a set of changes that have switches of their own)], those that raise her first and the sets last). held: carriers()."""
    found, shown, before = [], {}, [float(m[1][3]) for m in file.materials]; who = np.repeat(np.arange(len(before)), [m[5]//3 for m in file.materials])
    def alpha(i, *marks):
        marks = [*([shown[i]] if i in shown else []), *marks]; return before[i]*np.prod([f[3] for f, _ in marks])+sum(s[3] for _, s in marks)
    def seen(i, *marks):
        """What a material looks like after the changes `marks`: its colour, how clear it is, its line and what becomes of its picture."""
        row, factor, added = dressed(file.materials[i], marks)
        return np.r_[np.clip(row[1][:3]*LIGHT+row[2], 0, 1), np.clip(row[1][3], 0, 1), row[6], *((factor, added) if row[4] >= 0 else ())]
    # A thing's own switch before those of the groups it is in.
    for k, (name, kind, _) in sorted(enumerate(file.morphs), key=lambda m: m[1][1] == 0):
        if kind not in (0, 3, 8):continue
        marks, moved = changes(file, k); up, shape = stance(file, k, *held) if kind == 0 else (0., None); all_shown = [i for i, m in sorted(marks.items()) if before[i] <= 0 < before[i]*m[0][3]+m[1][3]]; shows = [i for i in all_shown if i not in shown]
        # A group that moves her face or body too is an expression, and leaves what has a switch to that.
        poses = kind == 0 and not up and any(file.morphs[j][1] in (1, 2) for j in spread(file.morphs, k))
        if poses and len(shows) < len(all_shown):continue
        shown.update((i, marks[i]) for i in shows); found.append((k, marks, moved, all_shown, shows, up, shape, poses))
    out, repaints, taken, count = [], {}, [], len(found)
    for n, (k, marks, moved, all_shown, shows, up, shape, poses) in enumerate(found):
        name, kind, rows = file.morphs[k]; mine = [i for i in sorted(marks) if i not in all_shown and alpha(i) > 1e-3]; hides = [i for i in mine if alpha(i, marks[i]) <= 1e-3]; own = {i: [shown[i]] if i in shown else [] for i in mine}
        looks = {i: (marks[i], None, None, False) for i in mine if i not in hides and abs(seen(i, *own[i], marks[i])-seen(i, *own[i])).max() > 1e-3}
        # Two that show one material would each have to show it alone: the first has it, and any other draws it once more, as it changes it.
        looks.update((i, (marks[i], None, None, True)) for i in all_shown if i not in shows)
        def touched(triangles):return np.unique(who[triangles[:len(who)]]).tolist()
        if moved is not None:
            for i in touched(moved[2]):
                if i not in shows+hides and alpha(i) > 1e-3 and file.materials[i][4] >= 0:looks[i] = marks.get(i), moved, None, i in all_shown
        if shape:
            on = np.zeros(len(file.uvs), bool); on[shape[0]] = True
            for i in touched(on[file.triangles].any(1)):
                if i not in hides and alpha(i) > 1e-3:mark, places, _, alone = looks.get(i, (None, None, None, False)); looks[i] = mark, places, shape, alone
        # What a group repaints has its own switch, unless the group does it by another share.
        whole = kind == 0 and not up and not shows and not hides and all(share == 1 for j, share in spread(file.morphs, k).items() if file.morphs[j][1] in (3, 8))
        if poses and whole:continue
        # The sets come last: they may not take the place of what they are made of.
        if (late := whole or not up and len(shows) < len(all_shown)) and n < count:found.append(found[n]); continue
        ways = {i: look[:3] for i, look in looks.items()}; same = hides, up, [(i, seen(i, marks[i]).tolist() if i in all_shown else ways[i][0] and [n.tolist() for n in ways[i][0]],
                                                                              *(t and [hashlib.blake2b(n.tobytes()).digest() for n in t] for t in ways.get(i, (None,)*3)[1:])) for i in sorted({*all_shown, *ways})]
        if same in taken:continue
        if not (shows or hides or looks):
            # One of nothing is a heading of the list.
            if kind and len(rows):left_out.append(('material_morph:' if kind == 8 else 'uv_morph:')+name)
            continue
        for i, look in looks.items():repaints.setdefault(i, []).append((len(out), *look, late))
        taken.append(same); out.append(Switch(name, shows, hides, up))
    # Of two that raise her the later does nothing while the earlier is on: what it shows is gone, and what it hides or repaints is as without it.
    raising = [k for k, s in enumerate(out) if s.raises]
    for later, k in enumerate(raising):
        for first in raising[:later]:
            on = {i for i, rows in repaints.items() if any(r[0] == first for r in rows)}; out[first].hides += [i for i in out[k].shows if i not in on and i not in out[first].hides]
            for i in sorted({*out[k].hides, *(i for i, rows in repaints.items() if any(r[0] == k for r in rows))}-on-{*out[first].hides}):repaints.setdefault(i, []).append((first, None, None, None, False, False))
    for rows in repaints.values():rows.sort(key=lambda r: (not out[r[0]].raises, r[5], r[0]))
    return out, shown, repaints


def together(rows, turned_on, mixed):
    """[(the switches that are on, those that are off)] of the looks that the switches of `rows`, switches()' of one material, give it besides its own. Of those
    that raise her only the first that is on does anything, and no set beside it; of the sets the first that is on, alone; the rest up to `mixed` in every mix, of
    more the first that is on."""
    count = range(len(rows)); raising = [k for k in count if turned_on[rows[k][0]].raises]; sets = [k for k in count if rows[k][5]]; rest = [k for k in count if k not in raising and k not in sets]
    if len(rest)+bool(raising) > mixed:ons = [(k,) for k in [*raising, *rest]]; off = lambda on: [k for k in count if k < on[0] or k in sets and on[0] not in raising]
    else:
        ons = sorted((*first, *some) for first in [(), *((k,) for k in raising)] for n in range(len(rest)+1) for some in combinations(rest, n) if first or some); ons.sort(key=len)
        off = lambda on: [k for k in count if k not in on and (k in rest or on[0] not in raising or k < on[0])]
    return [(on, tuple(off(on))) for on in ons]+[((k,), tuple(j for j in [*raising, *sets] if j < k)) for k in sets]


def mixes(repaints, turned_on, left_out):
    """Material -> together() of the switches that repaint it, within MAX_COPIES; the last switches that find no place in it repaint nothing, the sets first."""
    def made(mixed, sets=True):return {i: together(rows if sets else [r for r in rows if not r[5]], turned_on, mixed) for i, rows in repaints.items()}
    def fits(*how):return sum(map(len, made(*how).values())) <= MAX_COPIES
    def drop(last):
        code = 'material_morph:' if all(moved is None for rows in repaints.values() for k, _, moved, *_ in rows if k == last) else 'uv_morph:'
        left_out.append(code+turned_on[last].name)
        for rows in repaints.values():rows[:] = [r for r in rows if r[0] != last]
    while not fits(1, False):drop(max(r[0] for rows in repaints.values() for r in rows if not r[5]))
    mixed = next(n for n in range(MIXED, 0, -1) if fits(n, False))
    while not fits(mixed):drop(max(r[0] for rows in repaints.values() for r in rows if r[5]))
    return made(mixed)


def expressions(moves):
    # It takes this module's sizes.
    from . import humanoid as general
    def plain(name):return re.sub('[-.]', '', key(name)).lower()
    out, by = {n: n for n in moves}, {}
    for n in moves:by.setdefault(plain(n), n)
    for standard, wanted in names()['expressions'].items():
        # A name two moods list goes to the first.
        found = next((by[w] for w in [plain(w) for w in wanted]+general.SHAPES[standard].split() if w in by and out[by[w]] == by[w]), None)
        # A file may use a standard name itself.
        if standard not in moves and found is not None:out[found] = standard
    return out


def blocks(moves, name, count):
    """Whether the expression closes the eyes; moves: standard name -> (vertices, moves)."""
    lids = np.zeros((count, 3)); np.add.at(lids, *moves.get('blink', (np.empty(0, int), np.empty((0, 3))))); at, way = moves[name]
    return not name.startswith('blink') and bool((way*lids[at]).sum() > CLOSES*max((lids*lids).sum(), 1e-12))


def rotation(turn):
    """The matrix of a body's Euler angles: about Z, then X, then Y."""
    (cx, cy, cz), (sx, sy, sz) = np.cos(turn), np.sin(turn)
    return np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])@np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])@np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])


def stiffness(spring, length):
    """The unit of the joint's constant depends on the author's masses, so only its order of size counts."""
    restores = LOCKED if np.isinf(spring) else .15 if spring <= 0 else .3+.1*np.clip(np.log10(spring), 0, 3)
    # The cloth solver's share of a turn it takes back in a step, as the share in 1/60 s and then as a speed.
    kept = (1-.2*restores)**4.5; return 60*length*(1-kept)/kept


def physics(file, skeleton, place, unit):
    """(Colliders, Springs) of the rigid bodies, adding the tips of chains to the skeleton's bones."""
    bones, to = skeleton.bones, skeleton.to; colliders, seen = [], []; parent = [b.parent for b in bones]; body_of, held = {}, set()
    for b in file.bodies:
        bone = int(to[b.bone]) if b.bone >= 0 else -1
        if bone < 0:continue
        if b.mode:
            if bone not in skeleton.body and bone not in skeleton.above and skeleton.carries[bone]:body_of[bone] = b
            continue
        held.add(bone); way = np.zeros(3)
        if b.shape == 1:axis = int(np.argmax(b.size)); radius = (b.size.sum()-b.size[axis])/2; way[axis] = max(b.size[axis]-radius, 0)
        else:radius = b.size[0]; way[1] = b.size[1]/2 if b.shape == 2 else 0
        way = rotation(b.turn)@way; colliders.append(Collider(bone, place(b.place-way), place(b.place+way), float(radius*unit))); seen.append(b)
    def end(bone):
        raw = file.bones[skeleton.order[bone]]; tail = raw.tail; return place(raw.head+tail) if isinstance(tail, tuple) else place(file.bones[tail].head) if tail >= 0 else None
    def reach(bone):
        """Where a swinging bone ends."""
        head, middle, far = bones[bone].head, place(body_of[bone].place), end(bone)
        # A ball swings by its middle, wherever the bone points.
        if not body_of[bone].shape and np.linalg.norm(middle-head) > .01:return middle
        if far is None or np.linalg.norm(far-head) < 1e-3:far = 2*middle-head
        return far if np.linalg.norm(far-head) >= 1e-3 else head-(0, .07, 0)
    def swing(bone, turns, axes):
        """How far a joint with these axes lets the bone swing: a turn about its own length moves it nowhere, one about an axis it leans from draws a cone."""
        way = (reach(bone)-bones[bone].head)*AXES@axes; way = abs(way)/np.linalg.norm(way); near = np.argmax(way); cone = np.sqrt(max(1-way[near]**2, 0))*np.sin(np.radians(min(turns[near], 180))/2)
        return float(max(np.delete(turns, near).max(), np.degrees(2*np.arcsin(cone))))
    def aside(b, bone):
        """Whether b hangs on the bone nearer its head than its end, where it says nothing of how that one turns."""
        return (far := end(bone)) is not None and np.linalg.norm(bones[b].head-bones[bone].head) < .5*np.linalg.norm(far-bones[bone].head)
    ties = {}
    for i, j, *_ in file.joined:
        for one, other in ((i, j), (j, i)):
            if min(i, j) >= 0 and file.bodies[one].bone >= 0:ties.setdefault(int(to[file.bodies[one].bone]), []).append(file.bodies[other])
    def apart(b, bone):
        """Whether joints tie b to what stays with her and not to the bone it hangs on, which then carries it but does not swing with it."""
        mine = ties.get(b, ()); return any(not t.mode for t in mine) and not any(t.bone >= 0 and to[t.bone] == bone for t in mine)
    above, hung = {}, set()
    for b in body_of:
        path = [b]
        while (p := parent[path[-1]]) >= 0 and p not in body_of and p not in held and p not in skeleton.body and p not in skeleton.above:path.append(p)
        above[b] = None
        if p in body_of:
            if aside(path[-1], p) or apart(b, p):hung.add(b)
            else:above[b] = path[:0:-1]
    chains = {}
    for leaf in sorted(set(body_of)-{parent[(above[b] or [b])[0]] for b in body_of if above[b] is not None}):
        chain = [leaf]
        while above[chain[0]] is not None:chain = [parent[(above[chain[0]] or chain)[0]], *above[chain[0]], *chain]
        chains[leaf] = chain
    springs_of, limits, held_by, near = {}, {}, set(), {}
    for a, b, k, locked, *turn in file.joined:
        if a >= 0 and b >= 0:near.setdefault(a, []).append((b, turn)); near.setdefault(b, []).append((a, turn))
        # A joint across a cloth says how far its chains part, not how far one bends.
        x, y = (int(to[file.bodies[i].bone]) if i >= 0 and file.bodies[i].bone >= 0 else -1 for i in (a, b))
        if y in ancestors(parent, x) if x >= 0 else False:x, y, b = y, x, a
        # One to what stays with her holds the other body, whichever the file names first.
        elif min(a, b) >= 0 and (y < 0 or x not in ancestors(parent, y)) and not file.bodies[b].mode:b = a
        if b >= 0:springs_of[id(file.bodies[b])] = max(springs_of.get(id(file.bodies[b]), 0), np.inf if locked else k)
        if x < 0 or y < 0 or x not in ancestors(parent, y):continue
        body = file.bodies[b]; held_by.add(id(body))
        # Without any turn the chain would be a rod: such a joint still gives where it moves.
        if body_of.get(y) is body and turn[0].max() > 1:limits[id(body)] = min(limits.get(id(body), 180.), swing(y, *turn))
    numbered = {id(b): i for i, b in enumerate(file.bodies)}
    for bone, body in body_of.items():
        # No joint ties it to a bone above: it turns as far as the joints between it and the body let it together.
        if id(body) in held_by:continue
        far, waiting = {numbered[id(body)]: 0.}, [(0., numbered[id(body)], False)]
        while waiting:
            most, i, turns = heapq.heappop(waiting)
            if not file.bodies[i].mode:
                if turns:limits[id(body)] = most
                break
            for j, turn in near.get(i, ()):
                if (both := most+swing(bone, *turn)) < far.get(j, 180.):far[j] = both; heapq.heappush(waiting, (both, j, turns or turn[0].max() > 1))
    group = {leaf: leaf for leaf in chains}
    def root(leaf):
        while group[leaf] != leaf:leaf = group[leaf]
        return leaf
    bodies = {id(b): bone for bone, b in body_of.items()}
    for a, b, *_ in file.joined:
        x, y = (bodies.get(id(file.bodies[i])) if i >= 0 else None for i in (a, b))
        if x is None or y is None or x == y or x in ancestors(parent, y) or y in ancestors(parent, x):continue
        mine = [leaf for leaf, chain in chains.items() if x in chain or y in chain]
        for leaf in mine[1:]:group[root(leaf)] = root(mine[0])
    rings = [root(leaf) for leaf in chains]; number = {r: i for i, r in enumerate(dict.fromkeys(r for r in rings if rings.count(r) > 1))}; springs = []
    for (leaf, chain), ring in zip(chains.items(), rings):
        tail = file.bones[skeleton.order[leaf]].tail; far = reach(leaf); tip = int(to[tail]) if isinstance(tail, int) and tail >= 0 and np.array_equal(far, end(leaf)) else -1
        if tip < 0 or parent[tip] != leaf:tip = len(bones); bones.append(Bone(bones[leaf].name+'_tip', leaf, far))
        whole = [*chain, tip]; lengths = [float(np.linalg.norm(bones[b].head-bones[a].head)) for a, b in zip(whole, whole[1:])]; lengths.append(lengths[-1]); rows = []
        for b, length in zip(whole, lengths):
            r = body_of.get(b, rows and rows[-1][0]); rows.append((r, stiffness(springs_of.get(id(r), 0), length), 1-(1-np.clip(r.damping, 0, 1))**(1/60), (min(r.size) if r.shape == 1 else r.size[0])*unit, limits.get(id(r), 180.)))
        mine = [body_of[b] for b in chain if b in body_of]
        touched = [i for i, c in enumerate(seen) if any(m.mask >> c.group & 1 and c.mask >> m.group & 1 for m in mine)]
        springs.append(Spring(bones[chain[0]].name, whole, np.array([r[1] for r in rows]), np.tile((0, -FALL, 0), (len(whole), 1)), np.array([r[2] for r in rows]), np.array([r[3] for r in rows]),
                              touched, number.get(ring), np.array([r[4] for r in rows]), chain[0] in hung))
    return colliders, springs


def rigid(file, skeleton, place, unit):
    """The Rigid of the file, None where its bodies move no bone but hers."""
    hers = skeleton.body | skeleton.above
    # One without mass never swings.
    modes = [b.mode if b.traits[0] > 0 else 0 for b in file.bodies]
    if not any(mode and b.bone >= 0 and (bone := int(skeleton.to[b.bone])) not in hers and skeleton.carries[bone] for mode, b in zip(modes, file.bodies)):return
    def frame(at, turn):return dict(place=place(at), axes=AXES[:, None]*rotation(turn))
    bodies = [dict(frame(b.place, b.turn), bone=int(skeleton.to[b.bone]) if b.bone >= 0 else -1, mode=mode, shape=b.shape, size=b.size, group=b.group, mask=b.mask,
                   **dict(zip(('mass', 'linearDamping', 'angularDamping', 'restitution', 'friction'), b.traits.tolist()))) for mode, b in zip(modes, file.bodies)]
    joints = [dict(frame(v[:3], v[3:6]), a=a, b=b, **dict(zip(('moveLow', 'moveHigh', 'turnLow', 'turnHigh', 'moveSpring', 'turnSpring'), np.split(v[6:], 6)))) for a, b, v in file.ties if min(a, b) >= 0]
    return Rigid(unit, bodies, joints)


def pictures(file, source, member):
    """Decode independent pictures together, keeping the file reads and pixel budget on the caller's thread."""
    needed = {t: source.named(member, file.textures[t]) or beside(member, file.textures[t]) for _, diffuse, _, _, t, corners, *_ in file.materials if t >= 0 and corners and diffuse[3] > 0}
    for t, path in list(needed.items()):
        if (found := GAME.search(path)) and source.holds(path):
            for slot, letters in MAPS.items():
                if (near := source.near(path[:found.start()]+found[1]+letters+found[3])) is not None:needed[t, slot] = near
    decoded, errors, pending = {}, {}, []
    def finish():
        for t, job in pending:
            try:decoded[t] = job.result()
            except ValueError:errors[t] = 'image_format:'+needed[t]
        pending.clear()
    size = largest = 0
    for t, path in needed.items():
        name = file.textures[t] if isinstance(t, int) else path
        if not source.holds(path):errors[t] = 'missing_texture:'+name; continue
        try:cost, read = images.decoder(source.file(path), name)
        except ValueError as e:
            # The maps the file does not name itself come last.
            if 'too_large' in str(e) and isinstance(t, int):raise
            errors[t] = 'image_format:'+name; continue
        # Allow up to 192 MiB beyond what the largest picture already needs on its own.
        if size+cost-max(cost, largest) > 192 << 20:finish(); size = largest = 0
        pending.append((t, images.workers().submit(read))); size += cost; largest = max(cost, largest)
    finish(); return decoded, errors


def material(file, i, decoded, errors, left_out, row=None):
    """row: its record as a switch leaves it, None for the file's own."""
    name, diffuse, ambient, both, texture, corners, outlined, shine, *_ = file.materials[i] if row is None else row; pixels = game = None
    if texture >= 0 and corners and diffuse[3] > 0:
        left_out += [errors.pop(k) for k in (texture, *((texture, slot) for slot in MAPS)) if k in errors]; pixels = decoded.get(texture)
        if found := GAME.search(file.textures[texture]):game = Painted(found[1]+'D', found[2].lower(), {slot: decoded[texture, slot] for slot in MAPS if (texture, slot) in decoded})
    shown = np.clip(diffuse[:3]*LIGHT+ambient, 0, 1); alpha = float(np.clip(diffuse[3], 0, 1))
    return Material(name, pixels, np.append(linear(shown), alpha), True, 0., 1., None, None, None, np.zeros(3), 'blend' if alpha < 1 else 'opaque', CUTOFF, i, both, outlined, shine, game)


def seen_through(material, uvs, triangles):
    """MikuMikuDance blends every triangle, so a soft edge counts as a hole's."""
    h, w = material.color.shape[:2]; at = np.einsum('ki,nij->nkj', INSIDE, uvs[triangles]).reshape(-1, 2) % 1
    alpha = material.color[(at[:, 1]*h).astype(int).clip(0, h-1), (at[:, 0]*w).astype(int).clip(0, w-1), 3]; seen = alpha > 12
    return 'blend' if (seen & (alpha < 243)).sum() > SOFT*seen.sum() else 'mask' if (alpha < 255*CUTOFF).any() else 'opaque'


def model(source, member, data):
    file = File(data); file.rest(); left_out = ['damaged:'+n for n in dict.fromkeys(file.damaged)]+['soft_body:'+n for n in file.soft]; weights = np.maximum(np.where(file.joints >= 0, known(file.weights), 0), 0)
    # A vertex no bone holds follows its first.
    weights[weights.sum(1) <= 0, 0] = 1; file.weights = weights/weights.sum(1, keepdims=True); file.joints[:, 0] = np.maximum(file.joints[:, 0], 0)
    if sum(m[5] for m in file.materials) > 3*len(file.triangles) or any(m[5] < 0 or m[5] % 3 for m in file.materials):raise bad_model('index', 'material')
    parts = np.split(file.triangles, np.cumsum([m[5]//3 for m in file.materials])); drawn = [t.ravel() for t, m in zip(parts, file.materials) if m[1][3] > 0]
    unit = UNIT; height = float(np.ptp(file.positions[np.concatenate(drawn), 1])) if sum(map(len, drawn)) else 0
    if height > 0 and not HEIGHTS[0] <= height*UNIT <= HEIGHTS[1]:unit = HEIGHT/height; left_out.append('height:%.3g' % (height*UNIT))
    def place(p):return np.asarray(p, float)*AXES*unit
    skeleton = Skeleton(file, place, left_out); colliders, springs = physics(file, skeleton, place, unit)
    # Vertex morphs and pictures read disjoint records. Keep their reports in file order.
    changes = images.workers().submit(displacements, file, left_out)
    skipped = []; turned_on, waiting, repaints = switches(file, skipped, carriers(file, skeleton.slots)); looks = mixes(repaints, turned_on, skipped); original = file.materials
    for s in turned_on:s.raises *= unit
    file.materials = [dressed(m, [waiting[i]])[0] if i in waiting else m for i, m in enumerate(original)]
    decoded, errors = pictures(file, source, member)
    found = changes.result(); left_out.extend(skipped); called = expressions(found)
    moves = {called[n]: (at, place(way)) for n, (at, way, _) in found.items()}; positions, uvs = place(file.positions), known(file.uvs); joints = skeleton.to[np.maximum(file.joints, 0)]
    # A bone left out moves nothing, and what it holds stays with the root.
    joints = np.maximum(joints, 0)
    materials, meshes, variants = [], [], []
    def painted(i, *marks, alone=False):
        """(material i after what shows it, but for one that shows alone, and the changes `marks`)."""
        marks = [*([waiting[i]] if i in waiting and not alone else []), *marks]; row, factor, added = dressed(original[i], marks) if marks else (original[i], np.ones(4), np.zeros(4)); m = material(file, i, decoded, errors, left_out, row)
        if m.color is not None and ((factor != 1).any() or added.any()):m.color = repainted(m.color, factor, added)
        return m
    def finish(m, i, uvs, triangles):
        if m.alpha == 'opaque' and m.color is not None:m.alpha = seen_through(m, uvs, triangles)
        # What waits to be shown is painted over what is always there, up to its soft edge.
        if i in waiting and m.alpha == 'mask':m.alpha = 'blend'
    for i, (name, *_) in enumerate(file.materials):
        # The mirror to the Model's axes turns the triangles over.
        triangles = parts[i][:, ::-1]; m = painted(i); materials.append(m)
        if m.factor[3] <= 0:left_out.append('hidden_material:'+name); continue
        if not len(triangles):continue
        finish(m, i, uvs, triangles); used, local = np.unique(triangles, return_inverse=True); local = local.reshape(-1, 3); p = positions[used]
        mesh = Mesh(name, i, p, normals(p, file.normals[used]*AXES, local), uvs[used], joints[used], file.weights[used], local); new = np.full(len(positions), -1); new[used] = np.arange(len(used)); meshes.append(mesh)
        for n, (at, way) in moves.items():
            if (here := new[at] >= 0).any():mesh.morphs[n] = new[at][here], way[here]
        mine = repaints.get(i, [])
        for on, off in looks.get(i, ()):
            alone = any(mine[k][4] for k in on); made = painted(i, *(mine[k][1] for k in on if mine[k][1] is not None), alone=alone); places, shapes = uvs.copy(), {}
            for k in on:
                if mine[k][2] is not None:places[mine[k][2][0]] += mine[k][2][1]
                if mine[k][3] is not None:
                    at, way, turned = mine[k][3]; moved, facing = np.zeros_like(positions), file.normals*AXES; moved[at], facing[at] = place(way), turned*AXES
                    shapes[len(meshes)-1] = moved[used], normals(p+moved[used], facing[used], local)
            # Two that are both on may leave nothing of it.
            if made.factor[3] <= 1e-3:continue
            # What is soft or has holes stays so where the picture under it is not: the same material draws it.
            finish(made, i, places, triangles); made.alpha = max(m.alpha, made.alpha, key=('opaque', 'mask', 'blend').index); variants.append(Variant(i, made, {len(meshes)-1: places[used]}, [mine[k][0] for k in on], [mine[k][0] for k in off], shapes, alone))
    shown = {n: [(i, n, 1.) for i, m in enumerate(meshes) if n in m.morphs] for n in moves}
    shapes = {n: Expression(binds, blocks(moves, n, len(positions))) for n, binds in shown.items() if binds}
    return Model(Info(name=file.name.strip() or None, comment=file.comment.strip() or None), skeleton.bones, skeleton.humanoid, materials, meshes,
                 shapes, None, springs, colliders, skeleton.constraints, turned_on, variants, left_out,
                 {n: (called[n], panel) for n, (*_, panel) in found.items() if called[n] in shapes}, rigid(file, skeleton, place, unit))


def read(source, member, data=None):
    return check(model(source, member, source.file(member) if data is None else data))
