"""The model every reader fills and the rest of the import works on.

Axes: metres, Y up, she faces +Z and her left is +X (glTF and VRM 1.0). Texture coordinates are glTF's, v down from the top."""
from dataclasses import dataclass, field

import numpy as np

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
class Material:
    name: str
    # Pixels (height, width, 4) uint8 sRGB, None for a plain colour.
    color: np.ndarray | None
    # Linear RGBA that multiplies the colour.
    factor: np.ndarray
    # A toon material carries no metal or roughness of its own.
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
    # (n, 3), counter-clockwise from outside; they use every vertex.
    triangles: np.ndarray
    # Shape key name -> (the vertices it moves, their (n, 3) moves in metres).
    morphs: dict[str, tuple[np.ndarray, np.ndarray]] = field(default_factory=dict)
    # How far the gaze moves each vertex, in metres; only irises move. check() fills it.
    gaze: np.ndarray | None = None


@dataclass
class Expression:
    # [(mesh index, shape key name, weight at full strength)].
    binds: list[tuple[int, str, float]]
    # It closes the eyes or shapes the mouth itself: blinking or speech stops while it shows.
    blocks_blink: bool = False
    blocks_mouth: bool = False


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
    """A chain of bones that swings (VRM spring bones), each the parent of the next. The first bone's place is held and the last is only the
    chain's tip. Chains that part share the bones above the fork: each bone they share has one motion."""
    name: str
    bones: list[int]
    # One a bone, in VRM's units: metres a second that pull it back to its rest direction, that pull it along `gravity`, the share of its
    # speed it loses in a frame of 1/60 s, and metres.
    stiffness: np.ndarray
    # (n, 3), the direction times the strength.
    gravity: np.ndarray
    drag: np.ndarray
    radius: np.ndarray
    # Indices into Model.colliders.
    colliders: list[int]
    # Chains with one number lie side by side around her, joined into one cloth; None hangs alone.
    ring: int | None = None


@dataclass
class Constraint:
    """A bone that takes a share of another's turn from its rest: twist and fold bones."""
    bone: int
    source: int
    weight: float
    # The direction, in the rest pose, of the axis it turns about; None for the whole turn.
    axis: np.ndarray | None = None


@dataclass
class Info:
    """What the file says about the model; None or empty where it says nothing."""
    name: str | None = None
    author: str | None = None
    version: str | None = None
    comment: str | None = None
    # The licence fields as the file names them.
    license: dict = field(default_factory=dict)
    # Whether its author lets others change it.
    may_change: bool | None = None
    # The bytes of a PNG or JPEG.
    thumbnail: bytes | None = None


@dataclass
class Model:
    info: Info
    bones: list[Bone]
    # Slot -> bone index.
    humanoid: dict[str, int]
    materials: list[Material]
    meshes: list[Mesh] = field(default_factory=list)
    # VRM 1.0's preset names (aa ih ou ee oh, blink blinkLeft blinkRight, happy angry sad relaxed surprised, lookLeft ...), and the
    # file's own names for the rest.
    expressions: dict[str, Expression] = field(default_factory=dict)
    look: Look | None = None
    springs: list[Spring] = field(default_factory=list)
    colliders: list[Collider] = field(default_factory=list)
    constraints: list[Constraint] = field(default_factory=list)
    # What the file has and the import leaves out: codes for the report.
    left_out: list[str] = field(default_factory=list)


def bad_model(code, detail=''):
    return ValueError('unsupported_model:'+code+(':'+str(detail) if detail != '' else ''))


GAZE = ('lookLeft', 'lookRight', 'lookUp', 'lookDown')


def gazes(model):
    """Per mesh how far the eye bones or the look expressions move each vertex, in metres: whichever Look names, the other when that moves
    nothing (face.Face chooses alike)."""
    eyes = [model.humanoid[s] for s in ('leftEye', 'rightEye') if s in model.humanoid]
    turned = [(m.weights*np.isin(m.joints, eyes)).sum(1)*.01 for m in model.meshes]; shown = [np.zeros(len(m.positions)) for m in model.meshes]
    for name in GAZE:
        moved = [np.zeros((len(m.positions), 3)) for m in model.meshes]
        for i, key, weight in model.expressions[name].binds if name in model.expressions else ():
            at, moves = model.meshes[i].morphs[key]; moved[i][at] += moves*weight
        shown = [np.maximum(a, np.linalg.norm(b, axis=1)) for a, b in zip(shown, moved)]
    ways = [(turned, 3e-3), (shown, 5e-4)]
    if model.look is not None and not model.look.bones:ways.reverse()
    return next((way for way, least in ways if any((g > least).any() for g in way)), [np.zeros(len(m.positions)) for m in model.meshes])


def finite(values, *shape):
    """Whether values has this shape and no infinity or NaN."""
    return np.shape(values) == shape and bool(np.isfinite(values).all())


def check(model):
    """model, whose numbers the rest of the import relies on: ValueError names the first that breaks it."""
    missing = [slot for slot in REQUIRED if slot not in model.humanoid]
    if missing:raise bad_model('missing_bone', ','.join(missing))
    # An optional slot on a bone another slot names would drive that bone twice: the model goes without it.
    taken = list(model.humanoid.values())
    for slot in [s for s, b in model.humanoid.items() if s not in REQUIRED and taken.count(b) > 1]:del model.humanoid[slot]
    count = len(model.bones); body = [model.humanoid[slot] for slot in REQUIRED]
    if len(set(body)) < len(body) or not all(0 <= b < count for b in model.humanoid.values()):raise bad_model('skeleton', 'humanoid')
    if not model.meshes:raise bad_model('no_mesh')
    for i, bone in enumerate(model.bones):
        if not -1 <= bone.parent < i or not finite(bone.head, 3):raise bad_model('skeleton', bone.name)
    for m in model.materials:
        pictures = [a for a in (m.color, m.metal_map, m.normal, m.emission) if a is not None]
        if any(a.dtype != np.uint8 or a.ndim != 3 or a.shape[2] != 4 or not a.size for a in pictures) or not finite(m.factor, 4) or not finite(m.emission_factor, 3) or \
                not finite([m.metallic, m.roughness, m.cutoff, m.order], 4) or m.alpha not in ('opaque', 'mask', 'blend'):
            raise bad_model('material', m.name)
    for m in model.meshes:
        n = len(m.positions); shapes = (m.positions, (n, 3)), (m.normals, (n, 3)), (m.uvs, (n, 2)), (m.triangles, (len(m.triangles), 3))
        if not n or any(a.shape != shape for a, shape in shapes) or any(a.dtype.kind not in 'iu' for a in (m.joints, m.triangles)):raise bad_model('vertex', m.name)
        if not 0 <= m.material < len(model.materials):raise bad_model('index', m.name)
        if not all(np.isfinite(a).all() for a in (m.positions, m.normals, m.uvs, m.weights)):raise bad_model('not_finite', m.name)
        if m.triangles.size and not 0 <= m.triangles.min() <= m.triangles.max() < n:raise bad_model('index', m.name)
        if m.joints.shape != (n, 4) or m.weights.shape != (n, 4) or m.weights.min() < 0 or abs(m.weights.sum(1)-1).max() > 1e-3:raise bad_model('weights', m.name)
        if not 0 <= m.joints.min() <= m.joints.max() < count:raise bad_model('joint', m.name)
        for key, (at, moves) in m.morphs.items():
            if at.ndim != 1 or at.dtype.kind not in 'iu' or moves.shape != (len(at), 3) or not np.isfinite(moves).all() or len(at) and not 0 <= at.min() <= at.max() < n:raise bad_model('morph', m.name+'/'+key)
    if any(not 0 <= i < len(model.meshes) or key not in model.meshes[i].morphs or not np.isfinite(weight) for e in model.expressions.values() for i, key, weight in e.binds):raise bad_model('expression')
    if model.look is not None and not all(finite(v, 2) for v in (model.look.inner, model.look.outer, model.look.down, model.look.up)):raise bad_model('expression', 'look')
    if any(not 0 <= c.bone < count or not np.isfinite([*c.start, *c.end, c.radius]).all() for c in model.colliders):raise bad_model('collider')
    if any(not (0 <= c.bone < count and 0 <= c.source < count and np.isfinite(c.weight) and (c.axis is None or finite(c.axis, 3))) for c in model.constraints):raise bad_model('constraint')
    for s in model.springs:
        numbers = s.stiffness, s.drag, s.radius
        if len(s.bones) < 2 or not all(0 <= b < count for b in s.bones) or any(model.bones[b].parent != a for a, b in zip(s.bones, s.bones[1:])) or \
                not all(finite(v, len(s.bones)) for v in numbers) or not finite(s.gravity, len(s.bones), 3) or \
                not all(0 <= c < len(model.colliders) for c in s.colliders):
            raise bad_model('spring', s.name)
    for m, gaze in zip(model.meshes, gazes(model)):m.gaze = gaze
    return model
