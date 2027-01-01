"""The in-memory take every format loader produces, its resampling, and the import result and report documents."""
from dataclasses import dataclass, field, replace
import math
from pathlib import Path

import numpy as np

from character_library import read_json
from ..mmd import rotation

RESULT_SCHEMA = 'endfield-motion-import/v1'
INDEX_SCHEMA = 'endfield-motion-imports/v2'
FORMATS = ('vmd', 'bvh', 'gltf', 'vrma', 'fbx', 'zip', 'generated')
FPS = 30
MAX_SECONDS = 360
# A last sample closer than this many frames to the one before is dropped: float32 glTF key times are not exact.
END_TOLERANCE = 1e-3

# The SOMA-style joints mmd.rig_math.Retarget reads, in MmdSource's order.
CANONICAL = ('Hips', 'Spine1', 'Spine2', 'Chest', 'Neck1', 'Head',
             'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand', 'LeftHandTip',
             'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand', 'RightHandTip',
             'LeftLeg', 'LeftShin', 'LeftFoot', 'LeftToeBase',
             'RightLeg', 'RightShin', 'RightFoot', 'RightToeBase')
CANONICAL_PARENTS = (-1, 0, 1, 2, 3, 4,
                     3, 6, 7, 8, 9,
                     3, 11, 12, 13, 14,
                     0, 16, 17, 18,
                     0, 20, 21, 22)


@dataclass(frozen=True)
class Expression:
    name: str
    weights: np.ndarray  # (F,), 0-1


@dataclass
class MotionTake:
    """One source take on the canonical joints: positions and global rotations relative to the neutral pose."""
    format: str
    source_name: str
    frame_rate: float
    neutral: np.ndarray  # (J, 3)
    xyz: np.ndarray  # (F, J, 3)
    R: np.ndarray  # (F, J, 3, 3)
    take: int = 0
    takes: int = 1
    source_frames: int = 0
    fingers: object = None
    expressions: tuple = ()
    unmapped: list = field(default_factory=list)
    warnings: list = field(default_factory=list)

    @property
    def duration_s(self):
        return (len(self.xyz) - 1) / self.frame_rate

    def validate(self):
        J = len(CANONICAL); F = len(self.xyz) if np.ndim(self.xyz) else -1
        shaped = (np.shape(self.neutral) == (J, 3) and np.shape(self.xyz) == (F, J, 3) and np.shape(self.R) == (F, J, 3, 3)
                  and all(np.shape(e.weights) == (F,) for e in self.expressions))
        if not shaped or self.frame_rate <= 0: raise ValueError('invalid_take_shape')
        arrays = [self.neutral, self.xyz, self.R, self.frame_rate, *(e.weights for e in self.expressions)]
        if not all(np.isfinite(a).all() for a in arrays): raise ValueError('nonfinite_take')
        if F < 2: raise ValueError('no_animation')
        if too_long(self.duration_s): raise ValueError('too_long')

    def skeleton(self):
        return {'names': list(CANONICAL), 'parents': list(CANONICAL_PARENTS), 'neutral_joints': np.asarray(self.neutral, float).tolist()}


def bad_source(reason):
    return ValueError('bad_source: ' + reason)


def frame_count(duration_s, fps=FPS):
    """Output frames of a take lasting duration_s: one every 1/fps s from its start, and the last at its end."""
    return math.ceil(duration_s * fps - END_TOLERANCE) + 1


def too_long(duration_s):
    """Whether a take has more output frames than MAX_SECONDS."""
    return duration_s * FPS > MAX_SECONDS * FPS + END_TOLERANCE


def importable(takes):
    """A probe's takes that an import accepts: of two frames and more, and within the limit."""
    takes = [take for take in takes if take['frames'] > 1]
    if not takes: raise ValueError('no_animation')
    takes = [take for take in takes if not too_long(take['duration_s'])]
    if not takes: raise ValueError('too_long')
    return takes


def resample(take, fps=FPS):
    count = frame_count(take.duration_s, fps)
    F = len(take.xyz)
    s = np.arange(count) * (take.frame_rate / fps)  # source frame of each output frame
    s[-1] = F - 1
    i = np.clip(np.floor(s).astype(int), 0, F - 2); w = np.clip(s - i, 0, 1)

    def lerp(values):
        values = np.asarray(values, float); weight = w.reshape((-1,) + (1,) * (values.ndim - 1))
        return values[i] * (1 - weight) + values[i + 1] * weight
    R = np.asarray(take.R, float)
    return replace(take, frame_rate=fps, xyz=lerp(take.xyz), R=rotation.slerp(R[i], R[i + 1], w[:, None, None]),
                   fingers={name: (neutral, rotation.slerp(r[i], r[i + 1], w[:, None])) for name, (neutral, r) in (take.fingers or {}).items()},
                   expressions=tuple(Expression(e.name, lerp(e.weights)) for e in take.expressions),
                   unmapped=list(take.unmapped), warnings=list(take.warnings))


def audio_track(music_info, identity):
    """tracks.audio from import_vmd.prepare_music's return."""
    if music_info is None: return None
    return {'file': 'animation/music/' + identity + '.wav', 'source': music_info['source'],
            'offset_s': music_info['source_start_seconds'], 'padded_frames': music_info['padded_frames'],
            'sample_rate': music_info['sample_rate'], 'channels': 2,
            'length_s': music_info['frames'] / music_info['sample_rate'], 'rate': 1.0}


def report_document(*, character, format, action, source, tracks, warnings):
    """The package's provenance report: the import result without ok, version and created_at."""
    return {'schema': RESULT_SCHEMA, 'character': character, 'format': format, 'action': action, 'source': source,
            'tracks': tracks, 'warnings': warnings}


def read_report(path):
    """The provenance document at path; a dance's of an older version comes as report_document writes it."""
    doc = read_json(path)
    if doc.get('schema') != 'endfield-vmd-import/v1': return doc
    made = doc['provenance']
    return report_document(character=doc['character'], format='vmd',
        action={'id': doc['action'], 'clip': doc['clip'], 'title': Path(made['vmd']).stem, 'duration_s': doc['duration'],
                'frames': doc['frames'], 'has_bgm': doc['bgm'] is not None},
        source={'name': made['vmd'], 'take': 0, 'takes': 1, 'frame_rate': made.get('source_fps', 30.0), 'frames': doc['frames'],
                'zip': None, 'expressions': []},
        tracks={'body': {'retarget': 'mmd-vmd', 'unmapped': [], 'fingers': 'retargeted', 'foot_lock': made['foot_ik']},
                'face': doc.get('face'), 'camera': doc.get('camera'), 'audio': audio_track(doc['bgm'], doc['action'][len('mmd_'):])},
        warnings=doc.get('warnings', []))


def build_result(*, version, created_at, **report):
    return {**report_document(**report), 'ok': True, 'version': version, 'created_at': created_at}


def is_int(x): return isinstance(x, int) and not isinstance(x, bool)
