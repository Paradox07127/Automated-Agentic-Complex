"""High-precision CUDA backend: NVlabs/GEM-X body and contacts, noahcao/FAH 3D hands and the head-ROI face tracker."""
import sys
from contextlib import closing
from pathlib import Path

import numpy as np

from .backend_instant import FPS, _decode_video_frames
from .face_mapper import HeadRoiFaceTracker
from .fah_hands import fah_ready, load_fah, stack_hands, wrist_local_hands
from .sequence import pack_sequence


class GemxFahBackend:
    name = 'gemx_fah'

    def __init__(self, *, weights_dir, gemx_repo=None, fah_repo=None, device='cuda'):
        weights_dir = Path(weights_dir)
        self.gemx_repo = gemx_repo
        self.fah_repo = fah_repo
        self.body_ckpt = weights_dir / 'gemx/body_s240000.ckpt'
        self.det_model = weights_dir / 'gemx/yolox_humanart.onnx'
        self.soma_dir = weights_dir / 'soma'
        self.fah_dir = weights_dir / 'fah'
        self.sam3d_dir = weights_dir / 'sam-3d-body-dinov3'
        self.device_pref = self.device = device
        self._face_tracker = HeadRoiFaceTracker(weights_dir / 'face_landmarker.task')
        self._predictor = None
        self._fah_model = None

    @property
    def weights_ready(self):
        return self.body_ckpt.is_file() and self.det_model.is_file() and self.soma_dir.is_dir()

    @property
    def hands_ready(self):
        return fah_ready(self.fah_dir, self.sam3d_dir)

    @property
    def face_ready(self):
        return self._face_tracker.ready

    def _ensure_loaded(self):
        if self._predictor is not None:
            return
        if not self.weights_ready:
            raise RuntimeError('gemx_fah_weights_missing')
        import torch

        if self.gemx_repo is not None:
            sys.path.insert(0, str(self.gemx_repo))

        from gem.common.detectors import YOLOXONNX
        from gem.pose.api import body_config, load_pose_predictor

        self.device = 'cuda' if self.device_pref != 'cpu' and torch.cuda.is_available() else 'cpu'
        self._detector = YOLOXONNX(str(self.det_model), device='cpu')
        self._predictor = load_pose_predictor(
            self.body_ckpt,
            body_config(),
            soma_assets=self.soma_dir,
            device=self.device,
        )
        self._torch = torch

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

    def analyze(self, video_path, *, include_hands, include_face, max_seconds):
        use_hands = include_hands and self.hands_ready
        self._ensure_loaded()
        if use_hands and self._fah_model is None:
            # GEM-X stays on CUDA or the CPU; FAH alone also runs on Core ML / MPS.
            self._fah_model = load_fah(self.fah_dir, self.sam3d_dir, self.fah_repo, self.device_pref)
        fps, dt = FPS, 1.0 / FPS
        self._face_tracker.reset()

        seq_joints = []
        hand_frames = []
        face_frames = []

        with closing(_decode_video_frames(video_path, max_seconds)) as frames:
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

                if use_hands:
                    hand_frames.append(wrist_local_hands(self._fah_model(bgr)))

                if include_face:
                    face_frames.append(self._face_tracker.step_bgr(bgr, dt=dt, t=f_idx * dt))

        joints3d = np.stack(seq_joints, axis=0)
        vl = np.linalg.norm(np.diff(joints3d[:, 69], axis=0, prepend=joints3d[:1, 69]), axis=-1) * fps
        vr = np.linalg.norm(np.diff(joints3d[:, 74], axis=0, prepend=joints3d[:1, 74]), axis=-1) * fps
        min_y = float(np.percentile(np.minimum(joints3d[:, 69, 1], joints3d[:, 74, 1]), 15))
        cl = ((vl < 0.30) & (joints3d[:, 69, 1] <= min_y + 0.14)).astype(np.float32)
        cr = ((vr < 0.30) & (joints3d[:, 74, 1] <= min_y + 0.14)).astype(np.float32)
        contacts = np.column_stack([cl, cl, cr, cr])

        return pack_sequence('soma77', joints3d, contacts, fps, hands=stack_hands(hand_frames) if use_hands else None,
                             face_frames=face_frames if include_face else None)
