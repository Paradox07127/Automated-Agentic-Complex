"""The endfield-mocap-sequence/v1 npz that the mocap backend's analyze returns."""
import io

import numpy as np

SCHEMA = 'endfield-mocap-sequence/v1'
MAX_SECONDS = 60.0  # longest clip analyze reads


def pack_sequence(joints3d, contacts, fps, cuts=()):
    """The npz bytes of (frames, 70, 3) MHR-70 joints and (frames, 4) foot contacts; `cuts` are the frames at which they become somebody else's."""
    buf = io.BytesIO()
    np.savez(buf, schema=np.asarray(SCHEMA), fps=np.int32(fps), joints3d=np.asarray(joints3d, dtype=np.float32), foot_contacts=contacts,
             cuts=np.array(cuts, int))
    return buf.getvalue()
