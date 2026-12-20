"""Head-ROI cropper, MediaPipe FaceLandmarker iris-gaze tracker, and Real-to-Anime facial mapper."""
import math
import sys
from pathlib import Path

import numpy as np

LEFT_EYE_CORNERS = (33, 133, 159, 145)


def extract_iris_gaze(landmarks, blendshapes):
    """Return normalized gaze (yaw_x in [-1, 1], pitch_y in [-1, 1]) combining iris geometry & ARKit eyeLook."""
    look_right = 0.5 * (blendshapes.get('eyeLookOutRight', 0.0) + blendshapes.get('eyeLookInLeft', 0.0))
    look_left = 0.5 * (blendshapes.get('eyeLookInRight', 0.0) + blendshapes.get('eyeLookOutLeft', 0.0))
    look_up = 0.5 * (blendshapes.get('eyeLookUpLeft', 0.0) + blendshapes.get('eyeLookUpRight', 0.0))
    look_down = 0.5 * (blendshapes.get('eyeLookDownLeft', 0.0) + blendshapes.get('eyeLookDownRight', 0.0))
    arkit_x = float(np.clip(look_right - look_left, -1.0, 1.0))
    arkit_y = float(np.clip(look_up - look_down, -1.0, 1.0))

    if landmarks is not None and len(landmarks) >= 478:
        li = landmarks[468]
        lo, l_in, lu, ld = (landmarks[i] for i in LEFT_EYE_CORNERS)
        lw = max(1e-5, abs(l_in.x - lo.x))
        lh = max(1e-5, abs(ld.y - lu.y))
        geom_x = float(np.clip(((li.x - 0.5 * (lo.x + l_in.x)) / (0.5 * lw)) * 1.4, -1.0, 1.0))
        geom_y = float(np.clip(((0.5 * (lu.y + ld.y) - li.y) / (0.5 * lh)) * 1.2, -1.0, 1.0))
        return 0.65 * arkit_x + 0.35 * geom_x, 0.70 * arkit_y + 0.30 * geom_y
    return arkit_x, arkit_y


class RealToAnimeFacialMapper:
    """Convert raw ARKit blendshapes + gaze into smooth semantic anime channels."""

    def __init__(self):
        self.prev_gaze = np.zeros(2, dtype=float)
        self.prev_semantic = {}
        self.auto_blink_phase = 0.0

    def step(self, bs, gaze_xy, dt):
        """Return the semantic dict."""
        alpha = 1.0 - math.exp(-max(dt, 1e-3) * 18.0)

        if bs is None:
            self.auto_blink_phase = (self.auto_blink_phase + max(dt, 1e-3)) % 3.8
            blink = max(0.0, 1.0 - abs(self.auto_blink_phase - 0.12) / 0.12) if self.auto_blink_phase < 0.24 else 0.0
            semantic = {
                'gaze_x': 0.0, 'gaze_y': 0.0,
                'blink_l': blink, 'blink_r': blink,
                'vowel_a': 0.0, 'vowel_o': 0.0, 'vowel_u': 0.0, 'vowel_i': 0.0, 'vowel_e': 0.0,
                'happy': 0.0, 'surprised': 0.0, 'angry': 0.0, 'sad': 0.0, 'relax': 0.35,
            }
            return self._smooth_semantic(semantic, alpha * 0.5)

        gx, gy = gaze_xy if gaze_xy is not None else (0.0, 0.0)
        gaze_vec = np.array([gx, gy], dtype=float)
        if np.linalg.norm(gaze_vec - self.prev_gaze) < 0.06:
            gaze_vec = self.prev_gaze
        else:
            self.prev_gaze = self.prev_gaze + (gaze_vec - self.prev_gaze) * min(1.0, alpha * 1.2)
            gaze_vec = self.prev_gaze
        gx = float(np.clip(gaze_vec[0], -1.0, 1.0))
        gy = float(np.clip(gaze_vec[1], -1.0, 1.0))

        blink_l = float(np.clip((bs.get('eyeBlinkLeft', 0.0) - 0.15) / 0.65, 0.0, 1.0))
        blink_r = float(np.clip((bs.get('eyeBlinkRight', 0.0) - 0.15) / 0.65, 0.0, 1.0))

        jaw = float(np.clip((bs.get('jawOpen', 0.0) - 0.06) / 0.55, 0.0, 1.0))
        smile = 0.5 * (bs.get('mouthSmileLeft', 0.0) + bs.get('mouthSmileRight', 0.0))
        pucker = bs.get('mouthPucker', 0.0)
        funnel = bs.get('mouthFunnel', 0.0)
        stretch = 0.5 * (bs.get('mouthStretchLeft', 0.0) + bs.get('mouthStretchRight', 0.0))

        vowel_scores = {
            'a': jaw * max(0.0, 1.0 - 0.6 * pucker - 0.5 * funnel),
            'o': max(funnel, jaw * pucker),
            'u': pucker * max(0.0, 1.0 - jaw),
            'i': smile * (1.0 - 0.7 * jaw) + 0.5 * stretch,
            'e': 0.6 * jaw * smile + 0.4 * stretch,
        }
        total_v = sum(vowel_scores.values())
        if total_v > 1.0:
            vowel_scores = {k: v / total_v for k, v in vowel_scores.items()}

        squint = 0.5 * (bs.get('eyeSquintLeft', 0.0) + bs.get('eyeSquintRight', 0.0))
        wide = 0.5 * (bs.get('eyeWideLeft', 0.0) + bs.get('eyeWideRight', 0.0))
        brow_up = max(bs.get('browInnerUp', 0.0), 0.5 * (bs.get('browOuterUpLeft', 0.0) + bs.get('browOuterUpRight', 0.0)))
        brow_down = 0.5 * (bs.get('browDownLeft', 0.0) + bs.get('browDownRight', 0.0))
        frown = 0.5 * (bs.get('mouthFrownLeft', 0.0) + bs.get('mouthFrownRight', 0.0))

        happy_w = float(np.clip(0.75 * smile + 0.35 * squint - 0.3 * brow_down, 0.0, 1.0))
        surprised_w = float(np.clip(0.65 * wide + 0.45 * brow_up - 0.3 * brow_down, 0.0, 1.0))
        angry_w = float(np.clip(0.75 * brow_down - 0.3 * smile, 0.0, 1.0))
        sad_w = float(np.clip(0.55 * bs.get('browInnerUp', 0.0) + 0.45 * frown - 0.4 * smile, 0.0, 1.0))

        semantic = {
            'gaze_x': gx, 'gaze_y': gy,
            'blink_l': blink_l, 'blink_r': blink_r,
            'vowel_a': float(np.clip(vowel_scores['a'], 0.0, 1.0)),
            'vowel_o': float(np.clip(vowel_scores['o'], 0.0, 1.0)),
            'vowel_u': float(np.clip(vowel_scores['u'], 0.0, 1.0)),
            'vowel_i': float(np.clip(vowel_scores['i'], 0.0, 1.0)),
            'vowel_e': float(np.clip(vowel_scores['e'], 0.0, 1.0)),
            'happy': happy_w, 'surprised': surprised_w, 'angry': angry_w, 'sad': sad_w, 'relax': 0.0,
        }
        return self._smooth_semantic(semantic, alpha)

    def _smooth_semantic(self, target, alpha):
        smoothed = {}
        for k, v in target.items():
            prev = self.prev_semantic.get(k, 0.0)
            val = prev * (1.0 - alpha) + v * alpha
            lo = -1.0 if k.startswith('gaze_') else 0.0
            smoothed[k] = round(float(np.clip(val, lo, 1.0)), 4)
        self.prev_semantic = smoothed
        return smoothed


class HeadRoiFaceTracker:
    """Crop head ROI from person bbox and run MediaPipe FaceLandmarker if available."""

    def __init__(self, face_task_path=None):
        self.landmarker = None
        self.mp = None
        self.cv2 = None
        self.mapper = RealToAnimeFacialMapper()
        self.last_box = None
        self._task = Path(face_task_path) if face_task_path is not None and Path(face_task_path).is_file() else None

    def _load(self):
        task, self._task = self._task, None
        try:
            import cv2
            import mediapipe as mp
            from mediapipe.tasks import python as mp_python
            from mediapipe.tasks.python import vision as mp_vision
            opts = mp_vision.FaceLandmarkerOptions(
                base_options=mp_python.BaseOptions(model_asset_path=str(task)),
                output_face_blendshapes=True,
                output_facial_transformation_matrixes=False,
                num_faces=1,
            )
            self.landmarker = mp_vision.FaceLandmarker.create_from_options(opts)
        except Exception as exc:
            print(f'mocap: no face tracking: {exc}', file=sys.stderr, flush=True)
            return
        self.mp = mp
        self.cv2 = cv2

    @property
    def ready(self):
        return self.landmarker is not None or self._task is not None

    def reset(self):
        self.last_box = None
        self.mapper.prev_gaze = np.zeros(2, dtype=float)
        self.mapper.prev_semantic = {}

    def step_bgr(self, bgr, person_bbox=None, dt=1.0 / 30.0, t=0.0):
        """Track one BGR frame -> {t, detected, semantic}."""
        if self._task is not None:
            self._load()
        res =self._detect(bgr, person_bbox) if self.landmarker is not None else None
        if res is not None and res.face_landmarks and res.face_blendshapes:
            bs = {b.category_name: b.score for b in res.face_blendshapes[0]}
            gaze = extract_iris_gaze(res.face_landmarks[0], bs)
            sem = self.mapper.step(bs, gaze, dt)
            return {'t': round(float(t), 4), 'detected': True, 'semantic': sem}

        sem = self.mapper.step(None, None, dt)
        return {'t': round(float(t), 4), 'detected': False, 'semantic': sem}

    def _detect(self, bgr, person_bbox):
        """FaceLandmarker result on the head ROI of person_bbox (the last ROI without one, the whole frame before any)."""
        rgb = bgr[..., ::-1]
        h, w = rgb.shape[:2]
        if person_bbox is not None:
            x0, y0, x1, y1 = [float(v) for v in person_bbox]
            bw, bh = max(8.0, x1 - x0), max(8.0, y1 - y0)
            side = max(bw * 0.65, bh * 0.36) * 1.25
            cx, cy = 0.5 * (x0 + x1), y0 + bh * 0.16
            hx0 = max(0, int(round(cx - side * 0.5)))
            hy0 = max(0, int(round(cy - side * 0.5)))
            hx1 = min(w, int(round(cx + side * 0.5)))
            hy1 = min(h, int(round(cy + side * 0.5)))
            if hx1 > hx0 + 8 and hy1 > hy0 + 8:
                self.last_box = (hx0, hy0, hx1, hy1)

        if self.last_box is None:
            roi = np.ascontiguousarray(rgb)
        else:
            x0, y0, x1, y1 = self.last_box
            roi = np.ascontiguousarray(rgb[y0:y1, x0:x1])

        rh, rw = roi.shape[:2]
        if max(rh, rw) < 256:
            s = 256.0 / max(1, max(rh, rw))
            roi = np.ascontiguousarray(
                self.cv2.resize(roi, (max(1, round(rw * s)), max(1, round(rh * s))), interpolation=self.cv2.INTER_CUBIC)
            )

        return self.landmarker.detect(self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=roi))
