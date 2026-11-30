"""CUDA high-precision GEM-X (Body Motion + Contact/IK) + FAH (3D Hands) + FaceTracker backend."""
import io
import json
import os
import sys
import time
from pathlib import Path

import numpy as np

from .backend_instant import DEFAULT_FPS, _decode_video_frames
from .face_mapper import HeadRoiFaceTracker

SCHEMA = 'endfield-mocap-sequence/v1'


class GemxFahBackend:
    """High-precision CUDA backend combining NVlabs/GEM-X body motion + noahcao/FAH 3D hands."""

    name = 'gemx_fah'

    def __init__(self, *, weights_dir, gemx_repo=None, fah_repo=None, sam3d_dir=None, face_task=None, face_controls=None, device='cuda'):
        self.weights_dir = Path(weights_dir)
        self.gemx_repo = Path(gemx_repo) if gemx_repo else None
        self.fah_repo = Path(fah_repo) if fah_repo else None
        self.sam3d_dir = Path(sam3d_dir) if sam3d_dir else (self.weights_dir / 'sam-3d-body-dinov3')
        self.face_task_path = Path(face_task) if face_task else (self.weights_dir / 'face_landmarker.task')
        self.face_controls = face_controls
        self._device = device
        self._face_tracker = HeadRoiFaceTracker(self.face_task_path, face_controls)
        self._loaded = False
        self._predictor = None
        self._detector = None
        self._fah_model = None
        self._torch = None

    @property
    def body_ckpt(self):
        return self.weights_dir / 'gemx/body_s240000.ckpt'

    @property
    def motion_ckpt(self):
        return self.weights_dir / 'gemx/motion_native77_e774_s292175.ckpt'

    @property
    def fah_dir(self):
        return self.weights_dir / 'fah'

    @property
    def weights_ready(self):
        has_gemx = self.body_ckpt.is_file() or self.motion_ckpt.is_file()
        has_fah = (self.fah_dir / 'fah/model.pt').is_file() or (self.fah_dir / 'fah-s/model.pt').is_file()
        return has_gemx and has_fah and (self.sam3d_dir / 'model_config.yaml').is_file()

    @property
    def device(self):
        return self._device

    @property
    def face_ready(self):
        return self._face_tracker.ready

    def _ensure_loaded(self):
        if self._loaded:
            return
        if not self.weights_ready:
            raise RuntimeError('gemx_fah_weights_missing')
        import torch

        if self.gemx_repo is not None and str(self.gemx_repo) not in sys.path:
            sys.path.insert(0, str(self.gemx_repo))
        if self.fah_repo is not None and str(self.fah_repo) not in sys.path:
            sys.path.insert(0, str(self.fah_repo))

        from gem.common.detectors import YOLOXONNX
        from gem.pose.api import body_config, load_pose_predictor
        import fah

        det_model = self.weights_dir / 'gemx/yolox_humanart.onnx'
        soma_dir = self.weights_dir / 'soma'
        dev = 'cuda' if torch.cuda.is_available() else 'cpu'

        self._detector = YOLOXONNX(str(det_model), device='cpu')
        self._predictor = load_pose_predictor(
            self.body_ckpt,
            body_config(),
            soma_assets=soma_dir,
            device=dev,
        )
        fah_name = 'fah-s' if not (self.fah_dir / 'fah/model.pt').is_file() else 'fah'
        m = fah.load(
            fah_name,
            mode='image',
            weights=str(self.fah_dir),
            sam3d=str(self.sam3d_dir),
            device=dev,
            mesh='none',
            mano_head=False,
            contact=False,
            cuda_graph=False,
        )
        # Skip gated MANO_RIGHT.pkl spectral upsample while keeping full 21-joint 3D hands
        m.method.est.model.keypoint_head.dense_vidx = None
        self._fah_model = m
        self._torch = torch
        self._device = dev
        self._loaded = True

    @staticmethod
    def _detect_box_xys(detector, bgr):
        h, w = bgr.shape[:2]
        boxes, scores = detector.detect(bgr)
        boxes = np.asarray(boxes, dtype=np.float32).reshape(-1, 4)
        scores = np.asarray(scores, dtype=np.float32)
        if len(boxes) == 0:
            return [w * 0.5, h * 0.5, float(max(w, h))]
        areas = (boxes[:, 2] - boxes[:, 0]) * (boxes[:, 3] - boxes[:, 1])
        best = int((scores * np.sqrt(np.maximum(areas, 1.0))).argmax())
        x0, y0, x1, y1 = boxes[best]
        return [float(x0 + x1) * 0.5, float(y0 + y1) * 0.5, max(float(max(x1 - x0, y1 - y0)) * 1.2, 16.0)]

    def analyze(self, video_path, *, include_hands=True, include_face=True, max_seconds=15.0, fps=DEFAULT_FPS):
        self._ensure_loaded()
        t0 = time.perf_counter()
        frames = _decode_video_frames(video_path, target_fps=fps, max_seconds=max_seconds)
        F = len(frames)
        dt = 1.0 / max(1, fps)
        self._face_tracker.reset()

        seq_joints = []
        hands_l = np.zeros((F, 21, 3), dtype=np.float32)
        hands_r = np.zeros((F, 21, 3), dtype=np.float32)
        hands_valid = np.zeros((F, 2), dtype=bool)
        face_frames = []

        for f_idx, bgr in enumerate(frames):
            box_xys = self._detect_box_xys(self._detector, bgr)
            rgb = np.ascontiguousarray(bgr[..., ::-1])
            with self._torch.inference_mode():
                pred = self._predictor.predict(rgb, [box_xys])
            j3 = pred.joints_camera[0].detach().cpu().numpy().astype(np.float32)
            # OpenCV camera coords are Y-down / Z-forward -> canonical RH Y-up (x, -y, -z)
            j3[:, 1] *= -1.0
            j3[:, 2] *= -1.0
            seq_joints.append(j3)

            if include_hands:
                hand_out = self._fah_model(bgr)
                best = {}
                for item in hand_out or ():
                    side = 1 if item.get('is_right') else 0
                    sc = float(item.get('score', 1.0))
                    if side not in best or sc > best[side][0]:
                        best[side] = (sc, np.asarray(item['joints3d'], dtype=np.float32))
                for side, (_, hj) in best.items():
                    local_hj = (hj - hj[0:1]).copy()
                    local_hj[:, 1] *= -1.0
                    local_hj[:, 2] *= -1.0
                    if side == 0:
                        hands_l[f_idx] = local_hj
                    else:
                        hands_r[f_idx] = local_hj
                    hands_valid[f_idx, side] = True

            if include_face:
                face_frames.append(self._face_tracker.step_bgr(bgr, dt=dt, t=f_idx * dt))

        joints3d = np.stack(seq_joints, axis=0)
        vl = np.linalg.norm(np.diff(joints3d[:, 69], axis=0, prepend=joints3d[:1, 69]), axis=-1) * fps
        vr = np.linalg.norm(np.diff(joints3d[:, 74], axis=0, prepend=joints3d[:1, 74]), axis=-1) * fps
        min_y = float(np.percentile(np.minimum(joints3d[:, 69, 1], joints3d[:, 74, 1]), 15))
        cl = ((vl < 0.30) & (joints3d[:, 69, 1] <= min_y + 0.14)).astype(np.float32)
        cr = ((vr < 0.30) & (joints3d[:, 74, 1] <= min_y + 0.14)).astype(np.float32)
        contacts = np.column_stack([cl, cl, cr, cr])

        arrays = {
            'schema': np.asarray(SCHEMA),
            'fps': np.int32(fps),
            'format': np.asarray('soma77'),
            'joints3d': joints3d.astype(np.float32),
            'foot_contacts': contacts,
        }
        if include_hands:
            arrays['hands_left'] = hands_l
            arrays['hands_right'] = hands_r
            arrays['hands_valid'] = hands_valid
        face_count = 0
        if include_face:
            face_count = sum(1 for row in face_frames if row['detected'])
            face_bytes = json.dumps({'fps': fps, 'frames': face_frames}).encode('utf-8')
            arrays['face_controls_json'] = np.frombuffer(face_bytes, dtype=np.uint8)

        buf = io.BytesIO()
        np.savez(buf, **arrays)
        return {
            'npz': buf.getvalue(),
            'engine': 'gemx_fah',
            'frames': F,
            'face_frames': face_count,
            'analyze_ms': round((time.perf_counter() - t0) * 1000.0, 2),
        }
