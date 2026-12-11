"""Head-ROI cropper, MediaPipe FaceLandmarker iris-gaze tracker, and Real-to-Anime facial mapper."""
import json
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
    """Convert raw ARKit blendshapes + gaze into smooth semantic anime channels & optional control weights."""

    def __init__(self, face_controls_path=None):
        self.controls = set()
        self.poses = {}
        self.vowels = {}
        if face_controls_path is not None and Path(face_controls_path).is_file():
            doc = json.loads(Path(face_controls_path).read_text(encoding='utf-8'))
            self.controls = {c['name'] for c in doc.get('controls', []) if c.get('bones')}
            self.poses = {p['name']: p['weights'] for p in doc.get('poses', [])}
            groups = {g['label']: g for g in doc.get('lipsync_groups', [])}
            self.vowels = groups.get('normal', next(iter(groups.values()), {})).get('vowels', {})
        self.prev_weights = {}
        self.prev_gaze = np.zeros(2, dtype=float)
        self.prev_semantic = {}
        self.auto_blink_phase = 0.0

    def _add_pose(self, out, pose_name, scale, prefix=None):
        if scale <= 1e-4 or pose_name not in self.poses:
            return
        for item in self.poses[pose_name]:
            ctrl = item['control']
            if prefix is not None and not ctrl.startswith(prefix):
                continue
            if ctrl in self.controls:
                out[ctrl] = out.get(ctrl, 0.0) + float(item['weight']) * scale

    def step(self, bs, gaze_xy, dt):
        """Return (semantic_dict, direct_controls_dict)."""
        alpha = 1.0 - math.exp(-max(dt, 1e-3) * 18.0)
        out = {}

        if bs is None:
            self.auto_blink_phase = (self.auto_blink_phase + max(dt, 1e-3)) % 3.8
            blink = max(0.0, 1.0 - abs(self.auto_blink_phase - 0.12) / 0.12) if self.auto_blink_phase < 0.24 else 0.0
            semantic = {
                'gaze_x': 0.0, 'gaze_y': 0.0,
                'blink_l': blink, 'blink_r': blink,
                'vowel_a': 0.0, 'vowel_o': 0.0, 'vowel_u': 0.0, 'vowel_i': 0.0, 'vowel_e': 0.0,
                'happy': 0.0, 'surprised': 0.0, 'angry': 0.0, 'sad': 0.0, 'relax': 0.35,
            }
            self._add_pose(out, 'data_facialmorph_emotion_relaxa', 0.35)
            for c in ('eye_thinkcloseeyes_a_L_ctrl', 'eye_thinkcloseeyes_a_R_ctrl'):
                if c in self.controls and blink > 0.0:
                    out[c] = blink
            return self._smooth_semantic(semantic, alpha * 0.5), self._smooth(out, alpha * 0.5)

        gx, gy = gaze_xy if gaze_xy is not None else (0.0, 0.0)
        gaze_vec = np.array([gx, gy], dtype=float)
        if np.linalg.norm(gaze_vec - self.prev_gaze) < 0.06:
            gaze_vec = self.prev_gaze
        else:
            self.prev_gaze = self.prev_gaze + (gaze_vec - self.prev_gaze) * min(1.0, alpha * 1.2)
            gaze_vec = self.prev_gaze
        gx = float(np.clip(gaze_vec[0], -1.0, 1.0))
        gy = float(np.clip(gaze_vec[1], -1.0, 1.0))

        for side in ('L', 'R'):
            if gx > 0.03 and f'eye_offset_r_{side}_ctrl' in self.controls:
                out[f'eye_offset_r_{side}_ctrl'] = gx
            elif gx < -0.03 and f'eye_offset_l_{side}_ctrl' in self.controls:
                out[f'eye_offset_l_{side}_ctrl'] = -gx
            if gy > 0.03 and f'eye_offset_u_{side}_ctrl' in self.controls:
                out[f'eye_offset_u_{side}_ctrl'] = gy
            elif gy < -0.03 and f'eye_offset_d_{side}_ctrl' in self.controls:
                out[f'eye_offset_d_{side}_ctrl'] = -gy

        blink_l = float(np.clip((bs.get('eyeBlinkLeft', 0.0) - 0.15) / 0.65, 0.0, 1.0))
        blink_r = float(np.clip((bs.get('eyeBlinkRight', 0.0) - 0.15) / 0.65, 0.0, 1.0))
        if 'eye_thinkcloseeyes_a_L_ctrl' in self.controls and blink_l > 0.02:
            out['eye_thinkcloseeyes_a_L_ctrl'] = blink_l
        if 'eye_thinkcloseeyes_a_R_ctrl' in self.controls and blink_r > 0.02:
            out['eye_thinkcloseeyes_a_R_ctrl'] = blink_r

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
        for v_name, v_w in vowel_scores.items():
            if v_name in self.vowels and v_w > 0.05:
                self._add_pose(out, self.vowels[v_name], float(np.clip(v_w, 0.0, 1.0)), prefix='mouth_')

        squint = 0.5 * (bs.get('eyeSquintLeft', 0.0) + bs.get('eyeSquintRight', 0.0))
        wide = 0.5 * (bs.get('eyeWideLeft', 0.0) + bs.get('eyeWideRight', 0.0))
        brow_up = max(bs.get('browInnerUp', 0.0), 0.5 * (bs.get('browOuterUpLeft', 0.0) + bs.get('browOuterUpRight', 0.0)))
        brow_down = 0.5 * (bs.get('browDownLeft', 0.0) + bs.get('browDownRight', 0.0))
        frown = 0.5 * (bs.get('mouthFrownLeft', 0.0) + bs.get('mouthFrownRight', 0.0))

        happy_w = float(np.clip(0.75 * smile + 0.35 * squint - 0.3 * brow_down, 0.0, 1.0))
        surprised_w = float(np.clip(0.65 * wide + 0.45 * brow_up - 0.3 * brow_down, 0.0, 1.0))
        angry_w = float(np.clip(0.75 * brow_down - 0.3 * smile, 0.0, 1.0))
        sad_w = float(np.clip(0.55 * bs.get('browInnerUp', 0.0) + 0.45 * frown - 0.4 * smile, 0.0, 1.0))

        if happy_w > 0.55:
            self._add_pose(out, 'data_facialmorph_emotion_happyl', happy_w, prefix='eye_')
            self._add_pose(out, 'data_facialmorph_emotion_happyl', happy_w, prefix='brow_')
        elif happy_w > 0.20:
            self._add_pose(out, 'data_facialmorph_emotion_happym', happy_w, prefix='eye_')
            self._add_pose(out, 'data_facialmorph_emotion_happym', happy_w, prefix='brow_')
        if surprised_w > 0.25:
            self._add_pose(out, 'data_facialmorph_emotion_surprisedsa', surprised_w, prefix='eye_')
            self._add_pose(out, 'data_facialmorph_emotion_surprisedsa', surprised_w, prefix='brow_')
        if angry_w > 0.25:
            self._add_pose(out, 'data_facialmorph_emotion_angrym', angry_w, prefix='eye_')
            self._add_pose(out, 'data_facialmorph_emotion_angrym', angry_w, prefix='brow_')
        if sad_w > 0.25:
            self._add_pose(out, 'data_facialmorph_emotion_sads', sad_w, prefix='eye_')
            self._add_pose(out, 'data_facialmorph_emotion_sads', sad_w, prefix='brow_')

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
        return self._smooth_semantic(semantic, alpha), self._smooth(out, alpha)

    def _smooth(self, target, alpha):
        keys = set(self.prev_weights) | set(target)
        smoothed = {}
        for k in keys:
            val = float(np.clip(self.prev_weights.get(k, 0.0) * (1.0 - alpha) + target.get(k, 0.0) * alpha, 0.0, 1.0))
            if val > 1e-3:
                smoothed[k] = round(val, 4)
        self.prev_weights = smoothed
        return smoothed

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

    def __init__(self, face_task_path=None, face_controls_path=None):
        self.landmarker = None
        self.mp = None
        self.cv2 = None
        self.mapper = RealToAnimeFacialMapper(face_controls_path)
        self.last_box = None
        if face_task_path is not None and Path(face_task_path).is_file():
            try:
                import cv2
                import mediapipe as mp
                from mediapipe.tasks import python as mp_python
                from mediapipe.tasks.python import vision as mp_vision
            except ImportError as exc:
                print(f'mocap: no face tracking: {exc}', file=sys.stderr, flush=True)
                return
            opts = mp_vision.FaceLandmarkerOptions(
                base_options=mp_python.BaseOptions(model_asset_path=str(face_task_path)),
                output_face_blendshapes=True,
                output_facial_transformation_matrixes=False,
                num_faces=1,
            )
            self.landmarker = mp_vision.FaceLandmarker.create_from_options(opts)
            self.mp = mp
            self.cv2 = cv2

    @property
    def ready(self):
        return self.landmarker is not None

    def reset(self):
        self.last_box = None
        self.mapper.prev_weights = {}
        self.mapper.prev_gaze = np.zeros(2, dtype=float)
        self.mapper.prev_semantic = {}

    def step_bgr(self, bgr, person_bbox=None, dt=1.0 / 30.0, t=0.0):
        """Track one BGR frame -> {t, detected, semantic, controls}."""
        if self.landmarker is None or self.cv2 is None or self.mp is None:
            sem, ctrl = self.mapper.step(None, None, dt)
            return {'t': round(float(t), 4), 'detected': False, 'semantic': sem, 'controls': ctrl}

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

        res = self.landmarker.detect(self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=roi))
        if res.face_landmarks and res.face_blendshapes:
            bs = {b.category_name: b.score for b in res.face_blendshapes[0]}
            gaze = extract_iris_gaze(res.face_landmarks[0], bs)
            sem, ctrl = self.mapper.step(bs, gaze, dt)
            return {'t': round(float(t), 4), 'detected': True, 'semantic': sem, 'controls': ctrl}

        sem, ctrl = self.mapper.step(None, None, dt)
        return {'t': round(float(t), 4), 'detected': False, 'semantic': sem, 'controls': ctrl}
