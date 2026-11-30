"""Deterministic NumPy-only mocap backend for hermetic tests and offline E2E verification."""
import io
import json
import math
import time

import numpy as np

SCHEMA = 'endfield-mocap-sequence/v1'
FPS = 30


class MockMocapBackend:
    """Emits valid SOMA-77 + 21-joint FAH wrist-local hands + facial semantic tracks with zero ML dependencies."""

    name = 'mock'
    device = 'cpu'
    weights_ready = True
    face_ready = True

    def analyze(self, video_path, *, include_hands=True, include_face=True, max_seconds=15.0, fps=FPS):
        t0 = time.perf_counter()
        raw = video_path.read_bytes()
        if not raw:
            raise ValueError('empty_video')
        frames = max(12, min(int(round(max_seconds * fps)), 45))
        joints = np.zeros((frames, 77, 3), dtype=np.float32)
        hands_l = np.zeros((frames, 21, 3), dtype=np.float32)
        hands_r = np.zeros((frames, 21, 3), dtype=np.float32)
        contacts = np.zeros((frames, 4), dtype=np.float32)
        face_frames = []

        for f in range(frames):
            phase = 2.0 * math.pi * f / max(1, frames - 1)
            sway = 0.04 * math.sin(phase)
            wave = 0.16 * math.sin(phase)
            joints[f, 0] = [sway, 0.95, 0.0]
            joints[f, 1] = [sway * 0.9, 1.08, 0.0]
            joints[f, 2] = [sway * 0.8, 1.22, 0.0]
            joints[f, 3] = [sway * 0.7, 1.34, 0.0]
            joints[f, 4] = [sway * 0.6, 1.44, 0.0]
            joints[f, 6] = [sway * 0.6, 1.62, 0.03]
            joints[f, 11] = [0.08 + sway, 1.38, 0.0]
            joints[f, 12] = [0.18 + sway, 1.36, 0.0]
            joints[f, 13] = [0.28 + sway, 1.15 + wave * 0.5, 0.08]
            joints[f, 14] = [0.32 + sway, 0.96 + wave, 0.16]
            joints[f, 20] = [0.33 + sway, 0.90 + wave, 0.18]
            joints[f, 35] = [0.30 + sway, 0.90 + wave, 0.14]
            joints[f, 39] = [-0.08 + sway, 1.38, 0.0]
            joints[f, 40] = [-0.18 + sway, 1.36, 0.0]
            joints[f, 41] = [-0.28 + sway, 1.12, 0.08]
            joints[f, 42] = [-0.32 + sway, 0.90, 0.16]
            joints[f, 48] = [-0.33 + sway, 0.84, 0.18]
            joints[f, 63] = [-0.30 + sway, 0.84, 0.14]
            joints[f, 67] = [0.09, 0.88, 0.0]
            joints[f, 68] = [0.09, 0.48, 0.02]
            joints[f, 69] = [0.09, 0.08, 0.0]
            joints[f, 70] = [0.09, 0.02, 0.10]
            joints[f, 71] = [0.09, 0.02, 0.15]
            joints[f, 72] = [-0.09, 0.88, 0.0]
            joints[f, 73] = [-0.09, 0.48, 0.02]
            joints[f, 74] = [-0.09, 0.08, 0.0]
            joints[f, 75] = [-0.09, 0.02, 0.10]
            joints[f, 76] = [-0.09, 0.02, 0.15]
            contacts[f] = [1.0, 1.0, 1.0, 1.0]

            if include_hands:
                for fi in range(5):
                    off = 1 + fi * 4
                    x_lat = (fi - 2) * 0.014
                    for k in range(4):
                        hands_l[f, off + k] = [x_lat, -0.04 * (k + 1), 0.03 * (k + 1)]
                        hands_r[f, off + k] = [-x_lat, -0.04 * (k + 1), 0.03 * (k + 1)]

            if include_face:
                blink = 1.0 if f == 5 else 0.0
                face_frames.append({
                    't': round(f / fps, 4),
                    'detected': True,
                    'semantic': {
                        'gaze_x': round(0.2 * math.sin(phase), 4),
                        'gaze_y': 0.05,
                        'blink_l': blink,
                        'blink_r': blink,
                        'vowel_a': round(max(0.0, 0.5 * math.sin(phase)), 4),
                        'vowel_o': 0.0, 'vowel_u': 0.0, 'vowel_i': 0.0, 'vowel_e': 0.0,
                        'happy': 0.45, 'surprised': 0.0, 'angry': 0.0, 'sad': 0.0, 'relax': 0.0,
                    },
                    'controls': {},
                })

        arrays = {
            'schema': np.asarray(SCHEMA),
            'fps': np.int32(fps),
            'format': np.asarray('soma77'),
            'joints3d': joints,
            'foot_contacts': contacts,
        }
        if include_hands:
            arrays['hands_left'] = hands_l
            arrays['hands_right'] = hands_r
            arrays['hands_valid'] = np.ones((frames, 2), dtype=bool)
        face_count = 0
        if include_face:
            face_count = len(face_frames)
            face_bytes = json.dumps({'fps': fps, 'frames': face_frames}).encode('utf-8')
            arrays['face_controls_json'] = np.frombuffer(face_bytes, dtype=np.uint8)

        buf = io.BytesIO()
        np.savez(buf, **arrays)
        return {
            'npz': buf.getvalue(),
            'engine': 'mock',
            'frames': frames,
            'face_frames': face_count,
            'analyze_ms': round((time.perf_counter() - t0) * 1000.0, 2),
        }
