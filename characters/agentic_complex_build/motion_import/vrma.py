"""VRMA motion (VRMC_vrm_animation 1.0): the humanoid bones the extension names, on the canonical joints, and its expressions.

The neutral pose is every node at its default TRS, which the extension requires to be the VRM T-pose.
"""
from pathlib import Path

import numpy as np

from . import gltf
from .humanoid_map import VRM_FINGERS, finger_arrays, vrm_arrays
from .take import FPS, Expression, MotionTake, bad_source

EXTENSION = 'VRMC_vrm_animation'


def _open(path, take):
    """(the source without the channels the extension forbids, number of takes, humanoid bones, expressions, warnings of the take)."""
    source, takes = gltf.open_take(path, take); doc = source['json']; nodes = doc.get('nodes', [])
    extension = doc.get('extensions', {}).get(EXTENSION)
    if extension is None: raise bad_source('vrm_animation')
    bones = {name: entry['node'] for name, entry in extension['humanoid']['humanBones'].items()}
    shown = [(name, entry['node']) for kind in ('preset', 'custom') for name, entry in extension.get('expressions', {}).get(kind, {}).items()]
    for node in (*bones.values(), *(node for _, node in shown)): gltf._row(nodes, node)

    def ignored(target):
        """The extension forbids scale, and translation on any humanoid bone but the hips."""
        node, path = target.get('node'), target.get('path')
        return 'scale_ignored' if path == 'scale' else 'translation_ignored' if path == 'translation' and node in bones.values() and node != bones.get('hips') else None
    warnings = sorted({ignored(c['target']) for c in doc['animations'][take]['channels']} - {None})
    doc['animations'] = [dict(a, channels=[c for c in a['channels'] if not ignored(c['target'])]) for a in doc['animations']]
    return source, takes, bones, shown, warnings


def probe(path, take=0):
    return {'takes': gltf.animations(_open(path, take)[0])}


def load(path, take=0):
    source, takes, bones, shown, warnings = _open(path, take); doc = source['json']
    s = gltf.sample(source, take); trs = s['trs']; F = len(s['times'])
    used = sorted(set(bones.values())); column = {k: c for c, k in enumerate(used)}
    xyz, R = gltf.neutral_first(doc, trs, F, used)
    columns = {name: column[k] for name, k in bones.items()}
    fingers = finger_arrays({VRM_FINGERS[name]: c for name, c in columns.items() if name in VRM_FINGERS}, xyz, R)
    xyz, R = vrm_arrays(columns, xyz, R)
    expressions = tuple(Expression(name, np.clip(trs[node]['translation'][:, 0], 0, 1)) for name, node in shown)
    return MotionTake(format='vrma', source_name=Path(path).name, frame_rate=float(FPS),
                      neutral=xyz[0], xyz=xyz[1:], R=R[1:], take=take, takes=takes, source_frames=F, fingers=fingers,
                      expressions=expressions, warnings=warnings)
