"""The face of a model that borrows no character's: its own expressions as the player's controls, and its eyes on bones of their own."""
import re

import numpy as np

from . import face
from .model import GAZE
from .skeleton import SIDES

AUDIO, SPEECH = 'animation/original-audio-face-controls.json', 'interaction/speech-expressions.json'
LIPSYNC, AVAILABLE = 'animation/emotion-lipsync.json', 'animation/expression-availability.json'
VOWELS = dict(a='aa', i='ih', u='ou', e='ee', o='oh')
# What the player, dances, live capture and the list of expressions call her controls and moods; of a mood's names the list shows the first.
LOOKS = dict(lookLeft='l', lookRight='r', lookUp='u', lookDown='d')
POSES = {mood: ['data_facialmorph_emotion_'+n for n in names] for mood, names in
         dict(happy=('happym', 'happyl'), angry=('angrym',), sad=('sadm', 'sads'), surprised=('surprisedsa', 'surprisedsb'), relaxed=('relaxa',)).items()}
# How far a mouth that only opens does so for each vowel, and the names that say it opens.
OPENS = dict(a=1., i=.35, u=.35, e=.55, o=.7)
OPEN = re.compile(r'(?i)mouth_?open|open_?mouth|jaw_?open|口開|口开|張嘴|张嘴')
# A blink's keys: (seconds, how closed).
BLINK = (0, 0), (.07, 1), (.1, 1), (.2, 0)
# How strongly a mood shows, unless it closes the eyes, which must not stay half shut.
MOOD = .7
FADE = .25
HOLD_MS = 600
# What shows each: words of agentd's -> the expression, where the model has it.
FEELS = dict(lively='happy', happy='happy', delighted='happy', pleased='relaxed', lazy='relaxed', low='sad', down='sad')
INTENTS = dict(greet='happy', celebrate='happy', offer='happy', acknowledge='relaxed', reassure='relaxed', apologize='sad', uncertain='surprised')
EVENTS = dict(done='happy', error='sad')
EMOTIONS = dict(happy='happy', confident='happy', shy='relaxed', calm='relaxed', sad='sad', hurt='sad', worried='sad', afraid='sad', surprised='surprised', puzzled='surprised', angry='angry', serious='angry',
                sulky='angry', disdain='angry')


def xyz(v):return dict(zip('xyz', np.asarray(v, float).tolist()))


def carried(rig, shown):
    """Put the rig's eye nodes in the middle of the irises of `shown`, a face.Face in rig axes; returns mesh index -> (rig nodes, weights) of the meshes they carry."""
    share = np.zeros((len(shown.p), 2)); nodes = [rig.slots[s+'Eye'] for s in SIDES]
    for k, iris in enumerate(shown.irises):
        if not iris:continue
        share[:, k] = iris[1]; above = rig.bind[rig.rest[nodes[k]]['parent']]; rig.bind[nodes[k]][:3, 3] = shown.eyes[k]
        rig.rest[nodes[k]] = dict(rig.rest[nodes[k]], position=(shown.eyes[k]-above[:3, 3]).tolist())
    out = {}; left = 1-share.sum(1)/np.maximum(shown.most, 1e-9)
    for i, mesh in enumerate(rig.model.meshes):
        at = slice(*shown.first[i:i+2])
        if not share[at].any():continue
        on, weights = rig.bound(mesh); weights = np.where(shown.on_head[at], weights*left[at, None], weights)
        on = np.concatenate([on, np.tile(nodes, (len(on), 1))], 1); weights = np.concatenate([weights, share[at]], 1); most = np.argsort(-weights, 1, kind='stable')[:, :4]
        weights = np.take_along_axis(weights, most, 1).clip(0); out[i] = np.take_along_axis(on, most, 1), weights/weights.sum(1, keepdims=True)
    return out


def opening(model, shown):
    """The move that opens a mouth without vowels, None where the file has none."""
    return next((move for name in model.expressions if OPEN.search(name) and (move := shown.shown(name)) is not None), None)


def write(work, model, rig, shown):
    """Write the face documents and shapes of a package whose meshes plain_look.write has made."""
    moves, shapes, looks, ids = shown.moves, face.Shapes(work.vertices), [], [rig.rest[rig.slots[s+'Eye']]['source_id'] for s in SIDES]
    pose = lambda name, **weights: dict(name=name, weights=[dict(control=c, weight=w) for c, w in weights.items()])
    # The eyes: a control for each way they look.
    turns = [shown.looks(k) if iris else {} for k, iris in enumerate(shown.irises)]
    gaze = {way: [f'eye_offset_{LOOKS[way]}_{side}_ctrl' for side in 'LR'] for way in GAZE}
    for way, names in gaze.items():looks += [dict(name=n, bones=face.rows([(i, t[way])] if way in t else []), blend_shapes=[]) for n, i, t in zip(names, ids, turns)]
    lids = [lid for lid, name in zip(face.LIDS, face.BLINKS) if name in moves and shapes.add(lid, moves[name])]
    vowels = {v: ({f'mouth_{name}_ctrl': 1.} if shapes.add(f'mouth_{name}_ctrl', moves[name]) else {}) if name in moves else None for v, name in VOWELS.items()}
    if None in vowels.values():
        # Of a mouth with some of the vowels the widest stands for the others.
        wide = vowels['a'] or ({'mouth_open_ctrl': 1.} if (move := opening(model, shown)) is not None and shapes.add('mouth_open_ctrl', move) else {})
        vowels = {v: {c: OPENS[v] for c in wide} if w is None else w for v, w in vowels.items()}
    if not any(vowels.values()):model.left_out.append('lips')
    # Speech takes the mouth from a mood, whose lower half has a control of its own.
    speech = [np.linalg.norm(moves[n], axis=1) for n in face.VOWELS if n in moves]; lower = np.zeros((len(shown.p), 1)); eyes = [e[1] for e in shown.eyes if e is not None]
    if speech and eyes:far = np.max(speech, 0); level, high = far@shown.p[:, 1]/far.sum(), np.mean(eyes); lower = np.clip(.5+((level+high)/2-shown.p[:, 1])/max(.2*(high-level), 1e-3), 0, 1)[:, None]
    blink = sum((moves[n] for n in face.BLINKS if n in moves), np.zeros_like(shown.p)); moods, have, shut = [], [], []
    for name in face.MOODS:
        if name not in moves:continue
        controls = [c for c, share in ((f'face_{name}_ctrl', 1-lower), (f'mouth_{name}_ctrl', lower)) if shapes.add(c, moves[name]*share)]
        if (moves[name]*blink).sum() >= face.CLOSED*max((blink*blink).sum(), 1e-12) or model.expressions[name].blocks_blink:shut.append(name)
        if controls:have.append(name); moods += [pose(n, **dict.fromkeys(controls, 1. if name in shut else MOOD)) for n in POSES[name]]
    if not lids and not moods and not any(vowels.values()):model.left_out.append('expressions')
    if not any(shown.irises):model.left_out.append('gaze')
    dances = face.morphs(model, rig, np.eye(3), shapes); known = lambda table: {k: POSES[v][0] for k, v in table.items() if v in have}
    line = lambda control: dict(control=control, curve=dict(m_Curve=[dict(time=t, value=v, inSlope=0, outSlope=0, weightedMode=0) for t, v in BLINK]))
    work.palette.update(blink=dict(duration=BLINK[-1][0], curves=[line(c) for c in lids]), face_blink_controls=[c for c in shapes.controls if c['name'] in lids],
                        face_base=[dict(source_transform_id=i, position=xyz(rig.rest[rig.slots[s+'Eye']]['position']), rotation=xyz([0]*3), scale=xyz([1]*3)) for i, s in zip(ids, SIDES)])
    documents = {face.CONTROLS: dict(controls=looks+shapes.controls, poses=[*moods, *(pose('vowel_'+v, **w) for v, w in vowels.items())],
                                     lipsync_groups=[dict(label='normal', phoneme_lips_type=1, vowels={v: 'vowel_'+v for v in vowels})]),
                 AUDIO: dict(gaze=[pose(name, **dict.fromkeys(gaze[way], 1.)) for name, way in dict(eyeyawmin='lookLeft', eyeyawmax='lookRight', eyepitchmin='lookDown', eyepitchmax='lookUp').items()]),
                 LIPSYNC: dict(default='normal', crossfade_seconds=FADE, mood_expressions=known(FEELS), intent_expressions=known(INTENTS), event_expressions=known(EVENTS), activity_expressions={}),
                 face.PROFILES: dict(emotions=[dict(name=n) for mood in shut if mood in have for n in POSES[mood]], animations=[]),
                 AVAILABLE: dict(poses=[dict(name=POSES[mood][0], adaptable=True) for mood in have])}
    if dances:documents[face.DANCES] = dict(morphs=dances)
    if have:
        entry = lambda table: {k: dict(expression=dict(poses=[v], weight=1)) for k, v in known(table).items()}
        work.add(SPEECH, dict(schema='endfield-speech-expressions/v1', character=work.pack['id'], hold_ms=HOLD_MS, intents=entry(INTENTS), emotions=entry(EMOTIONS)))
    for name, doc in documents.items():work.add(name, doc)
    if shapes.rows:shapes.write(work)
