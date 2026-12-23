"""mocap/server.py with a made-up body in place of the models; run as a script, for agentd's tests, it takes the same options."""
import math
import os
from pathlib import Path
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from mocap import server  # noqa: E402
from mocap.sequence import pack_sequence  # noqa: E402


def _pose(phase):
    """(77, 3) SOMA-77 joints of a standing body swaying and waving at phase."""
    sway = 0.04 * math.sin(phase)
    wave = 0.16 * math.sin(phase)
    j = np.zeros((77, 3), dtype=np.float32)
    j[0] = [sway, 0.95, 0.0]
    j[1] = [sway * 0.9, 1.08, 0.0]
    j[2] = [sway * 0.8, 1.22, 0.0]
    j[3] = [sway * 0.7, 1.34, 0.0]
    j[4] = [sway * 0.6, 1.44, 0.0]
    j[6] = [sway * 0.6, 1.62, 0.03]
    j[11] = [0.08 + sway, 1.38, 0.0]
    j[12] = [0.18 + sway, 1.36, 0.0]
    j[13] = [0.28 + sway, 1.15 + wave * 0.5, 0.08]
    j[14] = [0.32 + sway, 0.96 + wave, 0.16]
    j[20] = [0.33 + sway, 0.90 + wave, 0.18]
    j[35] = [0.30 + sway, 0.90 + wave, 0.14]
    j[39] = [-0.08 + sway, 1.38, 0.0]
    j[40] = [-0.18 + sway, 1.36, 0.0]
    j[41] = [-0.28 + sway, 1.12, 0.08]
    j[42] = [-0.32 + sway, 0.90, 0.16]
    j[48] = [-0.33 + sway, 0.84, 0.18]
    j[63] = [-0.30 + sway, 0.84, 0.14]
    j[67], j[68], j[69], j[70], j[71] = [0.09, 0.88, 0.0], [0.09, 0.48, 0.02], [0.09, 0.08, 0.0], [0.09, 0.02, 0.10], [0.09, 0.02, 0.15]
    j[72], j[73], j[74], j[75], j[76] = [-0.09, 0.88, 0.0], [-0.09, 0.48, 0.02], [-0.09, 0.08, 0.0], [-0.09, 0.02, 0.10], [-0.09, 0.02, 0.15]
    return j


def _hands():
    """(left, right) (21, 3) wrist-local hands with the fingers curled forward."""
    hl = np.zeros((21, 3), dtype=np.float32)
    hr = np.zeros((21, 3), dtype=np.float32)
    for fi in range(5):
        off = 1 + fi * 4
        x_lat = (fi - 2) * 0.014
        for k in range(4):
            hl[off + k] = [x_lat, -0.04 * (k + 1), 0.03 * (k + 1)]
            hr[off + k] = [-x_lat, -0.04 * (k + 1), 0.03 * (k + 1)]
    return hl, hr


def _face(phase):
    return {'gaze_x': 0.2 * math.sin(phase), 'gaze_y': 0.05, 'blink_l': 0.0, 'blink_r': 0.0, 'vowel_a': max(0.0, 0.5 * math.sin(phase)),
            'vowel_o': 0.0, 'vowel_u': 0.0, 'vowel_i': 0.0, 'vowel_e': 0.0, 'happy': 0.45, 'surprised': 0.0, 'angry': 0.0, 'sad': 0.0, 'relax': 0.0}


class MockBackend:
    """A standing body swaying and waving; it looks at no picture."""
    name = 'mock'
    device = 'cpu'
    weights_ready = face_ready = hands_ready = True

    def __init__(self):
        self.steps = {}

    def analyze(self, video_path, *, include_hands, include_face, max_seconds):
        phases = np.linspace(0.0, 2.0 * math.pi, 30)
        hands = [np.repeat(hand[None], len(phases), axis=0) for hand in _hands()]
        return pack_sequence('soma77', [_pose(p) for p in phases], np.ones((len(phases), 4), np.float32), 30,
                             hands=(*hands, np.ones((len(phases), 2), dtype=bool)) if include_hands else None,
                             face_frames=[{'t': i / 30, 'detected': True, 'semantic': _face(p)} for i, p in enumerate(phases)]
                             if include_face else None)

    def step_frame(self, picture, *, stream_id, include_face, dt, region):
        step = self.steps[stream_id] = self.steps.get(stream_id, -1) + 1
        return {'ok': True, 'engine': 'mock', 'format': 'soma77', 'joints3d': _pose(0.25 * step).tolist(), 'foot_contacts': [1.0] * 4,
                'face_semantic': _face(0.25 * step) if include_face else {}, 'detected_person': True, 'new_person': step == 0,
                'region': [0.0, 0.0, 1.0, 1.0], 'detected_face': include_face, 'analyze_ms': 0.0}

    def reset_stream(self, stream_id):
        self.steps.pop(stream_id, None)


if __name__ == '__main__':
    server.load_backends = lambda *args: {'mock': MockBackend()}
    server._decode = bytes
    os._exit(server.main())
