"""The in-memory take every format loader produces, its resampling, and the import result, report and index documents."""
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
    contacts: np.ndarray = None  # (F, 2) bool: left, right
    expressions: tuple = ()
    unmapped: list = field(default_factory=list)
    warnings: list = field(default_factory=list)

    @property
    def duration_s(self):
        return (len(self.xyz) - 1) / self.frame_rate

    def validate(self):
        J = len(CANONICAL); F = len(self.xyz) if np.ndim(self.xyz) else -1
        shaped = (np.shape(self.neutral) == (J, 3) and np.shape(self.xyz) == (F, J, 3) and np.shape(self.R) == (F, J, 3, 3)
                  and (self.contacts is None or np.shape(self.contacts) == (F, 2) and np.asarray(self.contacts).dtype == bool)
                  and all(np.shape(e.weights) == (F,) for e in self.expressions))
        if not shaped or self.frame_rate <= 0: raise ValueError('invalid_take_shape')
        arrays = [self.neutral, self.xyz, self.R, self.frame_rate, *(e.weights for e in self.expressions)]
        if not all(np.isfinite(a).all() for a in arrays): raise ValueError('nonfinite_take')
        if F < 2: raise ValueError('no_animation')
        if self.duration_s > MAX_SECONDS: raise ValueError('too_long')

    def skeleton(self):
        return {'names': list(CANONICAL), 'parents': list(CANONICAL_PARENTS), 'neutral_joints': np.asarray(self.neutral, float).tolist()}


def bad_source(reason):
    return ValueError('bad_source: ' + reason)


def frame_count(duration_s, fps=FPS):
    """Output frames of a take lasting duration_s: one every 1/fps s from its start, and the last at its end."""
    return math.ceil(duration_s * fps - END_TOLERANCE) + 1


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
    contacts = None if take.contacts is None else np.asarray(take.contacts)[np.clip(np.rint(s).astype(int), 0, F - 1)]
    return replace(take, frame_rate=fps, xyz=lerp(take.xyz), R=rotation.slerp(R[i], R[i + 1], w[:, None, None]),
                   contacts=contacts, expressions=tuple(Expression(e.name, lerp(e.weights)) for e in take.expressions),
                   unmapped=list(take.unmapped), warnings=list(take.warnings))


def audio_track(music_info, identity):
    """tracks.audio from import_vmd.prepare_music's return."""
    if music_info is None: return None
    return {'file': 'animation/music/' + identity + '.wav', 'source': music_info['source'],
            'offset_s': music_info['source_start_seconds'], 'padded_frames': music_info['padded_frames'],
            'sample_rate': music_info['sample_rate'], 'channels': 2,
            'length_s': music_info['frames'] / music_info['sample_rate'], 'rate': 1.0}


def _playback(tracks):
    return {'speeds': [1], 'loop': False} if tracks['audio'] else {'speeds': [0.5, 1, 2], 'loop': False}


def report_document(*, character, format, action, source, tracks, warnings):
    """The package's provenance report: the import result without ok, version and created_at."""
    return {'schema': RESULT_SCHEMA, 'character': character, 'format': format, 'action': action, 'source': source,
            'tracks': tracks, 'playback': _playback(tracks), 'warnings': warnings}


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


def build_result(*, character, version, created_at, format, action, source, tracks, warnings):
    return {'schema': RESULT_SCHEMA, 'ok': True, 'character': character, 'version': version, 'format': format,
            'action': action, 'source': source, 'tracks': tracks, 'playback': _playback(tracks),
            'warnings': warnings, 'created_at': created_at}


def _string(x): return isinstance(x, str)
def _optional_string(x): return x is None or isinstance(x, str)
def is_int(x): return isinstance(x, int) and not isinstance(x, bool)
def _number(x): return isinstance(x, (int, float)) and not isinstance(x, bool)
def _bool(x): return isinstance(x, bool)
def _object(x): return isinstance(x, dict)
def _optional_object(x): return x is None or isinstance(x, dict)
def _strings(x): return isinstance(x, list) and all(map(_string, x))


def _check(kind, path, doc, spec):
    """doc has spec's keys, each passing its test, and any others; the error names the first key that does not."""
    if not isinstance(doc, dict): raise ValueError('invalid_%s: %s' % (kind, path or 'document'))
    for key in spec:
        if key not in doc or not spec[key](doc[key]):
            raise ValueError('invalid_%s: %s' % (kind, path + '.' + key if path else key))


# take and foot_lock with the kept files are the parameters motion_tool compares to find a re-import.
_ENTRY = dict(action=_optional_string, clip=_optional_string, format=lambda x: x in FORMATS, title=_string, source=_object,
              take=is_int, foot_lock=_bool, bgm=_optional_object, camera=_optional_object, zip=_optional_object,
              morphs_mapped=_strings, morphs_unmapped=_strings, created_at=_string, removed_at=_optional_string)
# file: the kept copy's name in the import folder; name: the user's file name.
_FILES = dict(source=dict(file=_string, name=_optional_string),
              bgm=dict(file=_string, name=_string, offset_s=lambda x: x is None or _number(x)),
              camera=dict(file=_string, name=_string),
              zip=dict(file=_string, name=_string))


def check_index(doc):
    _check('index', '', doc, dict(imports=lambda x: isinstance(x, list)))
    for n, entry in enumerate(doc['imports']):
        path = 'imports[%d]' % n
        _check('index', path, entry, _ENTRY)
        for key, spec in _FILES.items():
            if entry[key] is not None: _check('index', path + '.' + key, entry[key], spec)


MMD_SCHEMA = 'endfield-mmd-library/v2'
_MMD_FILE = dict(file=_string, name=_string)
_MMD_FILES = dict(source=_MMD_FILE, morph=_MMD_FILE, camera=_MMD_FILE,
                  bgm=dict(_MMD_FILE, offset_s=lambda x: x is None or _number(x)))
_PROJECT = dict(title=_string, role=_optional_string, place_frame=lambda x: x is None or is_int(x))


def check_mmd_index(doc):
    _check('index', '', doc, dict(entries=lambda x: isinstance(x, list)))
    spec = dict(id=_string, title=_string, duration_s=_number, created_at=_string, removed_at=_optional_string,
                source=_object, morph=_optional_object, camera=_optional_object, bgm=_optional_object, foot_lock=_bool,
                has_face=_bool, project=_optional_object, failures=_object)
    for n, entry in enumerate(doc['entries']):
        path = 'entries[%d]' % n
        _check('index', path, entry, spec)
        for key, fields in _MMD_FILES.items():
            if entry[key] is not None: _check('index', path + '.' + key, entry[key], fields)
        if entry['project'] is not None: _check('index', path + '.project', entry['project'], _PROJECT)
        for character, failure in entry['failures'].items():
            _check('index', path + '.failures.' + character, failure, dict(reason=_string, detail=_string, package_key=_string))
