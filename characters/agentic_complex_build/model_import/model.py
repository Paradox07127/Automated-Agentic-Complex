"""Axes of the model every reader fills: metres, Y up, she faces +Z and her left is +X; texture coordinates are glTF's, v down."""
from dataclasses import dataclass, field

import numpy as np

# The largest number in a file that is meant: a place in metres, a weight or a strength.
MOST = 1e6
# The humanoid slots (VRM 1.0 names) a model needs: the renderer's own required ones (private/renderer/core/src/character.cpp).
REQUIRED = ('hips', 'spine', 'head', *(side+part for side in ('left', 'right') for part in
                                       ('UpperLeg', 'LowerLeg', 'Foot', 'UpperArm', 'LowerArm', 'Hand')))


@dataclass
class Bone:
    name: str
    # -1 for a root; a parent comes before its children.
    parent: int
    # Its place in the rest pose.
    head: np.ndarray


@dataclass
class Painted:
    """What the game's own artists painted."""
    # The colour's own name.
    name: str
    # face, body, hair, iris or cloth.
    part: str
    # The shader's name of a map -> its pixels as the shader reads them.
    maps: dict[str, np.ndarray]


@dataclass
class Material:
    name: str
    # Pixels (height, width, 4) uint8 sRGB, None for a plain colour.
    color: np.ndarray | None
    # Linear RGBA that multiplies the colour.
    factor: np.ndarray
    toon: bool
    metallic: float
    roughness: float
    # Pixels whose green multiplies roughness and blue metallic.
    metal_map: np.ndarray | None
    normal: np.ndarray | None
    emission: np.ndarray | None
    emission_factor: np.ndarray
    # 'opaque'; 'mask': cut out where the colour's alpha is under `cutoff`; 'blend'.
    alpha: str
    cutoff: float
    # Of see-through layers at one depth the higher is drawn later.
    order: int
    two_sided: bool
    # Whether a line is drawn round it.
    outlined: bool = True
    # How strongly the file makes it shine, 0 to 1; None where it does not say.
    shine: float | None = None
    # Set where its colour is a texture of a game character.
    game: Painted | None = None


@dataclass
class Mesh:
    name: str
    material: int
    positions: np.ndarray
    normals: np.ndarray
    uvs: np.ndarray
    # Four bones (index into Model.bones) and weights a vertex; the weights sum to 1.
    joints: np.ndarray
    weights: np.ndarray
    # (n, 3), counter-clockwise from outside.
    triangles: np.ndarray
    # Shape key name -> (the vertices it moves, their (n, 3) moves in metres).
    morphs: dict[str, tuple[np.ndarray, np.ndarray]] = field(default_factory=dict)
    # How far the gaze moves each vertex, in metres; only irises move. check() fills it.
    gaze: np.ndarray | None = None
    # The mesh it is the copy of in another Variant, as an index into Model.meshes.
    like: int | None = None


@dataclass
class Expression:
    # [(mesh index, shape key name, weight at full strength)].
    binds: list[tuple[int, str, float]]
    # It closes the eyes itself: blinking stops while it shows.
    blocks_blink: bool = False


@dataclass
class Look:
    """How the eyes turn: by the eye bones, or by the expressions lookLeft, lookRight, lookUp and lookDown."""
    bones: bool
    # (the angle in degrees past which they stop, degrees an eye bone turns there or the expression's weight).
    inner: tuple[float, float]
    outer: tuple[float, float]
    down: tuple[float, float]
    up: tuple[float, float]


@dataclass
class Collider:
    """A sphere or, with two ends, a capsule that hair and cloth stay out of, fixed to a bone."""
    bone: int
    # Places in the rest pose.
    start: np.ndarray
    end: np.ndarray
    radius: float


@dataclass
class Spring:
    """A chain of bones that swings, each the parent of the next; the first bone's place is held, the last is only the chain's tip."""
    name: str
    bones: list[int]
    # One a bone, in VRM's units: m/s back to its rest direction, along `gravity`, share of speed lost in 1/60 s, metres.
    stiffness: np.ndarray
    # (n, 3), the direction times the strength.
    gravity: np.ndarray
    drag: np.ndarray
    radius: np.ndarray
    # Indices into Model.colliders.
    colliders: list[int]
    # Chains with one number lie side by side around her, joined into one cloth; None hangs alone.
    ring: int | None = None
    # One a bone: how far it may turn from its rest against its parent, in degrees; None without limits.
    limit: np.ndarray | None = None
    # It hangs on the side of a bone that swings, which it does not turn.
    aside: bool = False


@dataclass
class Switch:
    """What the file lets one turn on: it shows some materials and hides others."""
    name: str
    # Indices into Model.materials; those shown are hidden while it is off.
    shows: list[int]
    hides: list[int]
    # Metres it raises her whole body, below 0 to lower it; of two that do the first that is on.
    raises: float = 0.


@dataclass
class Variant:
    """What a material turns into while some switches are on; kit.parts() draws its pieces once more for it."""
    material: int
    made: Material
    # Those of its meshes' vertices by mesh, where they are others.
    uvs: dict[int, np.ndarray]
    # Indices into Model.switches: those that are on, and those that are off.
    on: list[int]
    off: list[int]
    # How far it moves those vertices by mesh, in metres, and their normals then.
    shapes: dict[int, tuple[np.ndarray, np.ndarray]] = field(default_factory=dict)
    # It shows whether the switches that show its material are on or off.
    alone: bool = False


@dataclass
class Constraint:
    """A bone that takes a share of another's turn from its rest: twist and fold bones."""
    bone: int
    source: int
    weight: float
    # The direction, in the rest pose, of the axis it turns about; None for the whole turn.
    axis: np.ndarray | None = None
    turns: bool = True
    # It takes the same share of how the source moves; only a Rigid's bodies move one.
    moves: bool = False


@dataclass
class Rigid:
    """The rigid bodies of a file made for MikuMikuDance and the joints between them, which move her in place of the springs. A row has its
    `place` in the rest pose and its `axes`, a matrix's columns there; its other lengths are in the file's unit."""
    # Metres.
    unit: float
    # bone: index into Model.bones, -1 for none; mode: 0 follows its bone, 1 moves it, 2 only turns it; shape: 0 sphere, 1 box, 2 capsule along its Y;
    # size; mass; linearDamping and angularDamping: the share of speed lost in a second; restitution; friction; group: 0 to 15; mask: a bit a group it touches.
    bodies: list[dict]
    # a, b: indices into bodies; moveLow, moveHigh, turnLow, turnHigh (radians) about its axes, free where the low is over the high; moveSpring, turnSpring.
    joints: list[dict]


@dataclass
class Info:
    """What the file says about the model; None or empty where it says nothing."""
    name: str | None = None
    author: str | None = None
    version: str | None = None
    comment: str | None = None
    license: dict = field(default_factory=dict)
    may_change: bool | None = None
    thumbnail: bytes | None = None


@dataclass
class Model:
    info: Info
    bones: list[Bone]
    # Slot -> bone index.
    humanoid: dict[str, int]
    materials: list[Material]
    meshes: list[Mesh] = field(default_factory=list)
    # VRM 1.0's preset names, and the file's own names for the rest.
    expressions: dict[str, Expression] = field(default_factory=dict)
    look: Look | None = None
    springs: list[Spring] = field(default_factory=list)
    colliders: list[Collider] = field(default_factory=list)
    constraints: list[Constraint] = field(default_factory=list)
    switches: list[Switch] = field(default_factory=list)
    variants: list[Variant] = field(default_factory=list)
    # What the file has and the import leaves out: codes for the report.
    left_out: list[str] = field(default_factory=list)
    # A file's own name of a morph -> (its key in Mesh.morphs, the part of the face it is listed under), of a file for MMD.
    morphs: dict[str, tuple[str, str]] = field(default_factory=dict)
    # None for a file whose bodies move nothing, and where the springs are to move her.
    rigid: Rigid | None = None


def bad_model(code, detail=''):
    return ValueError('unsupported_model:'+code+(':'+str(detail) if detail != '' else ''))


GAZE = ('lookLeft', 'lookRight', 'lookUp', 'lookDown')


def below(bones, b):
    """Per bone whether it is b or hangs from it."""
    out = np.zeros(len(bones), bool)
    for i, bone in enumerate(bones):out[i] = i == b or bone.parent >= 0 and out[bone.parent]
    return out


def turning(model):
    """The bones that turn against their parents: the body's, those that swing and those that take a share of such a one's turn. No clip turns an eye."""
    out = {b for s, b in model.humanoid.items() if not s.endswith('Eye')} | {b for s in model.springs for b in s.bones}; return out | set(shares(model, out))


def shares(model, sources):
    """Bone -> its share of the turn of one of the bones `sources`, those that take one alone; none takes a share about one axis."""
    out, takes = {}, {}
    for c in model.constraints:
        if c.turns and c.axis is None:takes.setdefault(c.source, []).append(c)
    waiting = [(b, 1.) for b in sources]
    for b, share in waiting:
        for c in takes.get(b, ()):
            if c.bone not in out and c.bone not in sources:out[c.bone] = share*c.weight; waiting.append((c.bone, out[c.bone]))
    return out


def turned(model, slot):
    """Per bone whether it turns with the eye of a slot: the eye's own, those that take a share of its turn and what hangs from them, but what swings there."""
    eye = model.humanoid[slot]; loose = turning(model); given = {eye, *shares(model, {eye})}; out = np.zeros(len(model.bones), bool)
    for i, bone in enumerate(model.bones):out[i] = i in given or i not in loose and bone.parent >= 0 and out[bone.parent]
    return out


def gazes(model):
    """Per mesh how far the eye bones or the look expressions move each vertex, in metres."""
    eyes = np.any([np.zeros(len(model.bones), bool), *(turned(model, s) for s in ('leftEye', 'rightEye') if s in model.humanoid)], 0)
    by_bone = [(m.weights*eyes[m.joints]).sum(1)*.01 for m in model.meshes]; shown = [np.zeros(len(m.positions)) for m in model.meshes]
    for name in GAZE:
        moved = [np.zeros((len(m.positions), 3)) for m in model.meshes]
        for i, key, weight in model.expressions[name].binds if name in model.expressions else ():
            at, moves = model.meshes[i].morphs[key]; moved[i][at] += moves*weight
        shown = [np.maximum(a, np.linalg.norm(b, axis=1)) for a, b in zip(shown, moved)]
    ways = [(by_bone, 3e-3), (shown, 5e-4)]
    if model.look is not None and not model.look.bones:ways.reverse()
    return next((way for way, least in ways if any((g > least).any() for g in way)), [np.zeros(len(m.positions)) for m in model.meshes])


def known(values):
    """values with 0 for what is no number."""
    return np.where(np.isfinite(values), values, 0)


def normals(p, given, triangles):
    """The unit normals of the vertices p; one without a normal of its own takes its triangles'."""
    out = known(given).astype(float); lost = np.linalg.norm(out, axis=1) < 1e-6
    if lost.any():
        corner = p[triangles]; around = np.zeros_like(p)
        for k in range(3):np.add.at(around, triangles[:, k], np.cross(corner[:, 1]-corner[:, 0], corner[:, 2]-corner[:, 0]))
        around[np.linalg.norm(around, axis=1) < 1e-12] = 0, 1, 0; out[lost] = around[lost]
    return out/np.linalg.norm(out, axis=1, keepdims=True)


def finite(values, *shape):
    """Whether values are numbers of a size that a file means and single precision holds."""
    try:values = np.asarray(values)
    except ValueError:return False
    return values.shape == shape and values.dtype.kind in 'biuf' and bool((abs(values) < MOST).all())


def sound(model):
    """Take out of a model what is broken and not her body, and tell its name."""
    count = len(model.bones); lost = []
    def whole(name, *tests):
        if not all(tests):lost.append(f'damaged:{name}')
        return all(tests)
    for slot in [s for s, b in model.humanoid.items() if s not in REQUIRED and not whole(s, 0 <= b < count)]:del model.humanoid[slot]
    for m in model.materials:
        for name, shape, usual in (('factor', (4,), np.ones(4)), ('emission_factor', (3,), np.zeros(3)), ('metallic', (), 0.), ('roughness', (), 1.), ('cutoff', (), .5), ('order', (), 0)):
            if not whole(m.name, finite(getattr(m, name), *shape)):setattr(m, name, usual)
    for m in model.meshes:
        n = len(m.positions); m.uvs = np.where(abs(m.uvs) < MOST, m.uvs, 0)
        for key, (at, moves) in list(m.morphs.items()):
            if not whole(f'{m.name}/{key}', at.ndim == 1 and at.dtype.kind in 'iu', finite(moves, len(at), 3), not len(at) or 0 <= at.min() <= at.max() < n):del m.morphs[key]
    for name, e in model.expressions.items():e.binds = [b for b in e.binds if 0 <= b[0] < len(model.meshes) and b[1] in model.meshes[b[0]].morphs and whole(name, finite(b[2]))]
    if model.look is not None and not whole('gaze', *(finite(v, 2) for v in (model.look.inner, model.look.outer, model.look.down, model.look.up))):model.look = None
    kept = {i: k for k, i in enumerate(i for i, c in enumerate(model.colliders) if whole('collider', 0 <= c.bone < count, finite([*c.start, *c.end, c.radius], 7)))}; model.colliders = [model.colliders[i] for i in kept]
    springs = []
    for s in model.springs:
        rows = len(s.bones); joined = rows > 1 and all(0 <= b < count for b in s.bones) and all(model.bones[b].parent == a for a, b in zip(s.bones, s.bones[1:]))
        if whole(s.name, joined, *(finite(v, rows) for v in (s.stiffness, s.drag, s.radius)), finite(s.gravity, rows, 3)):s.colliders = [kept[c] for c in s.colliders if c in kept]; springs.append(s)
    model.springs = springs; constraints, takes = [], {}
    for c in model.constraints:
        if not whole(model.bones[c.bone].name if 0 <= c.bone < count else 'constraint', 0 <= c.bone < count, 0 <= c.source < count, finite(c.weight), c.axis is None or finite(c.axis, 3)) or not c.weight:continue
        # One that its own turn comes back to has no order to go by.
        above, seen = {c.source}, set()
        while above:seen |= above; above = {s for b in above for s in takes.get(b, ())}-seen
        if whole(model.bones[c.bone].name, c.bone not in seen):constraints.append(c); takes.setdefault(c.bone, []).append(c.source)
    model.constraints = constraints; model.left_out = list(dict.fromkeys([*model.left_out, *lost]))


def check(model):
    """model without what is broken and not her body, or ValueError with the first thing in it the rest of the import cannot rely on."""
    sound(model)
    missing = [slot for slot in REQUIRED if slot not in model.humanoid]
    if missing:raise bad_model('missing_bone', ','.join(missing))
    # Two slots on one bone would drive it twice: a required one keeps it, else the first; of both eyes neither, for it would carry both irises.
    taken = {model.humanoid[slot] for slot in REQUIRED} | {model.humanoid.get('leftEye')} & {model.humanoid.get('rightEye')}
    for slot, b in [(s, b) for s, b in model.humanoid.items() if s not in REQUIRED]:
        if b in taken:del model.humanoid[slot]; model.left_out.append('damaged:'+slot)
        taken.add(b)
    count = len(model.bones); body = [model.humanoid[slot] for slot in REQUIRED]
    if len(set(body)) < len(body) or not all(0 <= b < count for b in body):raise bad_model('skeleton', 'humanoid')
    if not model.meshes:raise bad_model('no_mesh')
    for i, bone in enumerate(model.bones):
        if not -1 <= bone.parent < i or not finite(bone.head, 3):raise bad_model('skeleton', bone.name)
    for m in model.meshes:
        n = len(m.positions); shapes = (m.positions, (n, 3)), (m.normals, (n, 3)), (m.uvs, (n, 2)), (m.triangles, (len(m.triangles), 3))
        if not n or any(a.shape != shape for a, shape in shapes) or any(a.dtype.kind not in 'iu' for a in (m.joints, m.triangles)):raise bad_model('vertex', m.name)
        if not 0 <= m.material < len(model.materials):raise bad_model('index', m.name)
        if not finite(m.positions, n, 3) or not all(np.isfinite(a).all() for a in (m.normals, m.weights)):raise bad_model('not_finite', m.name)
        if m.triangles.size and not 0 <= m.triangles.min() <= m.triangles.max() < n:raise bad_model('index', m.name)
        if m.joints.shape != (n, 4) or m.weights.shape != (n, 4) or m.weights.min() < 0 or abs(m.weights.sum(1)-1).max() > 1e-3:raise bad_model('weights', m.name)
        if not 0 <= m.joints.min() <= m.joints.max() < count:raise bad_model('joint', m.name)
    for m, gaze in zip(model.meshes, gazes(model)):m.gaze = gaze
    return model
