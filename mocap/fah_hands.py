"""FAH (noahcao/FAH) 3D hands shared by the instant and gemx_fah backends."""
import sys
from pathlib import Path

import numpy as np


def fah_model_name(fah_dir):
    """FAH-L if its weights are present, else FAH-S, else None."""
    for name in ('fah', 'fah-s'):
        if (Path(fah_dir) / name / 'model.pt').is_file():
            return name
    return None


def fah_ready(fah_dir, sam3d_dir):
    return fah_model_name(fah_dir) is not None and (Path(sam3d_dir) / 'model_config.yaml').is_file()


def load_fah(fah_dir, sam3d_dir, fah_repo=None, device_pref='auto'):
    """FAH model for one image per call -> (model, where it runs: cuda | coreml | mps | cpu).

    Core ML runs when fah-build-coreml has written its exports to <fah_dir>/coreml/."""
    import torch

    if fah_repo is not None and str(fah_repo) not in sys.path:
        sys.path.insert(0, str(fah_repo))
    import fah
    from fah.api import coreml_paths

    name = fah_model_name(fah_dir)
    coreml = False
    if device_pref == 'cpu':
        device = 'cpu'
    elif torch.cuda.is_available():
        device = 'cuda'
    elif torch.backends.mps.is_available():
        device = 'mps'
        coreml = all(Path(p).exists() for p in coreml_paths(name, str(fah_dir), parts=False))
    else:
        device = 'cpu'
    m = fah.load(
        name,
        mode='image',
        weights=str(fah_dir),
        sam3d=str(sam3d_dir),
        device=device,
        coreml=coreml,
        mesh='none',
        mano_head=False,
        contact=False,
        cuda_graph=False,
    )
    # Skip gated MANO_RIGHT.pkl spectral upsample while keeping full 21-joint 3D hands
    m.method.est.model.keypoint_head.dense_vidx = None
    where = 'coreml' if 'pose_coreml' in m.args else device
    print(f'mocap: FAH {name} hands on {where}', file=sys.stderr, flush=True)
    return m, where


def wrist_local_hands(hand_out):
    """FAH output of one frame -> {0: left, 1: right} best-scoring hand per side, (21, 3) relative to its wrist."""
    best = {}
    for item in hand_out or ():
        side = 1 if item.get('is_right') else 0
        sc = float(item.get('score', 1.0))
        if side not in best or sc > best[side][0]:
            best[side] = (sc, np.asarray(item['joints3d'], dtype=np.float32))
    hands = {}
    for side, (_, hj) in best.items():
        local_hj = (hj - hj[0:1]).copy()
        # OpenCV camera coords are Y-down / Z-forward -> canonical RH Y-up (x, -y, -z)
        local_hj[:, 1] *= -1.0
        local_hj[:, 2] *= -1.0
        hands[side] = local_hj
    return hands


def stack_hands(per_frame):
    """(left [F, 21, 3], right [F, 21, 3], valid [F, 2]) from each frame's wrist_local_hands; zeros where a side has none."""
    left = np.zeros((len(per_frame), 21, 3), dtype=np.float32)
    right = np.zeros((len(per_frame), 21, 3), dtype=np.float32)
    valid = np.zeros((len(per_frame), 2), dtype=bool)
    for i, hands in enumerate(per_frame):
        for side, local_hj in hands.items():
            (right if side else left)[i] = local_hj
            valid[i, side] = True
    return left, right, valid
