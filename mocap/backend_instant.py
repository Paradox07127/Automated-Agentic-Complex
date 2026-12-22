"""InstantHMR-Medium ONNX (CoreML / CUDA / CPU) + FAH clip hands + Head-ROI MediaPipe facial tracker backend."""
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import numpy as np

from .face_mapper import HeadRoiFaceTracker
from .fah_hands import fah_ready, load_fah, stack_hands, wrist_local_hands
from .sequence import pack_sequence

DEFAULT_FPS = 30
PERSON_SCORE = 0.30  # detector score that starts following somebody
FOLLOWED_SCORE = 0.05  # enough for the person already followed: upside down or blurred people score this low
FOLLOWED_IOU = 0.20
SAME_IOU = 0.70  # the detector gives several boxes of one person, which overlap this much
OUTDONE = 4.0
CUT = 30.0  # mean change of a pixel, of 255, from one camera to another; dancing in front of one stays below 13
LOST_SECONDS = 1.0  # how long the followed person may be missing before somebody else is taken
REGION_MARGIN = 0.35  # of the person's longer side, left free around them in the next picture
VIDEO_GAP = 0.2  # seconds between the two whole pictures that show where the video is
VIDEO_SIDE = 0.10  # of the window's; what changes in a smaller part is no video but a cursor or a counter
SAME_VIDEO = 0.50
VIDEO_CHECK = 2.0  # seconds until the video is looked for again
MOTION_SIDE = 480  # longer side, in pixels, of the pictures kept to find the video and who moves; body and face use the full one
WHOLE = (0.0, 0.0, 1.0, 1.0)  # left, top, right and bottom, as fractions of the whole picture


def _decode_video_frames(video_path, target_fps=DEFAULT_FPS, max_seconds=15.0):
    """Yields the resized BGR frames one at a time; close it to release the capture early."""
    import cv2

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise ValueError('unreadable_video')
    src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    if src_fps <= 1e-3 or not np.isfinite(src_fps):
        src_fps = float(target_fps)
    max_frames = max(2, int(round(max_seconds * target_fps)))
    count = 0
    next_target_t = 0.0
    frame_idx = 0
    step_s = 1.0 / max(1, target_fps)
    try:
        while count < max_frames:
            ok, bgr = cap.read()
            if not ok:
                break
            frame_idx += 1
            shown_until = frame_idx / src_fps
            if next_target_t + 1e-6 >= shown_until:
                continue
            h, w = bgr.shape[:2]
            if max(h, w) > 960:
                scale = 960.0 / max(h, w)
                bgr = cv2.resize(bgr, (max(1, round(w * scale)), max(1, round(h * scale))))
            # A source slower than the target repeats its frame for each target time it is on screen.
            while count < max_frames and next_target_t + 1e-6 < shown_until:
                count += 1
                next_target_t = count * step_s
                yield bgr
    finally:
        cap.release()
    if count < 2 or frame_idx < 2:  # one source frame repeated is still a still picture
        raise ValueError('video_too_short')


class InstantHmrBackend:
    """Real-time ONNX InstantHMR-Medium (CoreML / CUDA / CPU) + Head-ROI FaceLandmarker backend."""

    name = 'instant'

    def __init__(self, *, weights_dir, aux_weights_dir=None, instanthmr_dir=None, fah_repo=None, face_task=None,
                 device='auto'):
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
        self._loaded = False
        self._device = device
        self._face_tracker = HeadRoiFaceTracker(self.face_task_path)
        self._det = None
        self._hmr = None
        self._joints_only = None
        self._grid = None
        self._strides = None
        self._det_size = 416
        self._cv2 = None
        self._pose_filter_cls = None
        self._gt_box = None
        self._fah_model = None
        self._face_pool = ThreadPoolExecutor(1, 'mocap-face')
        self._streams = {}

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
        from instanthmr.inference import DETECTOR_TO_GT_BOX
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
        # The worker thread alone runs the models: a captured CUDA graph may not be run from several threads.
        hmr.network = ort.InferenceSession(str(self.onnx_path), opts, providers=providers if self._device != 'cuda' else [
            ('CUDAExecutionProvider', {'enable_cuda_graph': '1'}), 'CPUExecutionProvider'])
        meta = hmr.network.get_modelmeta().custom_metadata_map
        hmr.input_size = int(meta['image_size'])
        hmr.cliff_focal = meta.get('cliff_focal', 'true') == 'true'
        hmr.n_crops = int(meta['crops'])
        hmr.scales = tuple(map(float, meta['crop_scales'].split(',')))
        hmr._binding = None
        hmr.focal = None
        hmr.provider = hmr.network.get_providers()[0]
        if hmr.provider == 'CUDAExecutionProvider':
            hmr._bind_cuda_graph(ort)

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
        self._pose_filter_cls = PoseFilter
        self._gt_box = DETECTOR_TO_GT_BOX
        self._loaded = True

    def _detect_person(self, bgr, last, video, weigh):
        """The box of the person whose last box is `last`, or of the one with the largest `weigh` when `last` is None; None when
        not found. Only people whose middle is in the box `video` count."""
        h, w = bgr.shape[:2]
        scale = self._det_size / max(h, w)
        patch = self._cv2.resize(bgr, (max(1, int(w * scale)), max(1, int(h * scale))))
        padded = np.full((self._det_size, self._det_size, 3), 114, np.float32)
        padded[: patch.shape[0], : patch.shape[1]] = patch
        pred = self._det.run(None, {self._det.get_inputs()[0].name: np.ascontiguousarray(padded.transpose(2, 0, 1)[None])})[0][0]
        scores = pred[:, 4] * pred[:, 5]
        found = np.flatnonzero(scores >= (PERSON_SCORE if last is None else FOLLOWED_SCORE))
        center = (pred[found, :2] + self._grid[found]) * self._strides[found] / scale
        half = np.exp(pred[found, 2:4]) * self._strides[found] / scale / 2
        boxes = np.clip(np.hstack([center - half, center + half]), 0, [w, h, w, h])
        # A box in the grey below a wide picture is clipped to no area, and NaN of a broken one compares false.
        kept = ((boxes[:, 2:] - boxes[:, :2]) > 1).all(axis=1)
        found, boxes = found[kept], boxes[kept]
        rank = np.array([weigh(box) for box in boxes])
        if last is None:
            rank = scores[found] * rank
        else:
            # An onlooker whom the dancer passes in front of scores higher and overlaps, but hardly moves.
            overlap = self._bbox_iou(last, boxes)
            rank = scores[found] ** 0.25 * np.clip(rank / max(rank.max(initial=0), 1e-6), 0.1, 1) * np.where(overlap < FOLLOWED_IOU, 0, overlap)
        rank = rank * self._inside(boxes, video)
        if not rank.any():
            return None
        same = (self._bbox_iou(boxes[rank.argmax()], boxes) >= SAME_IOU) & (rank > 0)
        return boxes[np.where(same, scores[found], 0).argmax()]

    @staticmethod
    def _inside(boxes, video):
        """Which of `boxes` have their middle in the box `video`."""
        middle = (boxes[:, :2] + boxes[:, 2:]) / 2
        return ((middle >= video[:2]) & (middle <= video[2:])).all(axis=1)

    @staticmethod
    def _bbox_iou(a, boxes):
        """The overlap of box `a` with each of `boxes`."""
        inter = np.clip(np.minimum(a[2:], boxes[:, 2:]) - np.maximum(a[:2], boxes[:, :2]), 0, None).prod(axis=1)
        area = (a[2:] - a[:2]).prod() + (boxes[:, 2:] - boxes[:, :2]).prod(axis=1) - inter
        return inter / np.maximum(area, 1e-12)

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

    def _fit_body(self, bgr, box, camera):
        """InstantHMR's _estimate_fit of the person in `box`, filmed by the camera of the picture whose box is `camera`; both are
        in pixels of `bgr`, which may show a part of that picture or more than it."""
        size, principal = camera[2:] - camera[:2], (camera[:2] + camera[2:]) / 2
        focal = self._hmr.focal_px(size[1], size[0])
        centre, half = (box[:2] + box[2:]) / 2, (box[2:] - box[:2]) * self._gt_box / 2
        crop, cliff, square = self._hmr._crop(bgr, np.r_[centre - half, centre + half], self._hmr.scales[0], focal)
        cliff[:2] = np.arctan((centre - principal) / focal)
        return self._hmr._run_fit({
            'image': np.ascontiguousarray(crop[None, ..., ::-1]), 'cliff_cond': cliff[None],
            'crop_box': np.array([square], np.float32), 'cam': np.array([[focal, *principal]], np.float32)})

    def _find_person(self, bgr, st, t, region=WHOLE, video=WHOLE):
        """Whether the followed person is in `bgr`, the part `region` of the whole picture. st['person'] is {} at first and again
        once they are gone: `raw` is their last detected box and `bbox` the smoothed one, in fractions of the whole picture,
        `seen` the time of the last detection and `shown` the last picture with its region. Of several people the one who moves
        most is taken, by st['change'], how much each pixel of the whole picture changed; without it the largest."""
        person = st['person']
        size, origin = self._scale(bgr, region)
        if person and (t - person['seen'] > LOST_SECONDS or not self._inside(person['raw'][None], video)[0]):
            person.clear()
        shown, before = (tuple(region), self._shrink(bgr[..., 1]).astype(np.int16)), person.get('shown')
        if person:
            same = before[0] == shown[0] and before[1].shape == shown[1].shape
            moved = np.abs(shown[1] - before[1]) if same else np.ones(shown[1].shape)
            person['shown'] = shown
            if moved.mean() > CUT:
                # Another camera: whoever stands where the person stood is somebody new.
                person.clear()
                st['change'] = None  # of the camera before
            else:
                to_moved = np.tile(np.divide(moved.shape[::-1], bgr.shape[1::-1]), 2)

                def weigh(box):
                    x0, y0, x1, y1 = (box * to_moved).astype(int)
                    return moved[y0:y1 + 1, x0:x1 + 1].mean()
                raw = self._detect_person(bgr, person['raw'] * size - origin, video * size - origin, weigh)
        if not person:
            raw = self._detect_person(bgr, None, video * size - origin, lambda box: self._movement((box + origin) / size, st['change']))
        if raw is None:
            return False
        raw = (raw + origin) / size
        if not person or self._bbox_iou(person['bbox'], raw[None])[0] < 0.30:
            bbox = raw
        else:
            bbox = 0.45 * raw + 0.55 * person['bbox']
        person.update(raw=raw, bbox=bbox, seen=t, shown=shown)
        return True

    def _shrink(self, gray):
        """`gray` with its longer side at most MOTION_SIDE."""
        h, w = gray.shape[:2]
        if max(h, w) <= MOTION_SIDE:
            return gray
        k = MOTION_SIDE / max(h, w)
        return self._cv2.resize(gray, (max(1, round(w * k)), max(1, round(h * k))), interpolation=self._cv2.INTER_AREA)

    @staticmethod
    def _movement(box, change):
        """How much moved in `box`, in fractions, by `change` as _find_video gives it; its area without one, which also
        sets apart those who stand still."""
        area = np.prod(box[2:] - box[:2])
        if change is None:
            return area
        h, w = change.shape
        x0, y0, x1, y1 = (box * [w, h, w, h]).astype(int)
        return area + change[y0:y1, x0:x1].sum(dtype=float)

    def _outdone(self, bgr, person, video, change):
        """Whether somebody else in the whole picture `bgr` moved over OUTDONE times as much as the followed person."""
        size, _ = self._scale(bgr, WHOLE)
        other = self._detect_person(bgr, None, video * size, lambda box: self._movement(box / size, change))
        return other is not None and self._movement(other / size, change) > OUTDONE * self._movement(person['raw'], change)

    @staticmethod
    def _scale(bgr, region):
        """(size, origin): a box in fractions of the whole picture is box * size - origin in pixels of `bgr`, its part `region`."""
        h, w = bgr.shape[:2]
        size = np.array([w / (region[2] - region[0]), h / (region[3] - region[1])] * 2)
        return size, np.array([region[0], region[1]] * 2) * size

    def _frame_joints(self, bgr, box, pose_filter, t, region=WHOLE, video=WHOLE):
        """(MHR-70 joints in RH Y-up metres, camera xy) of the person in `box`; `box`, `region` and `video` are in fractions of the
        whole picture, `bgr` is its part `region` and `video` the part that the camera filmed."""
        size, origin = self._scale(bgr, region)
        est = self._fit_body(bgr, box * size - origin, video * size - origin)
        params = pose_filter([box], est['mhr_params'], t)
        xyz = self._hmr.body.run(['joints_3d'], {'mhr_params': params, 'shape_params': est['shape_params']}, self._joints_only)[0][0]
        # InstantHMR MHR-70 uses camera space (y down, z away) -> convert to RH Y-up meters
        xyz_rh = np.asarray(xyz, dtype=np.float32).copy()
        xyz_rh[:, 1] *= -1.0
        xyz_rh[:, 2] *= -1.0
        cam_xy = np.array([float(est['cam_trans'][0][0]), -float(est['cam_trans'][0][1])], dtype=np.float32)
        return xyz_rh, cam_xy

    def _find_video(self, before, luma):
        """The box, in fractions, of the largest part that differs between two pictures of one window, and how much each pixel
        does; None without one. The page around a video is the same in both, to the last bit."""
        change = self._cv2.absdiff(before, luma)
        changed = (change > 1).astype(np.uint8)
        changed = self._cv2.morphologyEx(changed, self._cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
        n, _, stats, _ = self._cv2.connectedComponentsWithStats(changed)
        height, width = luma.shape
        parts = [s for s in stats[1:, :4].tolist() if s[2] >= VIDEO_SIDE * width and s[3] >= VIDEO_SIDE * height]
        if not parts:
            return None, None
        x, y, w, h = max(parts, key=lambda s: s[2] * s[3])
        return np.array([x / width, y / height, (x + w) / width, (y + h) / height]), change

    @staticmethod
    def _around(box, aspect, region):
        """`box` with room to move in, or `region` while that still fits: a picture of the same part tells the shell whether the
        window has changed. `aspect` is the whole picture's width / height."""
        unit = np.array([aspect, 1.0])
        margin = REGION_MARGIN * ((box[2:] - box[:2]) * unit).max() / unit
        wide, close = (np.clip(np.r_[box[:2] - m, box[2:] + m], 0, 1) for m in (margin, margin / 3))
        region = np.asarray(region)
        fits = (region[:2] <= close[:2]).all() and (region[2:] >= close[2:]).all()
        return region if fits and np.ptp(region.reshape(2, 2), axis=0).prod() < 1.6 * np.ptp(wide.reshape(2, 2), axis=0).prod() else wide

    def analyze(self, video_path, *, include_hands=True, include_face=True, max_seconds=15.0, fps=DEFAULT_FPS):
        # Without FAH the MHR-70 finger keypoints stand in for the hands
        use_hands = include_hands and self.hands_ready
        self._ensure_loaded()
        if use_hands and self._fah_model is None:
            self._fah_model, _ = load_fah(self.fah_dir, self.sam3d_dir, self.fah_repo, self.device_pref)
        t0 = time.perf_counter()
        pose_filter = self._pose_filter_cls('one-euro')
        self._face_tracker.reset()

        seq_xyz = []
        cam_trans_xy = []
        hand_frames = []
        face_frames = []
        st = {'person': {}, 'change': None}
        box = np.array(WHOLE)
        dt = 1.0 / max(1, fps)

        with closing(_decode_video_frames(video_path, target_fps=fps, max_seconds=max_seconds)) as frames:
            for i, bgr in enumerate(frames):
                if not self._find_person(bgr, st, i * dt) and st['person']:
                    kept = dict(st['person'])
                    st['person'].clear()  # each frame gets a pose, so whoever else is there is better than an empty place
                    if not self._find_person(bgr, st, i * dt):
                        st['person'].update(kept)
                box = st['person'].get('bbox', box)
                xyz_rh, cam_xy = self._frame_joints(bgr, box, pose_filter, i * dt)
                seq_xyz.append(xyz_rh)
                cam_trans_xy.append(cam_xy)

                if use_hands:
                    hand_frames.append(wrist_local_hands(self._fah_model(bgr)))

                if include_face:
                    face_frames.append(self._face_tracker.step_bgr(bgr, person_bbox=box * self._scale(bgr, WHOLE)[0], dt=dt, t=i * dt))

        F = len(seq_xyz)
        trans_smooth = self._gaussian_smooth_2d(np.asarray(cam_trans_xy, dtype=np.float32), passes=2)
        joints3d = np.stack(seq_xyz, axis=0)
        joints3d[:, :, 0] += trans_smooth[:, 0:1]
        joints3d[:, :, 1] += trans_smooth[:, 1:2]
        # Estimate L/R stance contact with hysteresis + morphological de-glitching
        contacts = np.zeros((F, 4), dtype=np.float32)
        min_foot_y = float(np.percentile(np.minimum(joints3d[:, 13, 1], joints3d[:, 14, 1]), 15))
        vl = np.linalg.norm(np.diff(joints3d[:, 13], axis=0, prepend=joints3d[:1, 13]), axis=-1) * fps
        vr = np.linalg.norm(np.diff(joints3d[:, 14], axis=0, prepend=joints3d[:1, 14]), axis=-1) * fps
        hips_y = joints3d[:, [9, 10], 1].mean(axis=1)  # feet above them are upside down
        cl = self._hysteresis_contacts(vl, joints3d[:, 13, 1], min_foot_y) * (joints3d[:, 13, 1] <= hips_y)
        cr = self._hysteresis_contacts(vr, joints3d[:, 14, 1], min_foot_y) * (joints3d[:, 14, 1] <= hips_y)
        contacts[:, 0] = cl
        contacts[:, 1] = cl
        contacts[:, 2] = cr
        contacts[:, 3] = cr

        return pack_sequence('mhr70', joints3d, contacts, fps, 'instant', t0, hands=stack_hands(hand_frames) if use_hands else None,
                             face_frames=face_frames if include_face else None)

    def _get_stream(self, stream_id, now_mono):
        streams = self._streams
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
                'person': {},
                'face': None,
                'video': None,
                'whole': None,
                'change': None,
                'doubt': None,  # where else a video was found at the last look
            }
            streams[stream_id] = st
        st['last_mono'] = now_mono
        return st

    def reset_stream(self, stream_id='default'):
        self._streams.pop(stream_id, None)

    def _look_for_video(self, st, bgr):
        """Takes a whole picture into st['video'], the box of the video in it, None until known."""
        luma = self._shrink(self._cv2.cvtColor(bgr, self._cv2.COLOR_BGR2YCrCb)[..., 0])
        t, before = st['whole'] or (None, None)
        if before is None or before.shape != luma.shape:
            st.update(video=None, change=None, doubt=None)
        elif st['t_sim'] - t < VIDEO_GAP:
            return
        else:
            found, change = self._find_video(before, luma)
            # A page may repaint a still picture once; a video that has moved is found there again at the next look.
            known = [box for box in (st['video'], st['doubt']) if box is not None]
            sure = found is not None and bool(known) and self._bbox_iou(found, np.array(known)).max() >= SAME_VIDEO
            st['doubt'] = None if sure else found
            if not sure:
                st['person'].pop('outdone', None)
            else:
                person, first = st['person'], st['video'] is None
                st.update(video=found, change=change)
                if person and first:
                    # Taken before it was known who moves: kept only when they are the one who moves most.
                    size, _ = self._scale(bgr, WHOLE)
                    mover = self._detect_person(bgr, None, found * size, lambda box: self._movement(box / size, change))
                    if mover is None or self._bbox_iou(person['raw'], mover[None] / size)[0] < FOLLOWED_IOU:
                        person.clear()
                elif person:
                    # Two checks in a row: a dancer may stand still for a moment, an onlooker taken by mistake stays still.
                    person['outdone'] = person.get('outdone', 0) + 1 if self._outdone(bgr, person, found, change) else 0
                    if person['outdone'] >= 2:
                        person.clear()
        st['whole'] = st['t_sim'], luma

    def step_frame(self, bgr, *, stream_id='default', include_hands=True, include_face=True, dt=1.0 / 24.0, region=WHOLE):
        """`bgr` is the part `region` of the window's whole picture, and the answer's `region` the part to send next."""
        del include_hands  # live frames stay without FAH: it would cost more than the body model per frame
        self._ensure_loaded()
        t0 = time.perf_counter()
        st = self._get_stream(stream_id or 'default', t0)
        st['t_sim'] += dt
        t, person = st['t_sim'], st['person']
        if tuple(region) == WHOLE:
            self._look_for_video(st, bgr)
        video = np.array(WHOLE) if st['video'] is None else st['video']
        found = self._find_person(bgr, st, t, region, video)
        aspect = bgr.shape[1] / (region[2] - region[0]) / (bgr.shape[0] / (region[3] - region[1]))
        if st['video'] is None or st['doubt'] is not None or t - st['whole'][0] >= VIDEO_CHECK:
            wanted = WHOLE
        else:
            wanted = self._around(person['bbox'], aspect, region) if found else video
        answer = {'ok': True, 'engine': 'instant', 'format': 'mhr70', 'detected_person': found, 'detected_face': False,
                  'region': [round(float(v), 5) for v in wanted]}
        if not found:
            return {**answer, 'analyze_ms': round((time.perf_counter() - t0) * 1000.0, 2)}
        new_person = 'pose_filter' not in person
        if new_person:
            person.update(pose_filter=self._pose_filter_cls('one-euro'), contact_l=False, contact_r=False, hold_l=0, hold_r=0)
            if st['face'] is not None:
                st['face'].reset()
        face = None
        if include_face:
            if st['face'] is None:
                st['face'] = HeadRoiFaceTracker(self.face_task_path)
            size, origin = self._scale(bgr, region)
            face = self._face_pool.submit(st['face'].step_bgr, bgr, person_bbox=person['bbox'] * size - origin, dt=dt, t=t)

        xyz_rh, cam_xy = self._frame_joints(bgr, person['bbox'], person['pose_filter'], t, region, video)
        xyz_rh[:, :2] += cam_xy

        # Causal hysteresis contact detector
        ankles = xyz_rh[[13, 14]]
        min_y = float(ankles[:, 1].min())
        hips_y = xyz_rh[[9, 10], 1].mean()
        if new_person:
            person.update(floor_y=min_y, ankles=ankles, ankles_t=t - dt)
        elif min_y < person['floor_y']:
            person['floor_y'] = 0.35 * min_y + 0.65 * person['floor_y']
        else:
            person['floor_y'] = 0.03 * min_y + 0.97 * person['floor_y']
        speeds = np.linalg.norm(ankles - person['ankles'], axis=1) / (t - person['ankles_t'])
        person.update(ankles=ankles, ankles_t=t)

        for key_c, key_h, v, y in (
            ('contact_l', 'hold_l', speeds[0], ankles[0, 1]),
            ('contact_r', 'hold_r', speeds[1], ankles[1, 1]),
        ):
            if y > hips_y:  # upside down
                person.update({key_c: False, key_h: 0})
                continue
            active = person[key_c]
            hold = person[key_h]
            if hold > 0:
                person[key_h] = hold - 1
            else:
                if active and (v > 0.45 or y > person['floor_y'] + 0.18):
                    person[key_c] = False
                    person[key_h] = 2
                elif (not active) and v < 0.26 and y <= person['floor_y'] + 0.12:
                    person[key_c] = True
                    person[key_h] = 2
        cl = 1.0 if person['contact_l'] else 0.0
        cr = 1.0 if person['contact_r'] else 0.0

        face_row = face.result() if face else {}
        return {
            **answer,
            'new_person': new_person,
            'joints3d': np.round(xyz_rh, 4).tolist(),
            'foot_contacts': [cl, cl, cr, cr],
            'face_semantic': face_row.get('semantic') or {},
            'detected_face': bool(face_row.get('detected', False)),
            'analyze_ms': round((time.perf_counter() - t0) * 1000.0, 2),
        }
