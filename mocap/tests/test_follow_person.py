"""Which person live frames follow when several are in the picture, with a fake detector instead of the real models."""
import io
from pathlib import Path
import sys
import types
import unittest
import unittest.mock

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap.backend_instant import InstantHmrBackend  # noqa: E402

SIZE = 416
DANCER = (100, 100, 60, 140)  # centre x, centre y, width, height
MIRROR = (300, 110, 50, 120)


def _backend():
    """A backend whose detector sees `be.scene`, a list of (box, score), and which records the box each pose is fitted in."""
    be = InstantHmrBackend(weights_dir=ROOT / 'none')
    be.scene, be.fitted, be.video = [], [], {}

    def detect(names, feeds):
        pred = np.zeros((1, 8, 85), np.float32)
        for row, ((x, y, w, h), score) in zip(pred[0], be.scene):
            row[:6] = [x, y, np.log(w), np.log(h), 1.0, score]
        return [pred]

    def fit(bgr, box, camera):
        be.fitted.append(box)
        return {'joints_2d': np.full((1, 70, 2), (box[:2] + box[2:]) / 2), 'mhr_params': np.zeros((1, 204)), 'shape_params': np.zeros((1, 4)), 'cam_trans': np.zeros((1, 3))}
    be._det = types.SimpleNamespace(get_inputs=lambda: [types.SimpleNamespace(name='images')], run=detect)
    be._det_size, be._grid, be._strides = SIZE, np.zeros((8, 2)), np.ones((8, 1))
    be._cv2 = types.SimpleNamespace(resize=lambda img, size, interpolation=None: np.zeros((size[1], size[0]) + img.shape[2:]),
                                    INTER_AREA=None)
    be._hmr = types.SimpleNamespace(focal_px=lambda h, w: 100.0, body=types.SimpleNamespace(
        run=lambda names, feeds, opts: [np.zeros((1, 70, 3), np.float32)]))
    be._fit_body = fit
    be._look_for_video = lambda st, bgr: st.update(be.video)
    be._joints_only = None
    be._loaded = True
    return be


class FollowPersonTests(unittest.TestCase):
    def setUp(self):
        backdrop = unittest.mock.patch('mocap.backend_instant.Backdrop', return_value=lambda bgr, region, box: None)
        backdrop.start()
        self.addCleanup(backdrop.stop)
        self.be = _backend()
        self.stream = self.be.new_stream()

    def step(self, bgr, **picture):
        found = self.be.find(self.stream, bgr, **picture)
        return dict(self.be.pose(self.stream, found, include_face=False), region=found['region'])

    def show(self, *people, seconds=1 / 30):
        """Plays the scene for `seconds`; returns the last answer and the centre of the last fitted box."""
        self.be.scene = people
        for _ in range(round(seconds * 30)):
            answer = self.step(np.zeros((SIZE, SIZE, 3), np.uint8), dt=1 / 30)
        x0, y0, x1, y1 = self.be.fitted[-1] if self.be.fitted else (0, 0, 0, 0)
        return answer, ((x0 + x1) / 2, (y0 + y1) / 2)

    def test_stays_with_the_person_when_another_scores_higher(self):
        self.show((DANCER, 0.9), (MIRROR, 0.5))
        _, centre = self.show((DANCER, 0.5), (MIRROR, 0.9))
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)

    def test_takes_another_person_only_after_the_followed_one_stays_away(self):
        self.show((DANCER, 0.9))
        answer, centre = self.show((MIRROR, 0.9), seconds=0.5)
        self.assertFalse(answer['detected_person'])
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)
        answer, centre = self.show((MIRROR, 0.9), seconds=1)
        self.assertTrue(answer['detected_person'])
        np.testing.assert_allclose(centre, MIRROR[:2], atol=1)

    def clip(self, *scenes, joints=None):
        """Analyses a clip whose frames show `scenes`; returns its npz."""
        def frames(path, max_seconds):
            for scene in scenes:
                self.be.scene = scene
                yield np.zeros((SIZE, SIZE, 3), np.uint8)
        if joints is not None:
            self.be._hmr.body.run = lambda names, feeds, opts: [joints]
        with unittest.mock.patch('mocap.backend_instant._decode_video_frames', frames):
            res = self.be.analyze('clip.mp4', max_seconds=15.0)
        return np.load(io.BytesIO(res), allow_pickle=False)

    def test_feet_above_the_hips_in_a_clip_touch_no_floor(self):
        for ankles_y, contact in ((0.8, 1.0), (-0.8, 0.0)):  # camera space: y down
            joints = np.zeros((1, 70, 3), np.float32)
            joints[0, 13:21, 1] = ankles_y
            npz = self.clip(*[((DANCER, 0.9),)] * 8, joints=joints)
            np.testing.assert_array_equal(npz['foot_contacts'], np.full((8, 4), contact))

    def test_a_clip_with_nobody_in_it_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'no_person'):
            self.clip(*[()] * 8)

    def test_a_clip_stays_with_the_person_whom_the_detector_misses_for_a_moment(self):
        here, away = ((DANCER, 0.9), (MIRROR, 0.6)), ((MIRROR, 0.6),)
        npz = self.clip((), *[here] * 5, *[away] * 5, *[here] * 5)
        self.assertEqual(len(npz['joints3d']), 16)  # one pose for each frame, also for the first, which shows nobody
        self.assertEqual(len(self.be.fitted), 15)
        for box in self.be.fitted:
            self.assertLess(abs((box[0] + box[2]) / 2 - DANCER[0]), 20)

    def test_nobody_in_the_picture_gives_no_joints(self):
        answer, _ = self.show()
        self.assertFalse(answer['detected_person'])
        self.assertNotIn('joints3d', answer)
        self.assertEqual(self.be.fitted, [])

    def test_the_part_asked_for_next_holds_the_person_and_answers_for_the_whole_picture(self):
        self.be.video = {'video': np.array([0.0, 0.0, 1.0, 1.0]), 'whole': (0.0, None)}
        answer, _ = self.show((DANCER, 0.9))
        x0, y0, x1, y1 = region = answer['region']
        self.assertTrue(0 < x0 < 70 / SIZE and 130 / SIZE < x1 < 1 and y0 < 30 / SIZE and 170 / SIZE < y1 < 1, region)
        # That part, sent twice as large: the person is in the same place of the whole picture.
        bgr = np.zeros((round((y1 - y0) * SIZE * 2), round((x1 - x0) * SIZE * 2), 3), np.uint8)
        k = 2 * SIZE / max(bgr.shape)
        self.be.scene = [(((DANCER[0] - x0 * SIZE) * k, (DANCER[1] - y0 * SIZE) * k, DANCER[2] * k, DANCER[3] * k), 0.9)]
        self.be._det_size = SIZE
        again = self.step(bgr, dt=1 / 30, region=region)
        np.testing.assert_allclose(again['region'], region, atol=0.01)


if __name__ == '__main__':
    unittest.main()
