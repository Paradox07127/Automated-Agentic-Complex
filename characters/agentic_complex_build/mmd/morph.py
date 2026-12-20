"""VMD morph tracks baked onto a package's original face controls as an endfield-original-named-facial-animation/v1 clip."""
from importlib import resources
import json
import unicodedata
import numpy as np

from .io import FPS, name_key

TOLERANCES = (0.002, 0.005, 0.01, 0.02)


def morph_key(name):
    """The name as VMD stores it (15 bytes) with width variants folded: NFKC (ｳｨﾝｸ２ and ウィンク2 match) and wave dashes as ~."""
    return unicodedata.normalize('NFKC', name_key(name)).replace('〜', '~')


def load_slots():
    """{morph_key of an MMD morph name: slot} from morph-names.json."""
    doc = json.loads(resources.files(__package__).joinpath('morph-names.json').read_text(encoding='utf-8'))
    return {morph_key(name): slot for name, slot in doc['slots'].items()}


def load_rules():
    """{slot: rule} from face-slots.json."""
    return json.loads(resources.files(__package__).joinpath('face-slots.json').read_text(encoding='utf-8'))['slots']


def resolve(face_controls, emotion_map, override, blink):
    """{morph_key of an MMD name: [(control, weight)]}: the override's morphs first, then each slot's rule from
    face-slots.json: a vowel through the default lipsync group's pose, a blink through blink ({control: value with the eyes
    closed}, None leaves blinks unmapped) on its _L_/_R_ side, direct through its {control: weight}, any other one through
    one class of the controls of the first of its poses that drives a control of that class; only controls with bones."""
    usable = {c['name'] for c in face_controls['controls'] if c['bones']}
    poses = {p['name']: p['weights'] for p in face_controls['poses']}
    mapping = {}
    for name, rows in ((override or {}).get('morphs') or {}).items():
        pairs = []
        for row in rows:
            weight = row.get('weight', 1)
            pairs += [(w['control'], w['weight'] * weight) for w in poses[row['pose']]] if 'pose' in row else [(row['control'], weight)]
        mapping[morph_key(name)] = pairs
    vowels = {g['label']: g['vowels'] for g in face_controls['lipsync_groups']}[emotion_map['default']]
    rules = load_rules()
    sides = dict(both=('_L_', '_R_'), left=('_L_',), right=('_R_',))
    for name, slot in load_slots().items():
        rule = rules[slot]
        if name in mapping:
            continue
        if 'lipsync' in rule:
            if rule['lipsync'] in vowels:
                mapping[name] = [(w['control'], w['weight']) for w in poses[vowels[rule['lipsync']]]]
        elif 'blink' in rule:
            if blink is not None:
                mapping[name] = [(c, v) for c, v in blink.items() if any(s in c for s in sides[rule['blink']])]
        elif 'direct' in rule:
            mapping[name] = list(rule['direct'].items())
        else:
            for pose in rule['poses']:
                pairs = [(w['control'], w['weight'] * rule['weight']) for w in poses.get(pose, [])
                         if w['control'].startswith(rule['controls'] + '_') and w['control'] in usable]
                if pairs:
                    mapping[name] = pairs
                    break
    mapping = {name: [(c, w) for c, w in pairs if c in usable] for name, pairs in mapping.items()}
    return {name: pairs for name, pairs in mapping.items() if pairs}


def pchip_slopes(times, values):
    """Fritsch-Carlson monotone piecewise cubic Hermite derivatives (C1 continuous, zero overshoot)."""
    n = len(values)
    if n <= 1:
        return [0.0] * n
    h = np.diff(np.asarray(times, float))
    return fritsch_carlson(h, np.diff(np.asarray(values, float)) / h).tolist()


def fritsch_carlson(h, m):
    """pchip_slopes' derivatives at the len(m)+1 knots of segments of widths h (n-1,) and slopes m (n-1, ...), each trailing
    component apart."""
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


def bake(morph_keys, first, count, mapping, frame_times=None):
    """(dense {control: (count,) values in [0, 1]}, mapped names, unmapped names) for source frames first..first+count-1."""
    by = {}
    for key in morph_keys:
        by.setdefault(morph_key(key.name), {})[key.frame] = key.weight  # a repeated frame keeps the last key
    frames = np.arange(first, first + count, dtype=float) if frame_times is None else np.asarray(frame_times, float)
    dense = {}
    mapped = sorted(by.keys() & mapping.keys())
    for name in mapped:
        kf = sorted(by[name])
        values = np.interp(frames, kf, [by[name][f] for f in kf])
        for control, weight in mapping[name]:
            dense[control] = dense.get(control, 0) + values * weight
    return {c: np.clip(v, 0, 1) for c, v in dense.items()}, mapped, sorted(by.keys() - mapping.keys())


def simplify(values, tol):
    """[(frame, value)] of a Ramer-Douglas-Peucker polyline keeping the first and last frame.

    Deviation is measured in value units at each frame, so tol is a weight error."""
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


def clip_document(name, duration, curves, pause_auto_blink, fps=FPS, tangent_mode='pchip', time_offset=0.0):
    """The clip for {control: [(frame, value)]} using C1 PCHIP monotone cubic tangents (or secants when linear)."""
    tracks = []
    for control in sorted(curves):
        points = curves[control]
        times = [time_offset + f / fps for f, _ in points]
        vals = [v for _, v in points]
        if tangent_mode == 'pchip':
            d = pchip_slopes(times, vals)
            rows = [dict(time=t, value=v, inSlope=d[k], outSlope=d[k], weightedMode=0)
                    for k, (t, v) in enumerate(zip(times, vals))]
        else:
            slopes = [(v1 - v0) * fps / (f1 - f0) for (f0, v0), (f1, v1) in zip(points, points[1:])]
            rows = [dict(time=t, value=v, inSlope=slopes[k - 1] if k else 0.0,
                         outSlope=slopes[k] if k < len(slopes) else 0.0, weightedMode=0)
                    for k, (t, v) in enumerate(zip(times, vals))]
        tracks.append(dict(control=control, curve=dict(m_Curve=rows)))
    return dict(schema='endfield-original-named-facial-animation/v1', name=name, duration=duration, additive=False,
                override=False, pause_auto_blink=pause_auto_blink, curves=tracks)


def budgeted(dense, fps=FPS, tangent_mode='pchip', time_offset=0.0):
    """({control: [(frame, value)]}, tolerance) at the first tolerance within ActorFacialAnimation's limits, else None."""
    frames = len(next(iter(dense.values()))) if dense else 1
    for tol in TOLERANCES:
        curves = {c: simplify(v, tol) for c, v in dense.items()}
        counts = [len(x) for x in curves.values()]
        # Size of the file write_json writes (compact JSON and a newline); the title is not counted.
        size = len(json.dumps(clip_document('', time_offset + (frames - 1) / fps, curves, False, fps=fps, tangent_mode=tangent_mode, time_offset=time_offset),
                              ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()) + 1
        if len(curves) <= 256 and all(1 <= n <= 20000 for n in counts) and sum(counts) <= 100000 and size <= 4194304:
            return curves, tol
    return None
