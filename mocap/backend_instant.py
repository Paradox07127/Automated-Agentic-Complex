"""InstantHMR-Medium ONNX (CoreML / CUDA / CPU) + FAH clip hands + Head-ROI MediaPipe facial tracker backend."""
import io
import json
import sys
import time
from pathlib import Path

import numpy as np

from .face_mapper import HeadRoiFaceTracker
from .fah_hands import fah_ready, load_fah, wrist_local_hands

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

    def __init__(self, *, weights_dir, aux_weights_dir=None, instanthmr_dir=None, fah_repo=None, face_task=None,
                 face_controls=None, device='auto'):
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
        self.fah_dir = self.weights_dir / 'fah'
        self.fah_repo = Path(fah_repo) if fah_repo else None
        self.sam3d_dir = self.weights_dir / 'sam-3d-body-dinov3'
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
        self._fah_model = None
        self.hands_device = None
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

    @property
    def hands_ready(self):
        return fah_ready(self.fah_dir, self.sam3d_dir)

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

    @staticmethod
    def _bbox_iou(a, b):
        x0 = max(float(a[0]), float(b[0]))
        y0 = max(float(a[1]), float(b[1]))
        x1 = min(float(a[2]), float(b[2]))
        y1 = min(float(a[3]), float(b[3]))
        inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
        area = max(1e-6, (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter)
        return inter / area

    @staticmethod
    def _gaussian_smooth_2d(arr, passes=2):
        out = np.asarray(arr, dtype=np.float32).copy()
        if len(out) < 3:
            return out
        w = np.array([0.10, 0.22, 0.36, 0.22, 0.10], dtype=np.float32)
        for _ in range(passes):
            pad = np.pad(out, ((2, 2), (0, 0)), mode='edge')
            out = (
                w[0] * pad[:-4]
                + w[1] * pad[1:-3]
                + w[2] * pad[2:-2]
                + w[3] * pad[3:-1]
                + w[4] * pad[4:]
            )
        return out

    @staticmethod
    def _hysteresis_contacts(speeds, ys, floor_y, v_enter=0.26, v_exit=0.45, y_enter=0.12, y_exit=0.18, min_on=4, min_off=3):
        F = len(speeds)
        mask = np.zeros(F, dtype=bool)
        active = False
        for i in range(F):
            if active:
                if float(speeds[i]) > v_exit or float(ys[i]) > floor_y + y_exit:
                    active = False
            else:
                if float(speeds[i]) < v_enter and float(ys[i]) <= floor_y + y_enter:
                    active = True
            mask[i] = active
        # Morphological fill of brief swing dropouts (< min_off) then drop brief spikes (< min_on)
        out = mask.copy()
        for val, min_len in ((False, min_off), (True, min_on)):
            i = 0
            while i < F:
                if out[i] == val:
                    j = i + 1
                    while j < F and out[j] == val:
                        j += 1
                    if (j - i) < min_len and (val or (i > 0 and j < F)):
                        out[i:j] = not val
                    i = j
                else:
                    i += 1
        return out.astype(np.float32)

    def analyze(self, video_path, *, include_hands=True, include_face=True, max_seconds=15.0, fps=DEFAULT_FPS):
        # Without FAH the MHR-70 finger keypoints stand in for the hands
        use_hands = include_hands and self.hands_ready
        self._ensure_loaded()
        if use_hands and self._fah_model is None:
            self._fah_model, self.hands_device = load_fah(self.fah_dir, self.sam3d_dir, self.fah_repo, self.device_pref)
        t0 = time.perf_counter()
        frames = _decode_video_frames(video_path, target_fps=fps, max_seconds=max_seconds)
        F = len(frames)
        hands_l = np.zeros((F, 21, 3), dtype=np.float32)
        hands_r = np.zeros((F, 21, 3), dtype=np.float32)
        hands_valid = np.zeros((F, 2), dtype=bool)
        pose_filter = self._pose_filter_cls('one-euro')
        self._face_tracker.reset()

        seq_xyz = []
        cam_trans_xy = []
        face_frames = []
        last_bbox = np.array([0.0, 0.0, float(frames[0].shape[1]), float(frames[0].shape[0])], dtype=float)
        smooth_bbox = None
        dt = 1.0 / max(1, fps)

        for i, bgr in enumerate(frames):
            h, w = bgr.shape[:2]
            rgb = bgr[..., ::-1]
            raw_bbox = self._detect_person(bgr)
            if raw_bbox is None:
                bbox = smooth_bbox if smooth_bbox is not None else last_bbox
            else:
                last_bbox = raw_bbox
                if smooth_bbox is None or self._bbox_iou(smooth_bbox, raw_bbox) < 0.30:
                    smooth_bbox = raw_bbox.astype(float).copy()
                else:
                    smooth_bbox = 0.45 * raw_bbox.astype(float) + 0.55 * smooth_bbox
                bbox = smooth_bbox
            focal = self._hmr.focal_px(h, w)
            est = self._hmr._estimate_fit(rgb, [bbox], focal)
            params = pose_filter([bbox], est['mhr_params'], i * dt)
            xyz = self._hmr.body.run(['joints_3d'], {'mhr_params': params, 'shape_params': est['shape_params']}, self._joints_only)[0][0]
            # InstantHMR MHR-70 uses camera space (y down, z away) -> convert to RH Y-up meters
            xyz_rh = np.asarray(xyz, dtype=np.float32).copy()
            xyz_rh[:, 1] *= -1.0
            xyz_rh[:, 2] *= -1.0
            seq_xyz.append(xyz_rh)
            cam_trans_xy.append([float(est['cam_trans'][0][0]), -float(est['cam_trans'][0][1])])

            if use_hands:
                for side, local_hj in wrist_local_hands(self._fah_model(bgr)).items():
                    if side == 0:
                        hands_l[i] = local_hj
                    else:
                        hands_r[i] = local_hj
                    hands_valid[i, side] = True

            if include_face:
                face_frames.append(self._face_tracker.step_bgr(bgr, person_bbox=bbox, dt=dt, t=i * dt))

        trans_smooth = self._gaussian_smooth_2d(np.asarray(cam_trans_xy, dtype=np.float32), passes=2)
        joints3d = np.stack(seq_xyz, axis=0)
        joints3d[:, :, 0] += trans_smooth[:, 0:1]
        joints3d[:, :, 1] += trans_smooth[:, 1:2]
        # Estimate L/R stance contact with hysteresis + morphological de-glitching
        contacts = np.zeros((F, 4), dtype=np.float32)
        min_foot_y = float(np.percentile(np.minimum(joints3d[:, 13, 1], joints3d[:, 14, 1]), 15))
        vl = np.linalg.norm(np.diff(joints3d[:, 13], axis=0, prepend=joints3d[:1, 13]), axis=-1) * fps
        vr = np.linalg.norm(np.diff(joints3d[:, 14], axis=0, prepend=joints3d[:1, 14]), axis=-1) * fps
        cl = self._hysteresis_contacts(vl, joints3d[:, 13, 1], min_foot_y)
        cr = self._hysteresis_contacts(vr, joints3d[:, 14, 1], min_foot_y)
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
        if use_hands:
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
            'engine': 'instant',
            'frames': F,
            'face_frames': face_count,
            'analyze_ms': round((time.perf_counter() - t0) * 1000.0, 2),
        }

    def _get_stream(self, stream_id, now_mono):
        streams = getattr(self, '_streams', None)
        if streams is None:
            streams = {}
            self._streams = streams
        st = streams.get(stream_id)
        if st is not None and (now_mono - st['last_mono']) > 10.0:
            streams.pop(stream_id, None)
            st = None
        if st is None:
            while len(streams) >= 4:
                oldest = min(streams, key=lambda k: streams[k]['last_mono'])
                streams.pop(oldest, None)
            st = {
                'last_mono': now_mono,
                't_sim': 0.0,
                'smooth_bbox': None,
                'pose_filter': self._pose_filter_cls('one-euro'),
                'cam_trans_xy': None,
                'prev_ankles': None,
                'floor_y': None,
                'contact_l': False,
                'contact_r': False,
                'hold_l': 0,
                'hold_r': 0,
                'face': HeadRoiFaceTracker(self.face_task_path, self.face_controls),
            }
            streams[stream_id] = st
        st['last_mono'] = now_mono
        return st

    def reset_stream(self, stream_id='default'):
        streams = getattr(self, '_streams', None)
        if streams is not None:
            streams.pop(stream_id, None)

    def step_frame(self, bgr, *, stream_id='default', include_hands=True, include_face=True, dt=1.0 / 24.0):
        del include_hands  # live frames stay without FAH: it would cost more than the body model per frame
        self._ensure_loaded()
        t0 = time.perf_counter()
        if bgr is None or bgr.size == 0:
            raise ValueError('empty_frame')
        h0, w0 = bgr.shape[:2]
        if max(h0, w0) > 640:
            sc = 640.0 / max(h0, w0)
            bgr = self._cv2.resize(bgr, (max(1, round(w0 * sc)), max(1, round(h0 * sc))))
        h, w = bgr.shape[:2]
        rgb = bgr[..., ::-1]

        st = self._get_stream(stream_id or 'default', t0)
        dt = float(min(max(dt, 1.0 / 60.0), 0.25))
        st['t_sim'] += dt

        raw_bbox = self._detect_person(bgr)
        detected_person = raw_bbox is not None
        if raw_bbox is None:
            bbox = st['smooth_bbox'] if st['smooth_bbox'] is not None else np.array([0.0, 0.0, float(w), float(h)], dtype=float)
        else:
            sb = st['smooth_bbox']
            if sb is None or self._bbox_iou(sb, raw_bbox) < 0.30:
                st['smooth_bbox'] = raw_bbox.astype(float).copy()
            else:
                st['smooth_bbox'] = 0.45 * raw_bbox.astype(float) + 0.55 * sb
            bbox = st['smooth_bbox']

        focal = self._hmr.focal_px(h, w)
        est = self._hmr._estimate_fit(rgb, [bbox], focal)
        params = st['pose_filter']([bbox], est['mhr_params'], st['t_sim'])
        xyz = self._hmr.body.run(['joints_3d'], {'mhr_params': params, 'shape_params': est['shape_params']}, self._joints_only)[0][0]
        xyz_rh = np.asarray(xyz, dtype=np.float32).copy()
        xyz_rh[:, 1] *= -1.0
        xyz_rh[:, 2] *= -1.0

        cur_xy = np.array([float(est['cam_trans'][0][0]), -float(est['cam_trans'][0][1])], dtype=np.float32)
        if st['cam_trans_xy'] is None:
            st['cam_trans_xy'] = cur_xy
        else:
            st['cam_trans_xy'] = 0.35 * cur_xy + 0.65 * st['cam_trans_xy']
        xyz_rh[:, 0] += st['cam_trans_xy'][0]
        xyz_rh[:, 1] += st['cam_trans_xy'][1]

        # Causal hysteresis contact detector
        ank_l, ank_r = xyz_rh[13], xyz_rh[14]
        min_y = float(min(ank_l[1], ank_r[1]))
        if st['floor_y'] is None:
            st['floor_y'] = min_y
        elif min_y < st['floor_y']:
            st['floor_y'] = 0.35 * min_y + 0.65 * st['floor_y']
        else:
            st['floor_y'] = 0.03 * min_y + 0.97 * st['floor_y']

        if st['prev_ankles'] is None:
            vl, vr = 0.0, 0.0
        else:
            vl = float(np.linalg.norm(ank_l - st['prev_ankles'][0])) / dt
            vr = float(np.linalg.norm(ank_r - st['prev_ankles'][1])) / dt
        st['prev_ankles'] = (ank_l.copy(), ank_r.copy())

        for key_c, key_h, v, y in (
            ('contact_l', 'hold_l', vl, float(ank_l[1])),
            ('contact_r', 'hold_r', vr, float(ank_r[1])),
        ):
            active = st[key_c]
            hold = st[key_h]
            if hold > 0:
                st[key_h] = hold - 1
            else:
                if active and (v > 0.45 or y > st['floor_y'] + 0.18):
                    st[key_c] = False
                    st[key_h] = 2
                elif (not active) and v < 0.26 and y <= st['floor_y'] + 0.12:
                    st[key_c] = True
                    st[key_h] = 2
        cl = 1.0 if st['contact_l'] else 0.0
        cr = 1.0 if st['contact_r'] else 0.0

        face_sem = {}
        detected_face = False
        if include_face:
            f_row = st['face'].step_bgr(bgr, person_bbox=bbox, dt=dt, t=st['t_sim'])
            detected_face = bool(f_row.get('detected', False))
            face_sem = f_row.get('semantic') or {}

        return {
            'ok': True,
            'engine': 'instant',
            'format': 'mhr70',
            'joints3d': np.round(xyz_rh, 4).tolist(),
            'foot_contacts': [cl, cl, cr, cr],
            'face_semantic': face_sem,
            'detected_person': detected_person,
            'detected_face': detected_face,
            'analyze_ms': round((time.perf_counter() - t0) * 1000.0, 2),
        }
