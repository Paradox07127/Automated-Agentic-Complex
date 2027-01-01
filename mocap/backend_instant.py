"""InstantHMR-Medium ONNX (CoreML / CUDA / CPU) + Head-ROI MediaPipe facial tracker backend."""
from collections import deque
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from itertools import chain, islice, pairwise
from pathlib import Path

import numpy as np

from .backdrop import Backdrop
from .face_mapper import FaceModel, HeadRoiFaceTracker
from .fit import INNER, TimedFit, with_outputs
from .ground import Ground, Steps
from .sequence import pack_sequence
from .smoothing import LimbSmoother, PoseSmoother, steady_whole

FPS = 30  # of every analyzed video
PERSON_SCORE = 0.30  # detector score that starts following somebody
FOLLOWED_SCORE = 0.05  # enough for the person already followed: upside down or blurred people score this low
FOLLOWED_IOU = 0.20
LOOK_EVERY = 0.08  # seconds between two runs of the detector while the joints show where the followed person is
SAME_IOU = 0.70  # the detector gives several boxes of one person, which overlap this much
OUTDONE = 4.0
CUT = 30.0  # mean change of a pixel, of 255, from one camera to another; dancing in front of one stays below 13
BOX_SECONDS = 0.056  # in which the followed person's box covers all but 1/e of the way to their last one
LOST_SECONDS = 0.5  # how long the followed person may be missing before somebody else is taken
REGION_MARGIN = 0.35  # of the person's longer side, left free around them in the next picture
VIDEO_GAP = 0.2  # seconds between two looks at the whole picture until they agree on where the video in it is
VIDEO_CHECK = 2.0  # and once it is
VIDEO_LOOKS = 10  # looks whose changes together show the video: its still parts are drawn anew only now and then
VIDEO_OFTEN = 0.4  # of those looks at which a part of the video has changed
VIDEO_SIDE = 0.10  # of the window's; what changes in a smaller part is no video but a cursor or a counter
REACHED = 0.25  # of a row or column of the video changes at least; beyond its edge a JPEG changes in spots
RECTANGLE = 0.90  # of the box of all that changes: such rows and columns fill it in a video, not where someone moves in front of a still background
VIDEO_SAME = 0.01  # of the window's sides: most that two looks at one video differ by
VIDEO_MOVED = 0.03  # of the window's sides, beyond the video: what changes there is not the video's edge
MOTION_SIDE = 480  # longer side, in pixels, of the pictures kept to find the video and who moves; body and face use the full one
PATCH = 8  # side, in pixels of those pictures, of the patches whose means tell a still picture from one that moves
STILL = 3.0  # most that a patch's mean, of 255, changes by the JPEG alone; a person moves it by far more
STILL_SECONDS = 0.1  # for which a picture stands before it is still: a video slower than the window's pictures repeats its own
AHEAD = 0.025  # seconds from a picture to the one that its pose waits for: the next one up to 40 of them a second, further on of a quicker video
SEEN_MARGIN = 0.015  # of the picture's sides
WHOLE = (0.0, 0.0, 1.0, 1.0)  # left, top, right and bottom, as fractions of the whole picture


def _decode_video_frames(video_path, max_seconds):
    """Yields the resized BGR frames one at a time, FPS a second, one that stays on screen as the same array again; close it to release
    the capture early."""
    import cv2

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise ValueError('unreadable_video')
    src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    if src_fps <= 1e-3 or not np.isfinite(src_fps):
        src_fps = float(FPS)
    max_frames = int(round(max_seconds * FPS))
    count, at, several = 0, 0.0, False
    try:
        ok, bgr = cap.read()
        while ok and count < max_frames:
            ok, after = cap.read()
            several = several or ok
            if not several:
                break
            told = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000 if ok else 0.0
            at = told if told > at else at + 1 / src_fps  # until when this frame shows; a file may not say
            # A frame on screen for longer is repeated for each target time. Some files round their times to the millisecond.
            while count < max_frames and count / FPS + 1e-3 < at:
                h, w = bgr.shape[:2]
                if max(h, w) > 960:
                    scale = 960.0 / max(h, w)
                    bgr = cv2.resize(bgr, (max(1, round(w * scale)), max(1, round(h * scale))))
                count += 1
                yield bgr
            bgr = after
    finally:
        cap.release()
    if count < 2:
        raise ValueError('video_too_short')


class InstantHmrBackend:
    """Real-time ONNX InstantHMR-Medium (CoreML / CUDA / CPU) + Head-ROI FaceLandmarker backend."""

    def __init__(self, *, weights_dir, instanthmr_dir=None, device='auto'):
        self.weights_dir = Path(weights_dir)
        self.device_pref = self.device = device
        self.onnx_path = self.weights_dir / 'instanthmr-medium-fit1.onnx'
        self.mhr_body_path = self.weights_dir / 'mhr-body.onnx'
        self.yolox_path = self.weights_dir / 'yolox_tiny.onnx'
        self.instanthmr_dir = instanthmr_dir
        self._loaded, self._loading = False, threading.Lock()
        self._face_model = FaceModel(self.weights_dir / 'face_landmarker.task')
        self._face_pool = ThreadPoolExecutor(1, 'mocap-face')
        self._mirror_pool = ThreadPoolExecutor(1, 'mocap-mirror')

    @property
    def weights_ready(self):
        return self.onnx_path.is_file() and self.mhr_body_path.is_file() and self.yolox_path.is_file()

    @property
    def face_ready(self):
        return self._face_model.ready

    def load(self):
        """Loads the models ahead of the first picture and runs the slow ones once, on the thread that calls fit()."""
        self._face_pool.submit(self._face_model.load)
        self._ensure_loaded()
        blank = np.zeros((MOTION_SIDE, MOTION_SIDE, 3), np.uint8)
        whole = np.array(WHOLE) * MOTION_SIDE
        self._detect_person(blank, None, whole, lambda box: 1.0)
        self._fit_views(blank, whole, whole, True)

    def _ensure_loaded(self):
        with self._loading:
            if not self._loaded:
                self._load()

    def _load(self):
        if not self.weights_ready:
            raise RuntimeError('instanthmr_weights_missing')
        import cv2
        import onnxruntime as ort

        if self.instanthmr_dir is not None:
            sys.path.insert(0, str(self.instanthmr_dir))
        from instanthmr import InstantHMR
        from instanthmr.inference import DETECTOR_TO_GT_BOX

        def options(threads, **sizes):
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = threads
            opts.inter_op_num_threads = 1
            opts.log_severity_level = 3
            opts.add_session_config_entry('session.intra_op.allow_spinning', '0')
            for name, size in sizes.items():
                opts.add_free_dimension_override_by_name(name, size)
            return opts

        avail = ort.get_available_providers()
        if self.device_pref in ('auto', 'coreml') and 'CoreMLExecutionProvider' in avail:
            cache_dir = self.weights_dir / 'coreml-cache'
            cache_dir.mkdir(parents=True, exist_ok=True)

            def core_ml(units):
                return [('CoreMLExecutionProvider', {'ModelFormat': 'MLProgram', 'MLComputeUnits': units, 'ModelCacheDirectory': str(cache_dir)}),
                        'CPUExecutionProvider']

            # The body network is cut into parts, and handing them to the Neural Engine and back costs more than it saves.
            providers, network_providers = core_ml('ALL'), core_ml('CPUAndGPU')
            self.device = 'coreml'
        elif self.device_pref in ('auto', 'cuda') and 'CUDAExecutionProvider' in avail:
            providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']
            network_providers = [('CUDAExecutionProvider', {'enable_cuda_graph': '1'}), 'CPUExecutionProvider']
            self.device = 'cuda'
        else:
            providers = network_providers = ['CPUExecutionProvider']
            self.device = 'cpu'

        self._det = ort.InferenceSession(str(self.yolox_path), options(2), providers=providers)
        self._det_size = int(self._det.get_inputs()[0].shape[-1])
        grid, strides = [], []
        for s in (8, 16, 32):
            yy, xx = np.mgrid[: self._det_size // s, : self._det_size // s]
            grid.append(np.stack((xx, yy), -1).reshape(-1, 2))
            strides.append(np.full((xx.size, 1), s))
        self._grid = np.concatenate(grid)
        self._strides = np.concatenate(strides)

        hmr = object.__new__(InstantHMR)
        # With CUDA the worker thread alone runs the network: a captured graph may not be run from several threads.
        network = with_outputs(self.onnx_path, INNER)
        hmr.network = ort.InferenceSession(network, options(2), providers=network_providers)
        # One session works on two pictures at once slower than two do.
        self._mirror_network = hmr.network if self.device == 'cuda' else ort.InferenceSession(network, options(2), providers=network_providers)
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
            for name in INNER:
                hmr._binding.bind_output(name, 'cuda', 0)

        hmr.body = ort.InferenceSession(str(self.mhr_body_path), options(4, batch=1), providers=['CPUExecutionProvider'])
        self._joints_only = ort.RunOptions()
        self._joints_only.only_execute_path_to_fetches = True
        self._hmr = hmr
        self._cv2 = cv2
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

    def _fit_body(self, network, bgr, box, camera):
        """InstantHMR's _estimate_fit of the person in `box`, filmed by the camera of the picture whose box is `camera`; both are
        in pixels of `bgr`, which may show a part of that picture or more than it."""
        size, principal = camera[2:] - camera[:2], (camera[:2] + camera[2:]) / 2
        focal = self._hmr.focal_px(size[1], size[0])
        centre, half = (box[:2] + box[2:]) / 2, (box[2:] - box[:2]) * self._gt_box / 2
        crop, cliff, square = self._hmr._crop(bgr, np.r_[centre - half, centre + half], self._hmr.scales[0], focal)
        cliff[:2] = np.arctan((centre - principal) / focal)
        feeds = {'image': np.ascontiguousarray(crop[None, ..., ::-1]), 'cliff_cond': cliff[None],
                 'crop_box': np.array([square], np.float32), 'cam': np.array([[focal, *principal]], np.float32)}
        names, binding = ['mhr_params', 'shape_params', 'cam_trans', 'joints_2d', *INNER], self._hmr._binding
        if binding is None:
            return dict(zip(names, network.run(names, feeds)))
        for name, value in feeds.items():
            self._hmr._inputs[name].update_inplace(value)
        network.run_with_iobinding(binding)
        return dict(zip(names, (out.numpy() for out in binding.get_outputs())))

    def _fit_views(self, bgr, box, camera, both):
        """_fit_body of the picture and of its mirror image, with the joints of that where they are in the picture; None for it unless `both`."""
        def mirrored():
            view = self._fit_body(self._mirror_network, bgr[:, ::-1], *((b * [-1, 1, -1, 1] + [bgr.shape[1], 0] * 2)[[2, 1, 0, 3]] for b in (box, camera)))
            return dict(view, joints_2d=view['joints_2d'] * [-1, 1] + [bgr.shape[1], 0])
        if not both:
            return self._fit_body(self._hmr.network, bgr, box, camera), None
        if self.device == 'cuda':
            return self._fit_body(self._hmr.network, bgr, box, camera), mirrored()
        other = self._mirror_pool.submit(mirrored)  # Core ML works on two at once in little more time than on one
        return self._fit_body(self._hmr.network, bgr, box, camera), other.result()

    def _find_person(self, bgr, st, t, region=WHOLE, video=WHOLE):
        """Whether the followed person is in `bgr`, the part `region` of the whole picture. st['person'] is {} at first and again
        once they are gone: `raw` is their last box and `bbox` the smoothed one, in fractions of the whole picture, `at` the time
        of the picture `raw` is from, `smoothed` that of `bbox`, `seen` that of the last detection, `missed` whether the detector has
        failed since, and `shown` the last picture with its region. Of several people the one who moves most is taken, by st['change'], how much each pixel
        of the whole picture changed; without it the largest."""
        person = st['person']
        size, origin = self._scale(bgr, region)
        if person and (t - person['seen'] > LOST_SECONDS or not self._inside(person['raw'][None], video)[0]):
            person.clear()
        shown, before = (tuple(region), self._shrink(bgr[..., 1]).astype(np.int16)), person.get('shown')
        if person:
            same = before[0] == shown[0] and before[1].shape == shown[1].shape
            moved = np.abs(shown[1] - before[1]) if same else np.ones(shown[1].shape)
            person['shown'] = shown
            if (moved.mean() if same else self._shared_change(before, shown)) > CUT:
                # Another camera: whoever stands where the person stood is somebody new.
                person.clear()
                st['change'] = None  # of the camera before
            else:
                to_moved = np.tile(np.divide(moved.shape[::-1], bgr.shape[1::-1]), 2)

                def weigh(box):
                    x0, y0, x1, y1 = (box * to_moved).astype(int)
                    return moved[y0:y1 + 1, x0:x1 + 1].mean()
                near, at = self._near(st, video)
                # Somebody quick has left their last box, which only joints tell.
                if st['track'] and same and not person['missed'] and t - person['seen'] < LOOK_EVERY and self._bbox_iou(person['raw'], near[None])[0] >= SAME_IOU:
                    person.update(raw=near, bbox=self._smoothed(person, near, t), smoothed=t, at=at)
                    return True
                raw = self._detect_person(bgr, near * size - origin, video * size - origin, weigh)
        if not person:
            raw = self._detect_person(bgr, None, video * size - origin, lambda box: self._movement((box + origin) / size, st['change']))
        if raw is None:
            if person:
                person['missed'] = True
            return False
        raw = (raw + origin) / size
        person.update(raw=raw, bbox=self._smoothed(person, raw, t) if person else raw, smoothed=t, at=t, seen=t, missed=False, shown=shown)
        return True

    def _shared_change(self, *pictures):
        """The mean change of a pixel between two pictures (region, luma), in the part of the window that both show."""
        regions = np.array([region for region, _ in pictures])
        shared, looks = np.r_[regions[:, :2].max(axis=0), regions[:, 2:].min(axis=0)], []
        for region, (_, luma) in zip(regions, pictures):
            size = np.tile(luma.shape[::-1], 2) / np.tile(region[2:] - region[:2], 2)
            x0, y0, x1, y1 = ((shared - np.tile(region[:2], 2)) * size).round().astype(int)
            if x1 <= x0 or y1 <= y0:
                return 0.0
            looks.append(self._cv2.resize(luma[y0:y1, x0:x1].astype(np.float32), (64, 64), interpolation=self._cv2.INTER_AREA))
        return np.abs(looks[0] - looks[1]).mean()

    def _smoothed(self, person, raw, t):
        if self._bbox_iou(person['bbox'], raw[None])[0] < 0.30:
            return raw
        return raw + np.exp((person['smoothed'] - t) / BOX_SECONDS) * (person['bbox'] - raw)

    @staticmethod
    def _near(st, video):
        """(the followed person's box, the time of the picture it is from) by the joints fitted since their last box, else that box."""
        person, track = st['person'], st['track']
        # Joints that led the detector to nobody may be wrong.
        if track is None or track['t'] <= person['at'] or person['missed']:
            return person['raw'], person['at']
        return np.clip(track['joints'] + track['around'], np.tile(video[:2], 2), np.tile(video[2:], 2)), track['t']

    def _shrink(self, gray):
        """`gray` with its longer side at most MOTION_SIDE."""
        h, w = gray.shape[:2]
        if max(h, w) <= MOTION_SIDE:
            return gray
        k = MOTION_SIDE / max(h, w)
        return self._cv2.resize(gray, (max(1, round(w * k)), max(1, round(h * k))), interpolation=self._cv2.INTER_AREA)

    @staticmethod
    def _movement(box, change):
        """How much moved in `box`, in fractions, by `change` since the look before; its area without one, which also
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

    def _frame_pose(self, bgr, box, timed, t, region=WHOLE, video=WHOLE):
        """((MHR parameters, shape), where the 70 joints are, which of them are in the picture) of the person in `box` at t seconds, by
        their TimedFit; `box`, `region`, `video` and the joints' places are in fractions of the whole picture, `bgr` is its part `region`
        and `video` the part that the camera filmed."""
        size, origin = self._scale(bgr, region)
        views = self._fit_views(bgr, box * size - origin, video * size - origin, timed.wants_mirror(t))
        params, shape, flat = timed(t, *(view and dict(view, joints_2d=(view['joints_2d'] + origin[:2]) / size[:2]) for view in views))
        shown = np.r_[np.maximum(video[:2], region[:2]), np.minimum(video[2:], region[2:])]
        # A joint guessed beyond the edge lies just within it at times.
        inner = SEEN_MARGIN * (shown[2:] - shown[:2])
        seen = ((flat >= shown[:2] + inner) & (flat <= shown[2:] - inner)).all(axis=1)
        return (params, shape), flat, seen

    def _joints(self, params, shape):
        """The MHR-70 joints in RH Y-up metres, in the camera's axes."""
        xyz = self._hmr.body.run(['joints_3d'], {'mhr_params': params[None], 'shape_params': shape[None]}, self._joints_only)[0][0]
        # InstantHMR MHR-70 uses camera space (y down, z away)
        return xyz * [1.0, -1.0, -1.0]

    def _find_video(self, moved):
        """(the box, in fractions, of the largest part of the window in which `moved` is set, whether it has the shape of a video);
        (None, False) without one. The page around a video is the same in every picture, to the last bit."""
        moved = self._cv2.morphologyEx(moved.astype(np.uint8), self._cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
        n, parts, stats, _ = self._cv2.connectedComponentsWithStats(moved)
        height, width = moved.shape
        large = [k for k in range(1, n) if stats[k][2] >= VIDEO_SIDE * width and stats[k][3] >= VIDEO_SIDE * height]
        if not large:
            return None, False
        k = max(large, key=lambda k: stats[k][2] * stats[k][3])
        x, y, w, h = stats[k][:4]
        part, (top, bottom), (left, right) = parts[y:y + h, x:x + w] == k, (0, h), (0, w)
        rows = np.flatnonzero(part.mean(axis=1) >= REACHED)
        if len(rows):
            top, bottom = rows[0], rows[-1] + 1
        columns = np.flatnonzero(part[top:bottom].mean(axis=0) >= REACHED)
        if len(columns):
            left, right = columns[0], columns[-1] + 1
        box = np.array([(x + left) / width, (y + top) / height, (x + right) / width, (y + bottom) / height])
        return box, (bottom - top) * (right - left) >= RECTANGLE * w * h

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

    def analyze(self, video_path, *, max_seconds):
        self._ensure_loaded()
        # The poses, apart for each person followed, the frames at which that is somebody else, and for each frame whether somebody is followed.
        parts, cuts, filled = [], [], []
        st = {'person': {}, 'change': None, 'track': None}
        backdrop = Backdrop()
        fps, dt = FPS, 1.0 / FPS

        with closing(_decode_video_frames(video_path, max_seconds)) as frames:
            first = list(islice(frames, FPS))
            lumas = [self._shrink(bgr[..., 1]).astype(np.int16) for bgr in first]
            shown = None
            for i, bgr in enumerate(chain(first, frames)):
                new, shown = bgr is not shown, bgr
                if new:
                    if not st['person'] and not parts:
                        # What moved before anybody came, a title for one, tells nothing of them.
                        st['change'] = sum(np.abs(b - a) for a, b in pairwise(lumas[i:])) if i + 1 < len(lumas) else None
                    found = self._find_person(bgr, st, i * dt)
                elif found:
                    st['person']['seen'] = i * dt
                person = st['person']
                filled.append(bool(person))
                if not person:
                    continue
                if not new:
                    parts[-1].append((*parts[-1][-1][:4], False))
                    continue
                if 'known' not in person:
                    person['known'] = True
                    st['change'] = None
                    if parts:
                        cuts.append(i)
                    parts.append([])
                    timed = TimedFit()
                if found:  # else the pose before stays
                    pose, flat, seen = self._frame_pose(bgr, person['bbox'], timed, i * dt)
                    flat = flat * [bgr.shape[1] / bgr.shape[0], 1]
                parts[-1].append((pose, flat, seen, backdrop(bgr, WHOLE, person['bbox']) if found else None, True))
        if not parts:
            raise ValueError('no_person')

        joints3d, contacts = [], []
        for part in parts:
            limbs = LimbSmoother()
            poses = steady_whole([(pose[0], self._joints(*pose)) for pose, *_ in part], dt)
            steady = [(limbs(joints, seen, dt), seen) for joints, (_, _, seen, *_) in zip(poses, part)]
            first = Ground()
            for frame in steady:
                first(*frame, dt)
            ground, steps, since = Ground(first.up), Steps(), 0.0
            for (joints, seen), (_, flat, _, camera, new) in zip(steady, part):
                since += dt
                if new:  # a picture shown again tells no speed
                    speed, since = steps(flat, joints, camera, since), 0.0
                joints, down = ground(joints, seen, dt, speed)
                joints3d.append(joints)
                contacts.append([down[0], down[0], down[1], down[1]])
        # A frame without anybody repeats the pose before it, and those at the start the first one.
        at = np.maximum(np.cumsum(filled) - 1, 0)
        return pack_sequence(np.stack(joints3d)[at], np.array(contacts, np.float32)[at], fps, cuts)

    @staticmethod
    def new_stream():
        """The tracking state of one live stream, for find, fit and pose."""
        return {
            't_sim': 0.0,
            'person': {},
            'track': None,  # the box of the joints last fitted, in fractions, their time and what the detector's box adds to it
            'body': None,  # of the person whose pose was last asked for
            'waiting': deque(),  # the frames whose pose waits for a picture AHEAD of them
            'face': None,
            'video': None,
            'whole': None,
            'change': None,
            'backdrop': Backdrop(),
            'moves': deque(maxlen=VIDEO_LOOKS),  # what changed at each look
            'doubt': False,  # whether something moved beyond the video at the last look
            'agreed': False,  # whether the last look left the video where it was
            'part': WHOLE,  # what was asked for when it was last not the whole for the video's sake
            'timed': None,  # the TimedFit of the followed person
            'fitted': None,  # the last _frame_pose
            'looks': {},  # how each part looked since the followed person last changed, by its region
            'looked': 0.0,  # when that was
            'still': False,  # whether the last picture kept the fit of one before
        }

    def _patches(self, bgr):
        """The mean of each PATCH by PATCH pixels of `bgr`, shrunk."""
        gray = self._shrink(bgr[..., 1]).astype(np.float32)
        return self._cv2.resize(gray, tuple(max(1, n // PATCH) for n in gray.shape[::-1]), interpolation=self._cv2.INTER_AREA)

    @staticmethod
    def _unchanged(st, patches, region):
        """Whether the followed person looks in the part `region`, by its _patches, as when they last changed."""
        before = st['looks'].get(tuple(region))
        if before is None:
            return st['still']  # what moves now shows in the part that was still, which comes next
        if before.shape != patches.shape:
            return False
        h, w = patches.shape
        region = np.asarray(region)
        box = (st['person']['bbox'] - np.tile(region[:2], 2)) / np.tile(region[2:] - region[:2], 2) * [w, h, w, h]
        x0, y0 = np.floor(box[:2]).astype(int).clip(0)
        x1, y1 = np.ceil(box[2:]).astype(int).clip(0)
        return np.abs(patches - before)[y0:y1, x0:x1].max(initial=0) < STILL

    def _look_for_video(self, st, bgr):
        """Takes a whole picture into st['video'], the box of the video in it, None until known."""
        luma = self._shrink(self._cv2.cvtColor(bgr, self._cv2.COLOR_BGR2YCrCb)[..., 0])
        t, before = st['whole'] or (None, None)
        if before is None or before.shape != luma.shape:
            st.update(video=None, change=None, moves=deque(maxlen=VIDEO_LOOKS), doubt=False, agreed=False)
        elif st['t_sim'] - t < VIDEO_GAP:
            return
        else:
            change = self._cv2.absdiff(before, luma)
            now, _ = self._find_video(change > 0)
            if now is not None:
                self._take_change(st, bgr, change, now)
            else:
                st['person'].pop('outdone', None)
        st['whole'] = st['t_sim'], luma

    def _take_change(self, st, bgr, change, now):
        """Takes in how much each pixel of the window changed since the look before, in the box `now` for the most part."""
        moves, known = st['moves'], st['video']
        beyond = known is not None and bool((now[:2] < known[:2] - VIDEO_MOVED).any() or (now[2:] > known[2:] + VIDEO_MOVED).any())
        if beyond and not st['doubt'] and ((now[:2] > known[:2] + VIDEO_MOVED).any() or (now[2:] < known[2:] - VIDEO_MOVED).any()):
            moves.clear()  # it is elsewhere now, not only larger than thought
        st.update(doubt=beyond, agreed=st['agreed'] and not beyond)
        moves.append(change > 0)
        # A page draws all of itself anew now and then.
        box, sure = self._find_video(np.sum(moves, axis=0) >= max(2, VIDEO_OFTEN * len(moves)))
        if sure:
            same = known is not None and np.abs(box - known).max() <= VIDEO_SAME
            st['agreed'] = same and not beyond  # the next look tells whether the video is larger now
            st['doubt'] = beyond = False
            if not same:
                st['video'] = box
        elif beyond and len(moves) > 1:
            st.update(video=None, doubt=False)
        person, first = st['person'], st['change'] is None
        if beyond:
            person.pop('outdone', None)
            return
        st['change'] = change
        video = np.array(WHOLE) if st['video'] is None else st['video']
        if person and first:
            # Taken before it was known who moves: kept only when they are the one who moves most.
            size, _ = self._scale(bgr, WHOLE)
            mover = self._detect_person(bgr, None, video * size, lambda box: self._movement(box / size, change))
            taken = self._detect_person(bgr, person['raw'] * size, video * size, lambda box: 1.0)  # where they are by now
            if mover is None or taken is None or self._bbox_iou(taken, mover[None])[0] < SAME_IOU:
                person.clear()
        elif person and self._outdone(bgr, person, video, change):
            # Only after a while: a dancer may stand still for a moment, an onlooker taken by mistake stays still.
            if st['t_sim'] - person.setdefault('outdone', st['t_sim']) >= VIDEO_CHECK:
                person.clear()
        else:
            person.pop('outdone', None)

    def find(self, st, bgr, *, dt, region=WHOLE):
        """Where the followed person is, for fit() to go on from; its `region` is the part to send next. `st` is the stream's
        new_stream(), `bgr` the part `region` of the window's whole picture. find(), fit() and pose() may each work on a picture
        of their own at the same time; each takes the pictures in their order."""
        self._ensure_loaded()
        st['t_sim'] += dt
        t, person = st['t_sim'], st['person']
        if tuple(region) == WHOLE:
            self._look_for_video(st, bgr)
        video = np.array(WHOLE) if st['video'] is None else st['video']
        patches = self._patches(bgr)
        if not person or person['missed'] or not self._inside(person['raw'][None], video)[0] or not self._unchanged(st, patches, region):
            st.update(looks={}, looked=t)
        st['looks'].setdefault(tuple(region), patches)
        # The network answers one picture otherwise with every encoding and every cut of it, so a still one keeps its fit.
        # The detector has to have seen them in it: what changed last may be that they left.
        st['still'] = still = t - st['looked'] >= STILL_SECONDS and person['seen'] >= st['looked']
        if still:
            person.update(smoothed=t, seen=t)
        found = still or self._find_person(bgr, st, t, region, video)
        aspect = bgr.shape[1] / (region[2] - region[0]) / (bgr.shape[0] / (region[3] - region[1]))
        if st['whole'] is None or t - st['whole'][0] >= (VIDEO_CHECK if st['agreed'] else VIDEO_GAP):
            wanted = WHOLE
        else:
            wanted = st['part'] = self._around(person['bbox'], aspect, st['part'] if still else region) if found else video
        new = found and 'known' not in person
        if new:
            person['known'] = True
        camera = st['backdrop'](bgr, region, person['bbox']) if found else None
        return dict(region=[round(float(v), 5) for v in wanted], bgr=bgr, part=region, video=video, t=t, dt=dt, new=new, still=still, camera=camera,
                    aspect=aspect, box=person['bbox'] if found else None, detected=person['raw'] if found and not still and person['seen'] == t else None)

    def fit(self, st, frame, *, include_face):
        """The body network's answer to one picture, from its find(), for pose() to go on from."""
        bgr, region, video, dt, box = (frame[k] for k in ('bgr', 'part', 'video', 'dt', 'box'))
        if box is None:
            return frame
        face = None
        if frame['new']:
            st['timed'] = TimedFit()
        if frame['new'] or not include_face:
            st['face'] = None  # what it remembers is of somebody else, or old
        if include_face:
            if st['face'] is None:
                st['face'] = HeadRoiFaceTracker(self._face_model)
            size, origin = self._scale(bgr, region)
            face = self._face_pool.submit(st['face'].step_bgr, bgr, person_bbox=box * size - origin, dt=dt)

        if not frame['still']:
            st['fitted'] = _, flat, _ = self._frame_pose(bgr, box, st['timed'], frame['t'], region, video)
            inside = np.clip(flat, video[:2], video[2:])
            joints = np.r_[inside.min(axis=0), inside.max(axis=0)]
            around = st['track']['around'] if frame['detected'] is None else frame['detected'] - joints
            st['track'] = dict(t=frame['t'], joints=joints, around=around)
        pose, flat, seen = st['fitted']
        return dict(frame, pose=pose, flat=flat, seen=seen, face=face)

    def pose(self, st, frame):
        """The answers that are ready with one picture, from its fit(), in the order of the pictures. A pose waits for the picture
        AHEAD of its own, which tells shaking from moving, unless one shows nobody or somebody else or its own is still; None in place of a picture ends the wait."""
        waiting, answers = st['waiting'], []

        def told(ahead):
            while len(waiting) > ahead:
                answers.append(self._pose_answer(st['body'], waiting.popleft()))
        if frame is None or frame['box'] is None:
            told(0)
            return answers if frame is None else [*answers, {'ok': True, 'detected_person': False, 'detected_face': False}]
        joints = self._joints(*frame['pose'])
        if frame['new']:
            told(0)
            st['body'] = dict(smoother=PoseSmoother(), limbs=LimbSmoother(), ground=Ground(), steps=Steps(), moves=[], at=frame['t'] - frame['dt'])
        body = st['body']
        body['smoother'].add(frame['t'], frame['pose'][0], joints)
        # The speed is an average over the pictures before, so that of this picture tells better which foot carries in the one that waits.
        since = frame['t'] - (waiting[-1]['t'] if waiting else body['at'])
        body['speed'] = body['steps'](frame['flat'] * [frame['aspect'], 1], joints, frame['camera'], since)
        body['moves'].append((body['speed'], since))
        waiting.append(frame)
        told(0 if frame['still'] else sum(frame['t'] - w['t'] < AHEAD for w in waiting))
        return answers

    @staticmethod
    def _pose_answer(body, frame):
        """The answer to the oldest picture that waits, `frame`."""
        t, flat, seen, face = (frame[k] for k in ('t', 'flat', 'seen', 'face'))
        since, body['at'] = t - body['at'], t
        joints = body['limbs'](body['smoother'].tell(), seen, since, still=frame['still'])
        joints, down = body['ground'](joints, seen, since, body['speed'], body['moves'])
        body['moves'] = []

        semantic = face.result() if face else None
        return {
            'ok': True,
            'detected_person': True,
            'new_person': frame['new'],
            'dt': since,
            'joints3d': np.round(joints, 4).tolist(),
            'foot_contacts': [float(down[k]) for k in (0, 0, 1, 1)],
            'joints2d': [[round(float(x), 4), round(float(y), 4), int(s)] for (x, y), s in zip(flat, seen)],
            'legs': round(body['ground'].legs, 2),
            'face_semantic': semantic or {},
            'detected_face': semantic is not None,
        }
