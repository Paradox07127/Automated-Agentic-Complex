"""FBX motion through fbx-tool (ufbx): per-frame world matrices, rotations and the humanoid take.

Node transforms are kept as the file has them: its units and axes; a left-handed file is refused.
"""
import json
from pathlib import Path
import subprocess
import tempfile

import numpy as np

from .. import native_library
from .gltf import rotations
from .humanoid_map import canonical_arrays, finger_arrays, map_skeleton
from .take import FPS, MotionTake, bad_source, frame_count

TIMEOUT_S = 120


def run(failed, *args):
    """Runs fbx-tool; failed(reason, detail) makes the error of a failure."""
    # The tool ends when its stdin does: with this process, however that ends.
    with subprocess.Popen([native_library.path('fbx'), *map(str, args)], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as tool:
        try: tool.wait(TIMEOUT_S)
        except subprocess.TimeoutExpired as e: raise failed('timeout', 'fbx') from e
        finally: tool.kill()
        said = tool.stderr.read().decode('utf-8', 'replace').strip()
    if tool.returncode == 2: error = json.loads(said.splitlines()[-1]); raise failed(error['error'], error['detail'])
    if tool.returncode: raise failed('fbx', f'exit {tool.returncode}')


def _failed(reason, detail):
    return ValueError(reason) if reason in ('no_animation', 'too_long') else bad_source(detail if reason == 'fbx' else reason)


def probe(path, take=0):
    with tempfile.TemporaryDirectory(prefix='fbx-takes-') as folder:
        out = Path(folder) / 'takes.json'; run(_failed, 'probe', path, out)
        takes = json.loads(out.read_bytes())
    if not 0 <= take < len(takes): raise bad_source('take')
    return {'takes': [{'index': i, 'name': t['name'], 'duration_s': t['duration'], 'frames': frame_count(t['duration']), 'frame_rate': float(FPS)}
                      for i, t in enumerate(takes)], 'has_face': False, 'has_camera': False, 'warnings': []}


def _sample(path, take):
    """(the file's takes, node names, parents, world matrices (F + 1, N, 4, 4)); matrix set 0 is the unanimated scene."""
    with tempfile.TemporaryDirectory(prefix='fbx-motion-') as folder:
        out = Path(folder) / 'sample.bin'; run(_failed, 'sample', path, out, take, FPS)
        data = out.read_bytes()
    end = data.index(b'\n'); header = json.loads(data[:end])
    N = len(header['nodes']); F = header['frames']
    M = np.frombuffer(data, '<f8', offset=end + 1)
    G = np.zeros((F + 1, N, 4, 4)); G[..., :3, :] = M.reshape(F + 1, N, 3, 4); G[..., 3, 3] = 1
    return header['takes'], [node['name'] for node in header['nodes']], [node['parent'] for node in header['nodes']], G


def load(path, take=0, options=None):
    """The take on the canonical joints, its nodes mapped by name."""
    takes, names, parents, G = _sample(path, take)
    mapping, chain, unmapped = map_skeleton(names, parents, (options or {}).get('bone_map'))
    used = sorted(set(mapping.values()) | set(chain)); column = {k: c for c, k in enumerate(used)}
    G = G[:, used]; xyz = G[..., :3, 3]; R = rotations(G) @ np.swapaxes(rotations(G[:1]), -1, -2)
    columns = {name: column[k] for name, k in mapping.items()}; fingers = finger_arrays(columns, xyz, R)
    xyz, R = canonical_arrays(columns, [column[k] for k in chain], xyz, R)
    return MotionTake(format='fbx', source_name=Path(path).name, frame_rate=float(FPS),
                      neutral=xyz[0], xyz=xyz[1:], R=R[1:], take=take, takes=takes, source_frames=len(G) - 1,
                      fingers=fingers, unmapped=unmapped)
