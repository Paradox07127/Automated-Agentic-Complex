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
    """Per mesh how far the look expressions or the eye bones move each vertex, in metres."""
    eyes = [model.humanoid[s] for s in ('leftEye', 'rightEye') if s in model.humanoid]
    out = [(m.weights*np.isin(m.joints, eyes)).sum(1)*.01 for m in model.meshes]
    for name in GAZE:
        for i, key, weight in model.expressions[name].binds if name in model.expressions else ():
            at, moves = model.meshes[i].morphs[key]; out[i][at] = np.maximum(out[i][at], np.linalg.norm(moves, axis=1)*abs(weight))
    return out


def check(model):
    """model, whose numbers the rest of the import relies on: ValueError names the first that breaks it."""
    missing = [slot for slot in REQUIRED if slot not in model.humanoid]
    if missing:raise bad_model('missing_bone', ','.join(missing))
    if not model.meshes:raise bad_model('no_mesh')
    for i, bone in enumerate(model.bones):
        if not -1 <= bone.parent < i or not np.isfinite(bone.head).all():raise bad_model('skeleton', bone.name)
    for m in model.meshes:
        n = len(m.positions)
        if not all(np.isfinite(a).all() for a in (m.positions, m.normals, m.uvs, m.weights)):raise bad_model('not_finite', m.name)
        if m.triangles.size and not 0 <= m.triangles.min() <= m.triangles.max() < n:raise bad_model('index', m.name)
        if not 0 <= m.joints.min() <= m.joints.max() < len(model.bones):raise bad_model('joint', m.name)
        if m.joints.shape != (n, 4) or m.weights.shape != (n, 4) or m.weights.min() < 0 or abs(m.weights.sum(1)-1).max() > 1e-3:raise bad_model('weights', m.name)
        for key, (at, moves) in m.morphs.items():
            if len(at) != len(moves) or not np.isfinite(moves).all() or len(at) and not 0 <= at.min() <= at.max() < n:raise bad_model('morph', m.name+'/'+key)
    count = len(model.bones)
    if any(not 0 <= i < len(model.meshes) or key not in model.meshes[i].morphs for e in model.expressions.values() for i, key, _ in e.binds):raise bad_model('expression')
    if any(not 0 <= c.bone < count or not np.isfinite([*c.start, *c.end, c.radius]).all() for c in model.colliders):raise bad_model('collider')
    if any(not (0 <= c.bone < count and 0 <= c.source < count) for c in model.constraints):raise bad_model('constraint')
    for s in model.springs:
        numbers = s.stiffness, s.drag, s.radius
        if len(s.bones) < 2 or not all(0 <= b < count for b in s.bones) or any(model.bones[b].parent != a for a, b in zip(s.bones, s.bones[1:])) or \
                any(len(v) != len(s.bones) or not np.isfinite(v).all() for v in numbers) or np.shape(s.gravity) != (len(s.bones), 3) or not np.isfinite(s.gravity).all() or \
                not all(0 <= c < len(model.colliders) for c in s.colliders):
            raise bad_model('spring', s.name)
    for m, gaze in zip(model.meshes, gazes(model)):m.gaze = gaze
    return model
