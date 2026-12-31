"""mocap/server.py with a made-up body in place of the models; run as a script, for agentd's tests, it takes the same options."""
import math
import os
from pathlib import Path
import sys
import threading

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from mocap import server  # noqa: E402
from mocap.sequence import pack_sequence  # noqa: E402


def _pose(phase):
    """(70, 3) MHR-70 joints of a standing body swaying and waving at phase."""
    sway, wave = 0.04 * math.sin(phase), 0.16 * math.sin(phase)
    j = np.zeros((70, 3), dtype=np.float32)
    j[0] = [sway, 1.60, 0.03]
    j[69] = [sway, 1.44, 0.0]
    j[[1, 2]], j[[3, 4]] = [[sway + s * 0.03, 1.63, 0.0] for s in (1, -1)], [[sway + s * 0.075, 1.61, -0.10] for s in (1, -1)]
    for side, shoulder, elbow, hip, knee, ankle, toe, little_toe, first, wrist, lift in (
            (1, 5, 7, 9, 11, 13, 15, 16, 42, 62, wave), (-1, 6, 8, 10, 12, 14, 18, 19, 21, 41, 0.0)):
        j[shoulder], j[elbow], j[wrist] = [side * 0.18, 1.38, 0.0], [side * 0.28, 1.12 + lift / 2, 0.06], [side * 0.32, 0.90 + lift, 0.12]
        j[hip], j[knee], j[ankle] = [side * 0.09, 0.88, 0.0], [side * 0.09, 0.48, 0.02], [side * 0.09, 0.08, 0.0]
        j[17 if side > 0 else 20] = [side * 0.09, 0.02, -0.06]
        j[toe], j[little_toe] = [side * 0.09, 0.02, 0.14], [side * 0.11, 0.02, 0.13]
        for digit in range(5):
            for k in range(4):  # from the tip in
                j[first + 4 * digit + k] = j[wrist] + [side * (digit - 2) * 0.014, -0.025 * (5 - k), 0.01 * (4 - k)]
    return j


def _face(phase):
    return {'gaze_x': 0.2 * math.sin(phase), 'gaze_y': 0.05, 'blink_l': 0.0, 'blink_r': 0.0, 'vowel_a': max(0.0, 0.5 * math.sin(phase)),
            'vowel_o': 0.0, 'vowel_u': 0.0, 'vowel_i': 0.0, 'vowel_e': 0.0, 'happy': 0.45, 'surprised': 0.0, 'angry': 0.0, 'sad': 0.0}


class MockBackend:
    """A standing body swaying and waving; it looks at no picture, and finds nobody in the video b'nobody'."""
    device = 'cpu'
    weights_ready = face_ready = True

    def analyze(self, video_path, *, max_seconds):
        if video_path.read_bytes() == b'nobody':
            raise ValueError('no_person')
        return pack_sequence([_pose(p) for p in np.linspace(0.0, 2.0 * math.pi, 30)], np.ones((30, 4), np.float32), 30)

    @staticmethod
    def new_stream():
        return {'step': -1}

    def __init__(self, **options):
        self.loaded = threading.Event()

    def load(self):
        self.loaded.set()

    def find(self, stream, picture, *, dt, region):
        stream['step'] += 1
        return {'step': stream['step'], 'dt': dt, 'region': [0.0, 0.0, 1.0, 1.0]}

    def fit(self, stream, frame, *, include_face):
        return dict(frame, face=include_face)

    def pose(self, stream, frame):
        if frame is None:
            return []
        step, include_face = frame['step'], frame['face']
        return [{'ok': True, 'joints3d': _pose(0.25 * step).tolist(), 'foot_contacts': [1.0] * 4,
                'face_semantic': _face(0.25 * step) if include_face else {}, 'detected_person': True, 'new_person': step == 0, 'dt': frame['dt'],
                'joints2d': [[0.5 + x / 4, 1 - y / 2, 1] for x, y, _ in _pose(0.25 * step).tolist()], 'legs': 1.0, 'detected_face': include_face}]


if __name__ == '__main__':
    server.InstantHmrBackend = MockBackend
    server._decode = bytes
    os._exit(server.main())
