"""Which person live frames follow when several are in the picture, with a fake detector instead of the real models."""
import io
import itertools
from pathlib import Path
import sys
import types
import unittest
import unittest.mock

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from mocap.backend_instant import WHOLE, InstantHmrBackend, _decode_video_frames  # noqa: E402

SIZE = 416
DANCER = (100, 100, 60, 140)  # centre x, centre y, width, height
MIRROR = (300, 110, 50, 120)
HEAD = (120, 390, 50, 50)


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
        return {'mhr_params': np.zeros((1, 4)), 'shape_params': np.zeros((1, 4)), 'cam_trans': np.zeros((1, 3))}
    be._det = types.SimpleNamespace(get_inputs=lambda: [types.SimpleNamespace(name='images')], run=detect)
    be._det_size, be._grid, be._strides = SIZE, np.zeros((8, 2)), np.ones((8, 1))
    be._cv2 = types.SimpleNamespace(resize=lambda img, size, interpolation=None: np.zeros((size[1], size[0]) + img.shape[2:]),
                                    INTER_AREA=None)
    be._hmr = types.SimpleNamespace(focal_px=lambda h, w: 100.0, body=types.SimpleNamespace(
        run=lambda names, feeds, opts: [np.zeros((1, 70, 3), np.float32)]))
    be._fit_body = fit
    be._look_for_video = lambda st, bgr: st.update(be.video)
    be._pose_filter_cls = lambda kind: (lambda boxes, params, t: params)
    be._loaded = True
    return be


class FollowPersonTests(unittest.TestCase):
    def setUp(self):
        self.be = _backend()

    def show(self, *people, seconds=1 / 30):
        """Plays the scene for `seconds`; returns the last answer and the centre of the last fitted box."""
        self.be.scene = people
        for _ in range(round(seconds * 30)):
            answer = self.be.step_frame(np.zeros((SIZE, SIZE, 3), np.uint8), include_face=False, dt=1 / 30)
        x0, y0, x1, y1 = self.be.fitted[-1] if self.be.fitted else (0, 0, 0, 0)
        return answer, ((x0 + x1) / 2, (y0 + y1) / 2)

    def test_starts_with_the_largest_person(self):
        _, centre = self.show((DANCER, 0.8), ((300, 60, 20, 50), 0.9))
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)

    def test_stays_with_the_person_when_another_scores_higher(self):
        self.show((DANCER, 0.9), (MIRROR, 0.5))
        _, centre = self.show((DANCER, 0.5), (MIRROR, 0.9))
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)

    def test_stays_with_a_hardly_recognised_person_upside_down(self):
        self.show((DANCER, 0.9), (HEAD, 0.5))
        answer, centre = self.show(((110, 120, 90, 100), 0.1), (HEAD, 0.6), seconds=3)
        self.assertTrue(answer['detected_person'])
        np.testing.assert_allclose(centre, (110, 120), atol=1)

    def test_stays_with_the_mover_who_passes_in_front_of_a_still_onlooker(self):
        self.show((DANCER, 0.9))
        onlooker = (135, 100, 60, 140)
        self.be.scene = ((DANCER, 0.2), (onlooker, 0.9))
        for i in range(4):
            picture = np.zeros((SIZE, SIZE, 3), np.uint8)
            picture[30:170, 70:104] = 90 * (i % 2)
            self.be.step_frame(picture, include_face=False, dt=1 / 30)
        x0, _, x1, _ = self.be.fitted[-1]
        self.assertAlmostEqual((x0 + x1) / 2, DANCER[0], delta=1)

    def test_takes_another_person_only_after_the_followed_one_stays_away(self):
        self.show((DANCER, 0.9))
        answer, centre = self.show((MIRROR, 0.9), seconds=0.5)
        self.assertFalse(answer['detected_person'])
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)
        answer, centre = self.show((MIRROR, 0.9), seconds=1)
        self.assertTrue(answer['detected_person'])
        np.testing.assert_allclose(centre, MIRROR[:2], atol=1)

    def test_takes_whoever_is_there_at_once_after_a_cut_to_another_camera(self):
        self.show((DANCER, 0.9))
        # A faint box where the dancer stood is no longer them.
        self.be.scene = (((105, 100, 60, 140), 0.08), (MIRROR, 0.9))
        answer = self.be.step_frame(np.full((SIZE, SIZE, 3), 120, np.uint8), include_face=False, dt=1 / 30)
        self.assertTrue(answer['detected_person'] and answer['new_person'])
        x0, _, x1, _ = self.be.fitted[-1]
        self.assertAlmostEqual((x0 + x1) / 2, MIRROR[0], delta=1)

    def test_a_box_wholly_below_the_picture_is_nobody(self):
        self.show((DANCER, 0.9))
        answer, _ = self.show(((300, 600, 40, 40), 0.06))
        self.assertFalse(answer['detected_person'])

    def test_of_one_person_s_boxes_one_whose_middle_is_outside_the_video_is_not_taken(self):
        self.be.scene = (((195, 100, 60, 140), 0.5), ((205, 100, 60, 140), 0.9))
        box = self.be._detect_person(np.zeros((SIZE, SIZE, 3), np.uint8), None, np.array([0, 0, 200, SIZE]), lambda b: 1.0)
        self.assertAlmostEqual((box[0] + box[2]) / 2, 195, delta=1)

    def test_the_video_is_found_beside_a_wider_banner_that_also_moves(self):
        banner, video = [0, 0, 1000, 60, 0], [400, 300, 200, 200, 0]
        for parts, expected in (([banner, video], [0.4, 0.375, 0.6, 0.625]), ([banner], None)):
            stats = np.array([[0, 0, 1000, 800, 0]] + parts)
            self.be._cv2 = types.SimpleNamespace(absdiff=lambda a, b: np.abs(a.astype(int) - b), MORPH_CLOSE=None,
                                                 morphologyEx=lambda img, op, k: img,
                                                 connectedComponentsWithStats=lambda img, s=stats: (len(s), None, s, None))
            box, _ = self.be._find_video(np.zeros((800, 1000), np.uint8), np.ones((800, 1000), np.uint8))
            if expected is None:
                self.assertIsNone(box)
            else:
                self.assertIsNotNone(box)
                np.testing.assert_allclose(box, expected)

    def test_finding_the_video_keeps_the_person_who_moves_in_it(self):
        self.be._cv2.COLOR_BGR2YCrCb = None
        self.be._cv2.cvtColor = lambda bgr, code: bgr
        self.be._look_for_video = types.MethodType(InstantHmrBackend._look_for_video, self.be)
        for mover, expected in ((DANCER, [0]), (MIRROR, None)):
            self.be.reset_stream()
            self.be.fitted.clear()
            x, y, w, h = mover
            change = np.zeros((SIZE, SIZE), np.uint8)
            change[y - h // 2:y + h // 2, x - w // 2:x + w // 2] = 50
            self.be._find_video = lambda before, now, c=change: (np.array(WHOLE), c)
            new = [self.show((DANCER, 0.9), (MIRROR, 0.9))[0]['new_person'] for _ in range(20)]
            firsts = [i for i, first in enumerate(new) if first]
            if expected is not None:
                self.assertEqual(firsts, expected)
            else:
                self.assertEqual(len(firsts), 2)
                x0, _, x1, _ = self.be.fitted[-1]
                self.assertAlmostEqual((x0 + x1) / 2, MIRROR[0], delta=1)

    def test_a_large_picture_keeps_small_motion_buffers_and_still_follows_the_mover(self):
        k, side = 3, 3 * SIZE
        self.be._cv2.COLOR_BGR2YCrCb, self.be._cv2.INTER_AREA = None, None
        self.be._cv2.cvtColor = lambda bgr, code: bgr
        self.be._cv2.resize = lambda img, size, interpolation=None: img[
            (np.arange(size[1]) * img.shape[0] // size[1])[:, None], np.arange(size[0]) * img.shape[1] // size[0]]
        self.be._look_for_video = types.MethodType(InstantHmrBackend._look_for_video, self.be)
        self.be._find_video = lambda before, now: (np.array(WHOLE), np.zeros(now.shape, np.uint8))
        # On the right, where the large picture's pixels lie outside the small one.
        dancer, onlooker = (300, 100, 60, 140), (335, 100, 60, 140)
        for i in range(6):
            self.be.scene = ((dancer, 0.9),) if i == 0 else ((onlooker, 0.9), (dancer, 0.2))
            picture = np.zeros((side, side, 3), np.uint8)
            picture[30 * k:170 * k, 270 * k:304 * k] = 90 * (i % 2)
            self.be.step_frame(picture, include_face=False, dt=1 / 30)
        st = self.be._streams['default']
        self.assertLessEqual(max(st['whole'][1].shape), 480)
        self.assertLessEqual(max(st['person']['shown'][1].shape), 480)
        x0, _, x1, _ = self.be.fitted[-1]
        self.assertAlmostEqual((x0 + x1) / 2, dancer[0] * k, delta=k)

    def test_a_clip_of_one_picture_is_too_short(self):
        for pictures, too_short in ((1, True), (2, False)):
            reads = iter([(True, np.zeros((8, 8, 3), np.uint8))] * pictures)
            capture = types.SimpleNamespace(isOpened=lambda: True, get=lambda prop: 10.0, release=lambda: None,
                                            read=lambda: next(reads, (False, None)))
            cv2 = types.SimpleNamespace(VideoCapture=lambda path: capture, CAP_PROP_FPS=5)
            with unittest.mock.patch.dict(sys.modules, {'cv2': cv2}):
                if too_short:
                    with self.assertRaisesRegex(ValueError, 'video_too_short'):
                        list(_decode_video_frames('clip.mp4'))
                else:
                    self.assertEqual(len(list(_decode_video_frames('clip.mp4'))), 6)

    def clip(self, *scenes, joints=None):
        """Analyses a clip whose frames show `scenes`; returns its npz."""
        def frames(path, **_):
            for scene in scenes:
                self.be.scene = scene
                yield np.zeros((SIZE, SIZE, 3), np.uint8)
        if joints is not None:
            self.be._hmr.body.run = lambda names, feeds, opts: [joints]
        with unittest.mock.patch('mocap.backend_instant._decode_video_frames', frames):
            res = self.be.analyze('clip.mp4', include_hands=False, include_face=False)
        return np.load(io.BytesIO(res['npz']), allow_pickle=False)

    def test_a_clip_looks_once_a_frame_while_nobody_is_followed(self):
        detect, calls = self.be._det.run, []
        self.be._det.run = lambda names, feeds: calls.append(1) or detect(names, feeds)
        self.clip((), (), ())
        self.assertEqual(len(calls), 3)

    def test_a_clip_still_follows_a_faint_person_missed_in_one_frame(self):
        self.clip(((DANCER, 0.9),), (), (((110, 100, 60, 140), 0.1),))
        x0, _, x1, _ = self.be.fitted[-1]
        self.assertGreater((x0 + x1) / 2, DANCER[0] + 2)  # smoothed towards the faint box at 110

    def test_feet_above_the_hips_in_a_clip_touch_no_floor(self):
        for ankles_y, contact in ((0.8, 1.0), (-0.8, 0.0)):  # camera space: y down
            joints = np.zeros((1, 70, 3), np.float32)
            joints[0, [13, 14], 1] = ankles_y
            npz = self.clip(*[((DANCER, 0.9),)] * 8, joints=joints)
            np.testing.assert_array_equal(npz['foot_contacts'], np.full((8, 4), contact))

    def test_after_a_cut_what_moved_before_it_no_longer_counts(self):
        before = np.zeros((SIZE, SIZE))
        before[60:160, 250:350] = 200
        self.be.video = {'video': np.array([0.0, 0.0, 1.0, 1.0]), 'change': before, 'whole': (0.0, None)}
        self.show((DANCER, 0.9))
        self.be.video = {}
        self.be.scene = ()
        self.be.step_frame(np.full((SIZE, SIZE, 3), 120, np.uint8), include_face=False, dt=1 / 30)
        _, centre = self.show((DANCER, 0.9), (MIRROR, 0.9))
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)

    def test_a_clip_goes_on_with_whoever_is_there_when_the_person_is_not(self):
        def frames(path, **_):
            for person in (DANCER, MIRROR, MIRROR):
                self.be.scene = ((person, 0.9),)
                yield np.zeros((SIZE, SIZE, 3), np.uint8)
        with unittest.mock.patch('mocap.backend_instant._decode_video_frames', frames):
            self.be.analyze('clip.mp4', include_hands=False, include_face=False)
        self.assertEqual([round((b[0] + b[2]) / 2) for b in self.be.fitted], [DANCER[0], MIRROR[0], MIRROR[0]])

    def test_feet_in_the_air_of_a_handstand_touch_no_floor(self):
        joints = np.zeros((1, 70, 3), np.float32)
        joints[0, [13, 14], 1] = -0.8  # camera space: y down, so the ankles are above the hips
        self.be._hmr.body.run = lambda names, feeds, opts: [joints]
        answer, _ = self.show((DANCER, 0.9), seconds=1)
        self.assertEqual(answer['foot_contacts'], [0.0] * 4)

    def test_nobody_in_the_picture_gives_no_joints(self):
        answer, _ = self.show()
        self.assertFalse(answer['detected_person'])
        self.assertNotIn('joints3d', answer)
        self.assertEqual(self.be.fitted, [])

    def test_a_new_person_is_reported_once(self):
        new = [self.show((who, 0.9))[0].get('new_person') for who in [DANCER] * 3 + [MIRROR] * 40]
        self.assertEqual([i for i, first in enumerate(new) if first], [0, new.index(True, 1)])
        self.assertFalse(new[-1])

    def test_a_person_beside_the_video_is_left_for_the_one_in_it(self):
        _, centre = self.show((DANCER, 0.9), (MIRROR, 0.5))
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)
        self.be.video = {'video': np.array([0.5, 0.0, 1.0, 0.6]), 'whole': (0.0, None)}
        _, centre = self.show((DANCER, 0.9), (MIRROR, 0.5))
        np.testing.assert_allclose(centre, MIRROR[:2], atol=1)

    def test_starts_with_the_person_who_moves_most_once_that_is_known(self):
        self.show((DANCER, 0.9), (MIRROR, 0.9))
        change = np.zeros((SIZE, SIZE), np.uint8)
        change[60:160, 290:310] = 50
        self.be.video = {'video': np.array([0.0, 0.0, 1.0, 1.0]), 'whole': (0.0, None), 'change': change}
        self.be._streams['default']['person'].clear()
        _, centre = self.show((DANCER, 0.9), (MIRROR, 0.9))
        np.testing.assert_allclose(centre, MIRROR[:2], atol=1)

    def test_leaves_an_onlooker_for_somebody_who_moves_far_more_at_two_checks(self):
        luma = [np.zeros((SIZE, SIZE), np.uint8) for _ in range(2)]
        luma[1][60:160, 290:310] = 200
        luma[1][90:95, 95:105] = 50
        looks = itertools.cycle(luma)
        self.be._cv2.COLOR_BGR2YCrCb = None
        self.be._cv2.cvtColor = lambda bgr, code: next(looks)[..., None]
        self.be._find_video = lambda before, now: (np.array([0.0, 0.0, 1.0, 1.0]), abs(before.astype(int) - now)) if (before != now).any() else (None, None)
        self.show((DANCER, 0.9))
        self.be._look_for_video = types.MethodType(InstantHmrBackend._look_for_video, self.be)
        self.show((DANCER, 0.9), seconds=2.5)
        _, centre = self.show((DANCER, 0.9), (MIRROR, 0.9))
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)
        _, centre = self.show((DANCER, 0.9), (MIRROR, 0.9), seconds=6)
        np.testing.assert_allclose(centre, MIRROR[:2], atol=1)

    def test_something_else_that_changes_once_is_not_taken_for_the_video(self):
        video, thumbs = np.array([0.0, 0.0, 0.5, 1.0]), np.array([0.6, 0.0, 1.0, 1.0])
        self.be._cv2.COLOR_BGR2YCrCb = None
        self.be._cv2.cvtColor = lambda bgr, code: bgr
        self.be._look_for_video = types.MethodType(InstantHmrBackend._look_for_video, self.be)
        other = np.array([0.0, 0.0, 0.2, 0.2])
        for changes, expected in (([thumbs], None), ([video, video, thumbs, None, None], video),
                                  ([video, video, thumbs, other, None], video), ([video, video, thumbs, thumbs], thumbs)):
            self.be.reset_stream()
            seen = iter(changes)
            self.be._find_video = lambda before, now: (next(seen, None), np.ones((SIZE, SIZE)))
            self.show(seconds=3)
            if expected is None:
                self.assertIsNone(self.be._streams['default']['video'])
            else:
                np.testing.assert_allclose(self.be._streams['default']['video'], expected)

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
        again = self.be.step_frame(bgr, include_face=False, dt=1 / 30, region=region)
        np.testing.assert_allclose(again['region'], region, atol=0.01)


if __name__ == '__main__':
    unittest.main()
