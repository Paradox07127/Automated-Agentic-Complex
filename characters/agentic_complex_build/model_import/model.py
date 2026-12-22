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
    blend: bool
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
    # It has shape keys: a face, or something that follows it.
    morphs: bool = False
    # How far the gaze moves each vertex, in metres; only irises move.
    gaze: np.ndarray | None = None


@dataclass
class Model:
    # The file's own licence fields, as it names them.
    license: dict
    bones: list[Bone]
    # Slot -> bone index.
    humanoid: dict[str, int]
    materials: list[Material]
    meshes: list[Mesh] = field(default_factory=list)


def bad_model(code, detail=''):
    return ValueError('unsupported_model:'+code+(':'+str(detail) if detail != '' else ''))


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
        if abs(m.weights.sum(1)-1).max() > 1e-3:raise bad_model('weights', m.name)
    return model
