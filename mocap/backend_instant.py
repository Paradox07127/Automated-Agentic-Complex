"""InstantHMR-Medium ONNX (CoreML / CUDA / CPU) + Head-ROI MediaPipe facial tracker backend."""
import io
import json
import os
import sys
import time
from pathlib import Path

import numpy as np

from .face_mapper import HeadRoiFaceTracker

SCHEMA = 'endfield-mocap-sequence/v1'
DEFAULT_FPS = 30
MAX_SECONDS_CAP = 60.0


def _decode_video_frames(video_path, target_fps=DEFAULT_FPS, max_seconds=15.0):
    import cv2

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise ValueError('unreadable_video')
    src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    if src_fps <= 1e-3 or not np.isfinite(src_fps):
        src_fps = float(target_fps)
    max_frames = max(2, int(round(min(max_seconds, MAX_SECONDS_CAP) * target_fps)))
    frames = []
    next_target_t = 0.0
    frame_idx = 0
    step_s = 1.0 / max(1, target_fps)
    while len(frames) < max_frames:
        ok, bgr = cap.read()
        if not ok:
            break
        t_s = frame_idx / src_fps
        frame_idx += 1
        if t_s + 1e-6 >= next_target_t:
            h, w = bgr.shape[:2]
            if max(h, w) > 960:
                scale = 960.0 / max(h, w)
                bgr = cv2.resize(bgr, (max(1, round(w * scale)), max(1, round(h * scale))))
            frames.append(bgr)
            next_target_t += step_s
    cap.release()
    if len(frames) < 2:
        raise ValueError('video_too_short')
    return frames


class InstantHmrBackend:
    """Real-time ONNX InstantHMR-Medium (CoreML / CUDA / CPU) + Head-ROI FaceLandmarker backend."""

    name = 'instant'

    def __init__(self, *, weights_dir, aux_weights_dir=None, instanthmr_dir=None, face_task=None, face_controls=None, device='auto'):
        self.weights_dir = Path(weights_dir)
        self.aux_weights_dir = Path(aux_weights_dir) if aux_weights_dir else None
        self.device_pref = device
        dirs = (self.weights_dir, self.aux_weights_dir)
        self.onnx_path = self._find_first(
            *[p for d in dirs if d is not None for p in (
                d / 'instanthmr-medium-fit1.onnx',
                d / 'instanthmr/instanthmr-medium-fit1.onnx',
                d / 'instanthmr-small-fit1.onnx',
            )]
        )
        self.mhr_body_path = self._find_first(
            *[p for d in dirs if d is not None for p in (
                d / 'mhr-body.onnx',
                d / 'instanthmr/mhr-body.onnx',
            )]
        )
        self.yolox_path = self._find_first(
            *[p for d in dirs if d is not None for p in (
                d / 'yolox_tiny.onnx',
                d / 'instanthmr/yolox_tiny.onnx',
            )]
        )
        self.face_task_path = self._find_first(
            Path(face_task) if face_task else None,
            *[d / 'face_landmarker.task' for d in dirs if d is not None],
        )
        self.instanthmr_dir = Path(instanthmr_dir) if instanthmr_dir else None
        self.face_controls = face_controls
        self._loaded = False
        self._device = device
        self._face_tracker = HeadRoiFaceTracker(self.face_task_path, face_controls)
        self._det = None
        self._hmr = None
        self._joints_only = None
        self._grid = None
        self._strides = None
        self._det_size = 416
        self._cv2 = None
        self._ort = None
        self._pose_filter_cls = None
        if self.weights_ready:
            self._ensure_loaded()

    @staticmethod
    def _find_first(*candidates):
        for p in candidates:
            if p is not None and Path(p).is_file():
                return Path(p)
        return None

    @property
    def weights_ready(self):
        return self.onnx_path is not None and self.mhr_body_path is not None and self.yolox_path is not None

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
            raise RuntimeError('instanthmr_weights_missing')
        import cv2
        import onnxruntime as ort

        if self.instanthmr_dir is not None and self.instanthmr_dir.is_dir():
            if str(self.instanthmr_dir) not in sys.path:
                sys.path.insert(0, str(self.instanthmr_dir))
        from instanthmr import InstantHMR
        from instanthmr.smoothing import PoseFilter

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        opts.inter_op_num_threads = 1
        opts.log_severity_level = 3
        opts.add_session_config_entry('session.intra_op.allow_spinning', '0')

        avail = ort.get_available_providers()
        if self.device_pref in ('auto', 'coreml') and 'CoreMLExecutionProvider' in avail:
            cache_dir = self.weights_dir / 'coreml-cache'
            cache_dir.mkdir(parents=True, exist_ok=True)
            providers = [
                ('CoreMLExecutionProvider', {'ModelFormat': 'MLProgram', 'MLComputeUnits': 'ALL', 'ModelCacheDirectory': str(cache_dir)}),
                'CPUExecutionProvider',
            ]
            self._device = 'coreml'
        elif self.device_pref in ('auto', 'cuda') and 'CUDAExecutionProvider' in avail:
            providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']
            self._device = 'cuda'
        else:
            providers = ['CPUExecutionProvider']
            self._device = 'cpu'

        self._det = ort.InferenceSession(str(self.yolox_path), sess_options=opts, providers=providers)
        self._det_size = int(self._det.get_inputs()[0].shape[-1])
        grid, strides = [], []
        for s in (8, 16, 32):
            yy, xx = np.mgrid[: self._det_size // s, : self._det_size // s]
            grid.append(np.stack((xx, yy), -1).reshape(-1, 2))
            strides.append(np.full((xx.size, 1), s))
        self._grid = np.concatenate(grid)
        self._strides = np.concatenate(strides)

        hmr = object.__new__(InstantHMR)
        hmr.network = ort.InferenceSession(str(self.onnx_path), opts, providers=providers)
        meta = hmr.network.get_modelmeta().custom_metadata_map
        hmr.input_size = int(meta['image_size'])
        hmr.cliff_focal = meta.get('cliff_focal', 'true') == 'true'
        hmr.n_crops = int(meta['crops'])
        hmr.scales = tuple(map(float, meta['crop_scales'].split(',')))
        hmr._binding = None
        hmr.focal = None
        hmr.provider = hmr.network.get_providers()[0]

        body_opts = ort.SessionOptions()
        body_opts.intra_op_num_threads = 4
        body_opts.inter_op_num_threads = 1
        body_opts.log_severity_level = 3
        body_opts.add_session_config_entry('session.intra_op.allow_spinning', '0')
        hmr.body = ort.InferenceSession(str(self.mhr_body_path), body_opts, providers=['CPUExecutionProvider'])
        joints_only = ort.RunOptions()
        joints_only.only_execute_path_to_fetches = True

        self._hmr = hmr
        self._joints_only = joints_only
        self._cv2 = cv2
        self._ort = ort
        self._pose_filter_cls = PoseFilter
        self._loaded = True

    def _detect_person(self, bgr):
        h, w = bgr.shape[:2]
        scale = self._det_size / max(h, w)
        patch = self._cv2.resize(bgr, (max(1, int(w * scale)), max(1, int(h * scale))))
        padded = np.full((self._det_size, self._det_size, 3), 114, np.float32)
        padded[: patch.shape[0], : patch.shape[1]] = patch
        pred = self._det.run(None, {self._det.get_inputs()[0].name: np.ascontiguousarray(padded.transpose(2, 0, 1)[None])})[0][0]
        scores = pred[:, 4] * pred[:, 5]
        idx = int(scores.argmax())
        if scores[idx] < 0.30:
            return None
        center = (pred[idx, :2] + self._grid[idx]) * self._strides[idx] / scale
        half = np.exp(pred[idx, 2:4]) * self._strides[idx] / scale / 2
        bbox = np.r_[center - half, center + half]
        bbox[0::2] = np.clip(bbox[0::2], 0, w)
        bbox[1::2] = np.clip(bbox[1::2], 0, h)
        return bbox

    def analyze(self, video_path, *, include_hands=True, include_face=True, max_seconds=15.0, fps=DEFAULT_FPS):
        del include_hands  # MHR-70 already includes body + finger keypoints
        self._ensure_loaded()
        t0 = time.perf_counter()
        frames = _decode_video_frames(video_path, target_fps=fps, max_seconds=max_seconds)
        pose_filter = self._pose_filter_cls('one-euro')
        self._face_tracker.reset()

        seq_joints = []
        face_frames = []
        last_bbox = np.array([0.0, 0.0, float(frames[0].shape[1]), float(frames[0].shape[0])], dtype=float)
        dt = 1.0 / max(1, fps)

        for i, bgr in enumerate(frames):
            h, w = bgr.shape[:2]
            rgb = bgr[..., ::-1]
            bbox = self._detect_person(bgr)
            if bbox is None:
                bbox = last_bbox
            else:
                last_bbox = bbox
            focal = self._hmr.focal_px(h, w)
            est = self._hmr._estimate_fit(rgb, [bbox], focal)
            params = pose_filter([bbox], est['mhr_params'], i * dt)
            xyz = self._hmr.body.run(['joints_3d'], {'mhr_params': params, 'shape_params': est['shape_params']}, self._joints_only)[0][0]
            # InstantHMR MHR-70 uses camera space (y down, z away) -> convert to RH Y-up meters centered vertically
            xyz_rh = np.asarray(xyz, dtype=np.float32).copy()
            xyz_rh[:, 1] *= -1.0
            xyz_rh[:, 2] *= -1.0
            xyz_rh += np.array([est['cam_trans'][0][0], -est['cam_trans'][0][1], 0.0], dtype=np.float32)
            seq_joints.append(xyz_rh)

            if include_face:
                face_frames.append(self._face_tracker.step_bgr(bgr, person_bbox=bbox, dt=dt, t=i * dt))

        joints3d = np.stack(seq_joints, axis=0)
        # Estimate L/R stance contact from ankle speed + height above floor
        F = len(joints3d)
        contacts = np.zeros((F, 4), dtype=np.float32)
        min_foot_y = float(np.percentile(np.minimum(joints3d[:, 13, 1], joints3d[:, 14, 1]), 15))
        vl = np.linalg.norm(np.diff(joints3d[:, 13], axis=0, prepend=joints3d[:1, 13]), axis=-1) * fps
        vr = np.linalg.norm(np.diff(joints3d[:, 14], axis=0, prepend=joints3d[:1, 14]), axis=-1) * fps
        cl = ((vl < 0.30) & (joints3d[:, 13, 1] <= min_foot_y + 0.14)).astype(np.float32)
        cr = ((vr < 0.30) & (joints3d[:, 14, 1] <= min_foot_y + 0.14)).astype(np.float32)
        contacts[:, 0] = cl
        contacts[:, 1] = cl
        contacts[:, 2] = cr
        contacts[:, 3] = cr

        arrays = {
            'schema': np.asarray(SCHEMA),
            'fps': np.int32(fps),
            'format': np.asarray('mhr70'),
            'joints3d': joints3d.astype(np.float32),
            'foot_contacts': contacts,
        }
        face_count = 0
        if include_face:
            face_count = sum(1 for row in face_frames if row['detected'])
            face_bytes = json.dumps({'fps': fps, 'frames': face_frames}).encode('utf-8')
            arrays['face_controls_json'] = np.frombuffer(face_bytes, dtype=np.uint8)

        buf = io.BytesIO()
        np.savez(buf, **arrays)
        return {
            'npz': buf.getvalue(),
            'engine': 'instant',
            'frames': F,
            'face_frames': face_count,
            'analyze_ms': round((time.perf_counter() - t0) * 1000.0, 2),
        }
