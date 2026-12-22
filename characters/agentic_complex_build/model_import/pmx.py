"""Read a PMX 2.0 or 2.1 file (MikuMikuDance) into a Model."""
from dataclasses import dataclass
from importlib import resources
import json
import posixpath
import re
import struct
import unicodedata

import numpy as np

from ..motion_import.gltf import _quat_matrix
from . import images
from .model import REQUIRED, Bone, Collider, Constraint, Expression, Info, Material, Mesh, Model, Spring, bad_model, check

# Metres in the file's unit, and the height in metres of a model that comes out no person's size with it.
UNIT, HEIGHT = .08, 1.6
HEIGHTS = .3, 3.
# The file's axes are left-handed, Y up, facing -Z, her left at +X.
AXES = np.array([1., 1, -1])
# The most rows of a file's group morphs, those of the morphs in them counted again for each group.
MAX_SPREAD = 2**26
# Bone flags.
TAIL_BONE, IK, APPEND_TURN, APPEND_MOVE, FIXED_AXIS, OWN_AXES, OUTER_PARENT = 1, 0x20, 0x100, 0x200, 0x400, 0x800, 0x2000
# MikuMikuDance's light on the diffuse colour; it adds the ambient one.
LIGHT = 154/255
# The fall of its physics, 98 units/s², as the speed a spring gains in 1/60 s.
FALL = 98*UNIT/60
CUTOFF = .5
# The least share of a surface half clear that makes it a layer over another.
SOFT = .25
# Where a triangle's texture is looked at for holes: barycentric points inside it.
INSIDE = np.array([(a, b, 7-a-b) for a in range(1, 6) for b in range(1, 7-a)])/7
# A blink moves the lids at least this share of the way in an expression that closes the eyes; an expression that moves the vowels'
# vertices by this share of their own way shapes the mouth.
CLOSES, SHAPES = .4, .3


class Data:
    """The file's bytes from the front; every length is checked against what is left before it is used."""

    def __init__(self, data):self.data, self.at = data, 0

    def take(self, size):
        if not 0 <= size <= len(self.data)-self.at:raise bad_model('truncated', self.at)
        self.at += size; return self.data[self.at-size:self.at]

    def one(self, form):
        values = struct.unpack('<'+form, self.take(struct.calcsize('<'+form))); return values if len(values) > 1 else values[0]

    def count(self, least):
        """A count of items of at least `least` bytes each."""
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


class File:
    """The records of a PMX file in the file's own axes, units and numbering."""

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
        """The records after the textures."""
        d = self.d
        self.materials = [self.read_material() for _ in range(d.count(80))]; self.bones = [self.read_bone() for _ in range(d.count(26))]
        self.morphs = [self.read_morph() for _ in range(d.count(14))]
        for _ in range(d.count(13)):
            # A panel of its window.
            self.text(); self.text(); d.one('B')
            for _ in range(d.count(2)):self.index(self.morph if d.one('B') else self.bone)
        self.bodies = [self.read_body() for _ in range(d.count(70))]; self.joined = [self.read_joint() for _ in range(d.count(107))]
        self.soft = [self.read_soft() for _ in range(d.count(120))] if self.version > 2 else []
        if d.at != len(d.data):raise bad_model('trailing', len(d.data)-d.at)
        n = len(self.bones); parent = [b.parent for b in self.bones]; at = parent+[b.tail for b in self.bones if b.flags & TAIL_BONE]+[b.append[0] for b in self.bones if b.append]+[i for b in self.bones if b.ik for i in (b.ik[0], *b.ik[1])]+[b.bone for b in self.bodies]
        if not n or any(not -1 <= i < n for i in at) or self.joints.size and self.joints.max() >= n:raise bad_model('joint', 'pmx')
        for i in range(n):ancestors(parent, i)
        if any(not -1 <= i < len(self.bodies) for _, a, b, _ in self.joined for i in (a, b)):raise bad_model('body')
        for name, _, _, _, texture, _ in self.materials:
            if not -1 <= texture < len(self.textures):raise bad_model('index', name)
        for name, kind, rows in self.morphs:
            if kind == 0 and len(rows) and not -1 <= rows['i'].min() <= rows['i'].max() < len(self.morphs):raise bad_model('morph', name)

    def read_material(self):
        """(name, diffuse RGBA, ambient RGB, whether two-sided, texture, how many corners it draws)."""
        d = self.d; name, english = self.text(), self.text()
        diffuse = np.array(d.one('4f')); d.one('4f'); ambient = np.array(d.one('3f')); flags = d.one('B'); d.one('5f'); texture = self.index(self.texture)
        self.index(self.texture); d.one('B'); shared = d.one('B'); d.one('B') if shared else self.index(self.texture); self.text(); return name or english, diffuse, ambient, bool(flags & 1), texture, d.one('i')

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
        name = self.text(); english = self.text(); self.d.one('B'); kind = self.d.one('B')
        if kind > 10:raise bad_model('morph', name)
        row = {0: [('i', self.morph), ('w', '<f4')], 1: [('i', self.vertex), ('v', '<f4', 3)], 2: [('i', self.bone), ('v', '<f4', 3), ('q', '<f4', 4)], 8: [('i', self.material), ('v', 'V113')],
               9: [('i', self.morph), ('w', '<f4')], 10: [('i', self.body), ('v', 'V25')]}.get(kind, [('i', self.vertex), ('v', '<f4', 4)])
        rows = self.d.rows(row, self.d.count(np.dtype(row).itemsize)); most = {0: None, 1: len(self.positions), 2: len(self.bones)}.get(kind)
        if most is not None and len(rows) and not 0 <= rows['i'].min() <= rows['i'].max() < most:raise bad_model('morph', name)
        return name or english, kind, rows

    def read_body(self):
        d = self.d; self.text(); self.text(); bone, (group, mask, shape) = self.index(self.bone), d.one('BHB'); size, place, turn = (np.array(d.one('3f')) for _ in range(3))
        _, slows, turns_less, _, _, mode = d.one('5fB'); return Body(bone, group, mask, shape, size, place, turn, max(slows, turns_less), mode)

    def read_joint(self):
        """(kind, body, body, the springs of its three turns)."""
        d = self.d; self.text(); self.text(); kind, a, b = d.one('B'), self.index(self.body), self.index(self.body); d.one('18f'); d.one('3f'); return kind, a, b, d.one('3f')

    def read_soft(self):
        d = self.d; name = self.text(); self.text(); d.one('B'); self.index(self.material); d.one('BHB'); d.one('2i2fi'); d.one('18f'); d.one('4i'); d.one('3f')
        d.rows([('body', self.body), ('vertex', self.vertex), ('near', 'u1')], d.count(3)); d.rows(self.vertex, d.count(1)); return name


def textures(data):
    """The names a PMX file calls its textures by."""
    return File(data).textures


def beside(member, texture):
    """A texture's name in the source of the PMX file `member`."""
    texture = texture.replace('\\', '/'); return posixpath.join(posixpath.dirname(member.replace('\\', '/')), texture)


def key(name):return re.sub(r'[\s_]', '', unicodedata.normalize('NFKC', name)).replace('〜', '~')


def names():return json.loads(resources.files(__package__).joinpath('pmx_names.json').read_text(encoding='utf-8'))


def sided(name):
    """('left', 'right' or '', the name without it)."""
    name = key(name)
    for side, marks in dict(left='左L', right='右R').items():
        if name[:1] == marks[0]:return side, name[1:]
        if name[-1:] == marks[0] or re.search(r'[^A-Za-z]\.?'+marks[1]+'$', name):return side, name[:-1].rstrip('.')
    return '', name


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
    if general.required(out) < len(REQUIRED):
        # The names of another program, else the places.
        parent = [b.parent for b in bones]; usable = np.zeros(len(bones), bool)
        for i in np.flatnonzero(weight > 0):usable[[i, *ancestors(parent, i)]] = True
        usable &= [not b.flags & IK for b in bones]
        return max([out]+[general.body([Bone(getattr(b, label) or b.name, b.parent, b.head) for b in bones], usable, weight)[1] for label in ('name', 'english')], key=general.required)
    for side in ('left', 'right'):
        base, tip, wrist, knuckle = (out.get(side+s) for s in ('ThumbProximal', 'ThumbDistal', 'Hand', 'IndexProximal'))
        if side+'ThumbMetacarpal' in out or None in (base, tip, wrist, knuckle):continue
        # Without a bone 0 the thumb's bone 1 may be the one in the palm.
        if np.linalg.norm(bones[base].head-bones[wrist].head) < .5*np.linalg.norm(bones[knuckle].head-bones[wrist].head):
            out[side+'ThumbMetacarpal'], out[side+'ThumbProximal'] = base, tip; del out[side+'ThumbDistal']
    return out


def ancestors(parent, b):
    """The bones above b, nearest first."""
    out = []
    while (b := parent[b]) >= 0:
        out.append(b)
        if len(out) > len(parent):raise bad_model('skeleton', b)
    return out


class Skeleton:
    """The bones a Model keeps of a file's. bones, humanoid: the Model's.  to: file bone -> the Model's bone that carries what it moves."""

    def __init__(self, file, place, left_out):
        raw = file.bones; n = len(raw); parent = [b.parent for b in raw]; weight = np.zeros(n); held = file.weights > 0; np.add.at(weight, file.joints[held], file.weights[held])
        self.slots = humanoid(raw, weight); body = set(self.slots.values()); driven = {b.bone for b in file.bodies if b.mode}; into = list(range(n))
        def last(b):
            while into[b] != b:b = into[b]
            return b
        def same(a, b):return np.linalg.norm(raw[a].head-raw[b].head) < .02
        def join(b, other):
            if b not in body and b not in driven and last(other) != b and b not in ancestors(parent, other):into[b] = other
        for i, b in enumerate(raw):
            # The legs' skin hangs on copies of the leg bones that take their whole turn.
            if b.flags & APPEND_TURN and b.append[0] >= 0 and abs(b.append[1]-1) < 1e-3 and same(i, b.append[0]):join(i, b.append[0])
        for i, b in enumerate(raw):
            # A sleeve's or a cape's bones that IK keeps along the arm, whose bones lie at the same places.
            for link in b.ik[1] if b.ik else ():
                if link < 0 or link in body:continue
                if (twin := next((a for a in ancestors(parent, i) if a in body and same(a, link)), None)) is not None:join(link, twin)
                elif weight[link] > 0:left_out.append('ik:'+raw[link].name)
        for i in range(n):
            if last(i) != i:weight[last(i)] += weight[i]; weight[i] = 0
        on = {last(b.bone) for b in file.bodies if b.bone >= 0}; gone = {i for i, b in enumerate(raw) if b.flags & IK and weight[i] <= 0 and i not in body and i not in on}
        def kept(b):
            passed = set()
            while b >= 0 and (last(b) != b or b in gone):
                if b in passed:raise bad_model('skeleton', raw[b].name)
                passed.add(b); b = last(b) if last(b) != b else parent[b]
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
        # Whether a bone or one below it moves a vertex.
        self.carries = self.weight > 0
        for i in range(len(order)-1, -1, -1):
            if self.carries[i] and parents[i] >= 0:self.carries[parents[i]] = True
        self.constraints = []
        for i, b in enumerate(order):
            # A clip poses the body's own bones.
            if not raw[b].flags & APPEND_TURN or raw[b].append[0] < 0 or i in self.body or i in self.above or not self.carries[i]:continue
            source = int(self.to[raw[b].append[0]])
            if source not in (i, -1) and raw[b].append[1]:self.constraints.append(Constraint(i, source, float(raw[b].append[1])))


def powers(q, share):
    """The turn of the unit quaternion q (x, y, z, w) times share."""
    q = np.asarray(q, float); q = q/max(np.linalg.norm(q), 1e-9); q = -q if q[3] < 0 else q; size = np.linalg.norm(q[:3]); half = np.arctan2(size, q[3])*share
    return np.append(q[:3]/max(size, 1e-9)*np.sin(half), np.cos(half))


def after(p, q):
    """The quaternion of the turn q, then p."""
    return np.append(p[3]*q[:3]+q[3]*p[:3]+np.cross(p[:3], q[:3]), p[3]*q[3]-p[:3]@q[:3])


def posed(file, moves):
    """How far each vertex goes when bones move: [(bone, move, turn, share)], in the file's axes."""
    bones = file.bones; still = np.zeros(3), np.array([0., 0, 0, 1]); own, whole = {}, {}
    for b, move, turn, share in moves:
        before = own.get(b, still); own[b] = before[0]+np.asarray(move, float)*share, after(before[1], powers(turn, share))
    for b in range(len(bones)):
        line = {}
        while b >= 0 and b not in whole and b not in line:line[b] = None; b = bones[b].append[0] if bones[b].append else -1
        for b in reversed(line):
            # What a bone adds of another's holds what that one adds.
            move, turn = own.get(b, still); source = whole.get(bones[b].append[0], still) if bones[b].append else still
            if source is not still and bones[b].flags & APPEND_TURN:turn = after(turn, powers(source[1], bones[b].append[1]))
            if source is not still and bones[b].flags & APPEND_MOVE:move = move+source[0]*bones[b].append[1]
            whole[b] = still if move is still[0] and turn is still[1] else (move, turn)
    out = [None]*len(bones); parent = [b.parent for b in bones]; level = np.eye(3)
    def at(i):
        b = bones[i]; move, turn = whole[i]; turn = level if turn is still[1] else _quat_matrix(turn)
        # The turn about the file's origin and the move that take a rest place to its posed one.
        local = turn, b.head+move-turn@b.head
        if b.parent < 0:return local
        above = out[b.parent]; return above[0]@local[0], above[0]@local[1]+above[1]
    for i in range(len(bones)):
        for b in [*ancestors(parent, i)[::-1], i]:
            if out[b] is None:out[b] = at(b)
    turns, shifts = np.array([o[0] for o in out]), np.array([o[1] for o in out]); held = np.maximum(file.joints, 0); total = np.zeros_like(file.positions)
    for k in range(4):
        w = np.where(file.joints[:, k] >= 0, file.weights[:, k], 0)[:, None]; total += w*(np.einsum('nij,nj->ni', turns[held[:, k]], file.positions)+shifts[held[:, k]]-file.positions)
    return total


def spread(morphs, i):
    """{morph: its whole share in the morph i}, i and groups among them, each after the groups it is in; what leads back to a group it is in counts nothing."""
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
    """Name -> (vertices, moves) of each morph that moves some, in the file's axes: groups spread out, bone morphs as what they do to the skin."""
    out, rows_left = {}, MAX_SPREAD
    for i, (name, kind, rows) in enumerate(file.morphs):
        if kind > 2:left_out.append(('material_morph:' if kind == 8 else 'uv_morph:' if kind < 8 else 'physics_morph:' if kind == 10 else 'flip_morph:')+name); continue
        total = np.zeros_like(file.positions); bones = []
        shares = spread(file.morphs, i) if kind == 0 else {i: 1.}; rows_left -= sum(len(file.morphs[j][2]) for j in shares) if kind == 0 else 0
        if rows_left < 0:raise bad_model('morph', name)
        for j, share in shares.items():
            _, k, rows = file.morphs[j]
            if k == 1:np.add.at(total, rows['i'], rows['v'].astype(float)*share)
            elif k == 2:bones += [(int(r['i']), r['v'], r['q'], share) for r in rows]
        if bones:total += posed(file, bones)
        at = np.flatnonzero(np.linalg.norm(total, axis=1) > 1e-5)
        if not len(at):continue
        base, k = name, 2
        while name in out:name, k = f'{base}_{k}', k+1
        out[name] = at, total[at]
    return out


def expressions(moves):
    """Morph name -> its standard name, else its own."""
    out, by = {n: n for n in moves}, {}
    for n in moves:by.setdefault(key(n), n)
    for standard, wanted in names()['expressions'].items():
        found = next((by[key(w)] for w in wanted if key(w) in by), None)
        # A file may use a standard name itself.
        if standard not in moves and found is not None:out[found] = standard
    return out


def blocks(moves, name, count):
    """(whether the morph closes the eyes, whether it shapes the mouth); moves: standard name -> (vertices, moves)."""
    def dense(n):
        out = np.zeros((count, 3)); at, way = moves.get(n, (np.empty(0, int), np.empty((0, 3)))); out[at] = way; return out
    mine, lids = dense(name), dense('blink'); far = [np.linalg.norm(dense(v), axis=1) for v in ('aa', 'ih', 'ou', 'ee', 'oh')]; mouth = max(far, key=np.sum); size = np.linalg.norm(mine, axis=1)
    return not name.startswith('blink') and bool((mine*lids).sum() > CLOSES*max((lids*lids).sum(), 1e-12)), \
        name not in ('aa', 'ih', 'ou', 'ee', 'oh') and bool(size[mouth > 1e-4].sum() > SHAPES*max(mouth.sum(), 1e-9))


def rotation(turn):
    """The matrix of a body's Euler angles: about Z, then X, then Y."""
    (cx, cy, cz), (sx, sy, sz) = np.cos(turn), np.sin(turn)
    return np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])@np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])@np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])


def stiffness(spring, length):
    """The Spring stiffness of a bone `length` metres long whose joint has the spring constant `spring`. The constant's unit depends on
    the author's masses, so only its order of size counts."""
    restores = .15 if spring <= 0 else .3+.1*np.clip(np.log10(spring), 0, 3)
    # The cloth solver's share of a turn it takes back in a step, as the share in 1/60 s and then as a speed.
    kept = (1-.2*restores)**4.5; return 60*length*(1-kept)/kept


def physics(file, skeleton, place, unit):
    """(Colliders, Springs) of the rigid bodies, adding the tips of chains to the skeleton's bones."""
    bones, to = skeleton.bones, skeleton.to; colliders, seen = [], []; parent = [b.parent for b in bones]; body_of, held = {}, set()
    for b in file.bodies:
        bone = int(to[b.bone]) if b.bone >= 0 else -1
        if bone < 0:continue
        if b.mode:
            if bone not in skeleton.body and bone not in skeleton.above and skeleton.carries[bone]:body_of.setdefault(bone, b)
            continue
        held.add(bone); way = np.zeros(3)
        if b.shape == 1:axis = int(np.argmax(b.size)); radius = (b.size.sum()-b.size[axis])/2; way[axis] = max(b.size[axis]-radius, 0)
        else:radius = b.size[0]; way[1] = b.size[1]/2 if b.shape == 2 else 0
        way = rotation(b.turn)@way; colliders.append(Collider(bone, place(b.place-way), place(b.place+way), float(radius*unit))); seen.append(b)
    above = {}
    for b in body_of:
        # Bones without a body between two that swing swing along.
        path = [b]
        while (p := parent[path[-1]]) >= 0 and p not in body_of and p not in held and p not in skeleton.body and p not in skeleton.above:path.append(p)
        above[b] = path[:0:-1] if p in body_of else None
    chains = {}
    for leaf in sorted(set(body_of)-{parent[(above[b] or [b])[0]] for b in body_of if above[b] is not None}):
        chain = [leaf]
        while above[chain[0]] is not None:chain = [parent[(above[chain[0]] or chain)[0]], *above[chain[0]], *chain]
        chains[leaf] = chain
    springs_of = {}
    for _, _, b, k in file.joined:
        # Of its three springs the one about the bone's own length is often the odd one out.
        if b >= 0:springs_of[id(file.bodies[b])] = max(springs_of.get(id(file.bodies[b]), 0), float(np.median(k)))
    group = {leaf: leaf for leaf in chains}
    def root(leaf):
        while group[leaf] != leaf:leaf = group[leaf]
        return leaf
    bodies = {id(b): bone for bone, b in body_of.items()}
    for _, a, b, _ in file.joined:
        x, y = (bodies.get(id(file.bodies[i])) if i >= 0 else None for i in (a, b))
        if x is None or y is None or x == y or x in ancestors(parent, y) or y in ancestors(parent, x):continue
        mine = [leaf for leaf, chain in chains.items() if x in chain or y in chain]
        for leaf in mine[1:]:group[root(leaf)] = root(mine[0])
    rings = [root(leaf) for leaf in chains]; number = {r: i for i, r in enumerate(dict.fromkeys(r for r in rings if rings.count(r) > 1))}; springs = []
    for (leaf, chain), ring in zip(chains.items(), rings):
        raw = file.bones[skeleton.order[leaf]]; tail, end = raw.tail, None; tip = int(to[tail]) if isinstance(tail, int) and tail >= 0 else -1
        if isinstance(tail, tuple):end = place(raw.head+tail)
        elif tail >= 0:end = place(file.bones[tail].head)
        if end is None or np.linalg.norm(end-bones[leaf].head) < 1e-3:
            # Its body reaches as far past its middle as it starts before it.
            tip, end = -1, 2*place(body_of[leaf].place)-bones[leaf].head
            if np.linalg.norm(end-bones[leaf].head) < 1e-3:end = bones[leaf].head-(0, .07, 0)
        if tip < 0 or parent[tip] != leaf:tip = len(bones); bones.append(Bone(bones[leaf].name+'_tip', leaf, end))
        whole = [*chain, tip]; lengths = [float(np.linalg.norm(bones[b].head-bones[a].head)) for a, b in zip(whole, whole[1:])]; lengths.append(lengths[-1]); rows = []
        for b, length in zip(whole, lengths):
            r = body_of.get(b, rows and rows[-1][0]); rows.append((r, stiffness(springs_of.get(id(r), 0), length), 1-(1-np.clip(r.damping, 0, 1))**(1/60), (min(r.size) if r.shape == 1 else r.size[0])*unit))
        mine = [body_of[b] for b in chain if b in body_of]
        touched = [i for i, c in enumerate(seen) if any(m.mask >> c.group & 1 and c.mask >> m.group & 1 for m in mine)]
        springs.append(Spring(bones[chain[0]].name, whole, np.array([r[1] for r in rows]), np.tile((0, -FALL, 0), (len(whole), 1)), np.array([r[2] for r in rows]), np.array([r[3] for r in rows]),
                              touched, number.get(ring)))
    return colliders, springs


def material(file, i, source, member, decoded, left_out):
    """The Material of the file's material i, without a picture when nothing of it shows; whether it has holes shows on its triangles."""
    name, diffuse, ambient, both, texture, corners = file.materials[i]; pixels = None
    if texture >= 0 and corners and diffuse[3] > 0:
        if texture not in decoded:
            path = beside(member, file.textures[texture]); decoded[texture] = None
            if not source.holds(path):left_out.append('missing_texture:'+file.textures[texture])
            else:
                data = source.file(path)
                try:decoded[texture] = images.decode(data, file.textures[texture])
                except ValueError as e:
                    if 'images_too_large' in str(e):raise
                    left_out.append('image_format:'+file.textures[texture])
        pixels = decoded[texture]
    shown = np.clip(diffuse[:3]*LIGHT+ambient, 0, 1); linear = np.where(shown <= .04045, shown/12.92, ((shown+.055)/1.055)**2.4); alpha = float(np.clip(diffuse[3], 0, 1))
    return Material(name, pixels, np.append(linear, alpha), True, 0., 1., None, None, None, np.zeros(3), 'blend' if alpha < 1 else 'opaque', CUTOFF, i, both)


def seen_through(material, uvs, triangles):
    """How the texture is see-through on the triangles: MikuMikuDance blends every one, so a soft edge counts as a hole's."""
    h, w = material.color.shape[:2]; at = np.einsum('ki,nij->nkj', INSIDE, uvs[triangles]).reshape(-1, 2) % 1
    alpha = material.color[(at[:, 1]*h).astype(int).clip(0, h-1), (at[:, 0]*w).astype(int).clip(0, w-1), 3]
    return 'blend' if ((alpha > 12) & (alpha < 243)).mean() > SOFT else 'mask' if (alpha < 255*CUTOFF).any() else 'opaque'


def model(source, member):
    """The Model of the PMX file `member` of a Source."""
    file = File(source.file(member)); file.rest(); left_out = ['soft_body:'+n for n in file.soft]; weights = np.maximum(np.where(file.joints >= 0, file.weights, 0), 0)
    # A vertex no bone holds follows its first.
    weights[weights.sum(1) <= 0, 0] = 1; file.weights = weights/weights.sum(1, keepdims=True); file.joints[:, 0] = np.maximum(file.joints[:, 0], 0)
    if sum(m[5] for m in file.materials) > 3*len(file.triangles) or any(m[5] < 0 or m[5] % 3 for m in file.materials):raise bad_model('index', 'material')
    parts = np.split(file.triangles, np.cumsum([m[5]//3 for m in file.materials])); drawn = [t.ravel() for t, m in zip(parts, file.materials) if m[1][3] > 0]
    unit = UNIT; height = float(np.ptp(file.positions[np.concatenate(drawn), 1])) if sum(map(len, drawn)) else 0
    if height > 0 and not HEIGHTS[0] <= height*UNIT <= HEIGHTS[1]:unit = HEIGHT/height; left_out.append('height:%.3g' % (height*UNIT))
    def place(p):return np.asarray(p, float)*AXES*unit
    skeleton = Skeleton(file, place, left_out); colliders, springs = physics(file, skeleton, place, unit); found = displacements(file, left_out); called = expressions(found)
    moves = {called[n]: (at, place(way)) for n, (at, way) in found.items()}; positions, normals = place(file.positions), file.normals*AXES; joints = skeleton.to[np.maximum(file.joints, 0)]
    # A bone left out moves nothing, and what it holds stays with the root.
    joints = np.maximum(joints, 0); materials, meshes, decoded = [], [], {}
    for i, (name, *_) in enumerate(file.materials):
        # The mirror to the Model's axes turns the triangles over.
        triangles = parts[i][:, ::-1]; m = material(file, i, source, member, decoded, left_out); materials.append(m)
        # An effect that only a material morph shows.
        if m.factor[3] <= 0:left_out.append('hidden_material:'+name); continue
        if not len(triangles):continue
        if m.alpha == 'opaque' and m.color is not None:m.alpha = seen_through(m, file.uvs, triangles)
        used, local = np.unique(triangles, return_inverse=True); local = local.reshape(-1, 3); p, normal = positions[used], normals[used].copy()
        lost = np.linalg.norm(normal, axis=1) < 1e-6
        if lost.any():
            corner = p[local]; around = np.zeros_like(p)
            for k in range(3):np.add.at(around, local[:, k], np.cross(corner[:, 1]-corner[:, 0], corner[:, 2]-corner[:, 0]))
            around[np.linalg.norm(around, axis=1) < 1e-12] = 0, 1, 0; normal[lost] = around[lost]
        mesh = Mesh(name, i, p, normal/np.linalg.norm(normal, axis=1, keepdims=True), file.uvs[used], joints[used], file.weights[used], local); new = np.full(len(positions), -1); new[used] = np.arange(len(used)); meshes.append(mesh)
        for n, (at, way) in moves.items():
            if (here := new[at] >= 0).any():mesh.morphs[n] = new[at][here], way[here]
    shown = {n: [(i, n, 1.) for i, m in enumerate(meshes) if n in m.morphs] for n in moves}
    return Model(Info(name=file.name.strip() or None, comment=file.comment.strip() or None), skeleton.bones, skeleton.humanoid, materials, meshes,
                 {n: Expression(binds, *blocks(moves, n, len(positions))) for n, binds in shown.items() if binds}, None, springs, colliders, skeleton.constraints, left_out)


def read(source, member):
    """The checked Model of the PMX file `member` of a Source."""
    return check(model(source, member))
