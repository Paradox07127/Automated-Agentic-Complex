"""The endfield-mocap-sequence/v1 npz that every mocap backend's analyze returns."""
import io
import json
import time

import numpy as np

SCHEMA = 'endfield-mocap-sequence/v1'
MAX_SECONDS = 60.0  # longest clip analyze reads


def pack_sequence(fmt, joints3d, contacts, fps, engine, t0, hands=None, face_frames=None):
    """analyze's result: the npz bytes, its engine and frame counts, and the ms since t0 (perf_counter).
    hands: (left, right, valid) or None; face_frames: the face tracker's rows or None."""
    arrays = {
        'schema': np.asarray(SCHEMA),
        'fps': np.int32(fps),
        'format': np.asarray(fmt),
        'joints3d': np.asarray(joints3d, dtype=np.float32),
        'foot_contacts': contacts,
    }
    if hands is not None:
        arrays['hands_left'], arrays['hands_right'], arrays['hands_valid'] = hands
    face_count = 0
    if face_frames is not None:
        face_count = sum(1 for row in face_frames if row['detected'])
        face_bytes = json.dumps({'fps': fps, 'frames': face_frames}).encode('utf-8')
        arrays['face_controls_json'] = np.frombuffer(face_bytes, dtype=np.uint8)
    buf = io.BytesIO()
    np.savez(buf, **arrays)
    return {
        'npz': buf.getvalue(),
        'engine': engine,
        'frames': len(arrays['joints3d']),
        'face_frames': face_count,
        'analyze_ms': round((time.perf_counter() - t0) * 1000.0, 2),
    }
