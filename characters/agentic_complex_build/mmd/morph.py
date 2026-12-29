"""Morph and expression tracks baked onto a package's original face controls as an endfield-original-named-facial-animation/v1 clip."""
from collections.abc import Mapping
from importlib import resources
import json
import re
import unicodedata
import numpy as np

from .io import FPS, sample_vmd, wide_key
from .rotation import qmul
from .skeleton import QFLIP, qrot

TOLERANCE = 0.002
EYES = ('両目', '左目', '右目')
# The turn that is a full look: MMD's eye bones sit deep in the head, so a dance's own largest looks are about 10 degrees.
LOOK_DEGREES = 10


def morph_key(name):
    """The name as VMD stores it (15 bytes) with width variants folded: NFKC (ｳｨﾝｸ２ and ウィンク2 match) and wave dashes as ~."""
    return wide_key(name).replace('〜', '~')


def expression_key(name):
    """name without width variants, case and separators, without the mesh name VRoid's exporter may put before Fcl_, and with l and r
    for a last left and right."""
    name = re.sub(r'.*(?=fcl_)|[ _.-]', '', unicodedata.normalize('NFKC', name).lower())
    return re.sub(r'(l)eft$|(r)ight$', r'\1\2', name)


def load_slots(file='morph-names.json', key=morph_key):
    """{key of a morph name: slot}."""
    doc = json.loads(resources.files(__package__).joinpath(file).read_text(encoding='utf-8'))
    return {key(name): slot for name, slot in doc['slots'].items()}


def expression_slots():
    """{expression_key: slot} of VRM's expressions, and of the morph names of VRoid, ARKit and MMD models."""
    slots = {**load_slots(key=expression_key), **load_slots('expression-names.json', expression_key)}
    del slots['']  # MMD's －－
    return slots


def moves(control):
    """Whether a face control moves anything: an imported model has none for some of its base's."""
    return bool(control.get('blend_shapes')) or any(any(b[k].values()) for b in control['bones'] for k in ('position', 'rotation', 'scale') if k in b)


def resolve(face_controls, emotion_map, override, blink, slots):
    """{name of slots: [(control, weight)]}: the override's morphs first, then each slot's rule from face-slots.json;
    only controls that move something. blink: {control: value with the eyes closed}, None leaves blinks unmapped."""
    usable = {c['name'] for c in face_controls['controls'] if moves(c)}
    poses = {p['name']: p['weights'] for p in face_controls['poses']}
    mapping = {}
    for name, rows in ((override or {}).get('morphs') or {}).items():
        pairs = []
        for row in rows:
            weight = row.get('weight', 1)
            pairs += [(w['control'], w['weight'] * weight) for w in poses[row['pose']]] if 'pose' in row else [(row['control'], weight)]
        mapping[morph_key(name)] = pairs
    vowels = {g['label']: g['vowels'] for g in face_controls['lipsync_groups']}[emotion_map['default']]
    rules = json.loads(resources.files(__package__).joinpath('face-slots.json').read_text(encoding='utf-8'))['slots']
    sides = dict(both=('_L_', '_R_'), left=('_L_',), right=('_R_',))
    for name, slot in slots.items():
        rule = rules[slot]
        if name in mapping:
            continue
        if 'lipsync' in rule:
            if rule['lipsync'] in vowels:
                mapping[name] = [(w['control'], w['weight']) for w in poses[vowels[rule['lipsync']]]]
        elif 'blink' in rule:
            if blink is not None:
                mapping[name] = [(c, v) for c, v in blink.items() if any(s in c for s in sides[rule['blink']])]
        else:
            for pose in rule['poses']:  # each a pose's name or {control: weight}; the first her face has
                rows = pose.items() if isinstance(pose, dict) else [(w['control'], w['weight']) for w in poses.get(pose, [])]
                pairs = [(c, w * rule.get('weight', 1)) for c, w in rows if c.startswith(rule.get('controls', '')) and rule.get('side', '') in c and c in usable]
                if pairs:
                    mapping[name] = pairs
                    break
    mapping = {name: [(c, w) for c, w in pairs if c in usable] for name, pairs in mapping.items()}
    return {name: pairs for name, pairs in mapping.items() if pairs}


def pchip_slopes(times, values):
    """fritsch_carlson's slopes of one curve's knots."""
    if len(values) <= 1:
        return [0.0] * len(values)
    h = np.diff(np.asarray(times, float))
    return fritsch_carlson(h, np.diff(np.asarray(values, float)) / h).tolist()


def fritsch_carlson(h, m):
    """Monotone piecewise cubic Hermite derivatives at the len(m)+1 knots of segments of widths h (n-1,) and slopes m
    (n-1, ...)."""
    h, m = np.asarray(h, float), np.asarray(m, float)
    if len(m) == 1:
        return np.stack([m[0], m[0]])
    h = h.reshape(h.shape + (1,) * (m.ndim - 1))
    s0, s1 = m[:-1], m[1:]
    same = s0 * s1 > 0.0
    w1, w2 = 2.0 * h[1:] + h[:-1], h[1:] + 2.0 * h[:-1]
    d = np.zeros((len(m) + 1,) + m.shape[1:])
    d[1:-1] = np.where(same, (w1 + w2) / np.where(same, w1 / np.where(same, s0, 1.0) + w2 / np.where(same, s1, 1.0), 1.0), 0.0)
    for k, a, b, ha, hb in ((0, m[0], m[1], h[0], h[1]), (-1, m[-1], m[-2], h[-1], h[-2])):
        end = ((2.0 * ha + hb) * a - ha * b) / (ha + hb)
        d[k] = np.where(end * a <= 0.0, 0.0, np.where((a * b < 0.0) & (np.abs(end) > np.abs(3.0 * a)), 3.0 * a, end))
    return d


class sampled(Mapping):
    """{morph_key: its weight at each of frames} of a VMD's morph keys, each made when it is read: a model has thousands."""
    def __init__(self, morph_keys, frames):
        self.by, self.frames, folded = {}, frames, {}
        for key in morph_keys:
            name = folded.get(key.name) or folded.setdefault(key.name, morph_key(key.name))
            self.by.setdefault(name, {})[key.frame] = key.weight  # a repeated frame keeps the last key

    def __getitem__(self, name):
        keys = self.by[name]
        return np.interp(self.frames, sorted(keys), [keys[f] for f in sorted(keys)])

    def __iter__(self): return iter(self.by)

    def __len__(self): return len(self.by)


def bake(tracks, mapping):
    """{control: values in [0, 1]} of tracks, {name: values}."""
    dense = {}
    for name in sorted(tracks.keys() & mapping.keys()):
        values = tracks[name]
        for control, weight in mapping[name]:
            dense[control] = dense.get(control, 0) + values * weight
    return {c: np.clip(v, 0, 1) for c, v in dense.items()}


def look(bones, frames, face_controls):
    """{control: its values} of the eye_offset controls that turn her eyes as the eye bones of a VMD's bone keys do."""
    tracks = {name: rot * QFLIP for name, (_, rot) in sample_vmd(bones, frames, EYES).items()}
    usable = {c['name'] for c in face_controls['controls'] if c['bones']}
    still, out = np.tile([0, 0, 0, 1.0], (len(frames), 1)), {}
    for side, name in (('L', '左目'), ('R', '右目')):
        x, y, z = qrot(qmul(tracks.get(name, still), tracks.get('両目', still)), np.array([0, 0, 1.0])).T
        left, up = np.degrees(np.arctan2(x, z)) / LOOK_DEGREES, np.degrees(np.arctan2(y, np.hypot(x, z))) / LOOK_DEGREES
        # The largest weights are those of her own gaze (face_driver.cpp's rows).
        for way, turn, most in (('l', left, .65), ('r', -left, .65), ('u', up, .25), ('d', -up, .6)):
            control, weights = f'eye_offset_{way}_{side}_ctrl', np.clip(turn, 0, 1) * most
            if control in usable and weights.max() > TOLERANCE: out[control] = weights
    return out


def simplify(values, tol):
    """[(frame, value)] of a Ramer-Douglas-Peucker polyline within tol, in value units, at each frame."""
    v = np.asarray(values, float); n = len(v)
    keep = np.zeros(n, bool); keep[[0, -1]] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2: continue
        error = np.abs(v[a + 1:b] - (v[a] + (v[b] - v[a]) * np.arange(1, b - a) / (b - a)))
        k = int(np.argmax(error))
        if error[k] > tol:
            m = a + 1 + k; keep[m] = True; stack += [(a, m), (m, b)]
    return [(int(i), float(v[i])) for i in np.flatnonzero(keep)]


def clip_document(name, duration, curves, pause_auto_blink):
    """The clip for {control: [(frame, value)]}, straight between them as MMD and VRM run a morph."""
    tracks = []
    for control in sorted(curves):
        points = curves[control]
        times = [f / FPS for f, _ in points]
        vals = [v for _, v in points]
        slopes = [0.0, *(np.diff(vals) / np.diff(times)).tolist(), 0.0]
        rows = [dict(time=t, value=v, inSlope=a, outSlope=b, weightedMode=0) for t, v, a, b in zip(times, vals, slopes, slopes[1:])]
        tracks.append(dict(control=control, curve=dict(m_Curve=rows)))
    return dict(schema='endfield-original-named-facial-animation/v1', name=name, duration=duration, additive=False,
                override=False, pause_auto_blink=pause_auto_blink, curves=tracks)
