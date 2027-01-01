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

from mocap.backend_instant import WHOLE, Ground, InstantHmrBackend, LimbSmoother  # noqa: E402
from mocap.fit import INNER, SIDES  # noqa: E402
from mocap.ground import LEGS, STAND  # noqa: E402
from mocap.tests.mock_service import _pose  # noqa: E402

SIZE = 416
DANCER = (100, 100, 60, 140)  # centre x, centre y, width, height
MIRROR = (300, 110, 50, 120)


def _backend():
    """A backend whose detector sees `be.scene`, a list of (box, score), and which records the box each pose is fitted in."""
    be = InstantHmrBackend(weights_dir=ROOT / 'none')
    be.scene, be.fitted, be.video, be.looks = [], [], {'whole': (-9.0, None)}, 0  # asks for the whole picture each time
    be.joints = lambda box: box  # the box of the joints fitted in a box

    def detect(names, feeds):
        be.looks += 1
        pred = np.zeros((1, 8, 85), np.float32)
        for row, ((x, y, w, h), score) in zip(pred[0], be.scene):
            row[:6] = [x, y, np.log(w), np.log(h), 1.0, score]
        return [pred]

    def fit(bgr, box, camera, both):
        be.fitted.append(box)
        flat = be.joints(box).reshape(2, 2)
        flat = np.concatenate([np.repeat(flat[:1], 35, 0), np.repeat(flat[1:], 35, 0)])
        return [{'joints_2d': joints[None], 'mhr_params': np.zeros((1, 204)), 'shape_params': np.zeros((1, 4)),
                 **{name: np.zeros((1, *shape)) for name, shape in zip(INNER, ((68,), (60, 68), (60,)))}}
                for joints in (flat, flat[SIDES])]
    be._det = types.SimpleNamespace(get_inputs=lambda: [types.SimpleNamespace(name='images')], run=detect)
    be._det_size, be._grid, be._strides = SIZE, np.zeros((8, 2)), np.ones((8, 1))
    be._cv2 = types.SimpleNamespace(resize=lambda img, size, interpolation=None: np.zeros((size[1], size[0]) + img.shape[2:]),
                                    INTER_AREA=None)
    be._hmr = types.SimpleNamespace(focal_px=lambda h, w: 100.0, body=types.SimpleNamespace(
        run=lambda names, feeds, opts: [np.zeros((1, 70, 3), np.float32)]))
    be._fit_views = fit
    be._unchanged = lambda st, patches, region: False  # the scene changes, its pictures do not
    be._look_for_video = lambda st, bgr: st.update(be.video)
    be._joints_only = None
    be._loaded = True
    return be


class VideoInWindowTests(unittest.TestCase):
    """Where in a window the video is, by looks 0.25 s apart. A picture is 0 but for its video."""
    VIDEO = (40, 20, 140, 80)  # left, top, right, bottom

    def setUp(self):
        self.be = _backend()
        del self.be._look_for_video
        self.be._cv2 = types.SimpleNamespace(cvtColor=lambda bgr, code: bgr.copy(), COLOR_BGR2YCrCb=None, absdiff=lambda a, b: np.abs(a.astype(int) - b).astype(np.uint8))
        self.be._shrink = lambda luma: luma

        def find(moved):  # one part of the window at a time
            if not moved.any():
                return None, False
            ys, xs = np.flatnonzero(moved.any(axis=1)), np.flatnonzero(moved.any(axis=0))
            box = np.array([xs[0], ys[0], xs[-1] + 1, ys[-1] + 1])
            return box / [200, 100, 200, 100], moved.sum() >= .9 * (box[2] - box[0]) * (box[3] - box[1])
        self.be._find_video = find
        self.stream, self.window = self.be.new_stream(), np.zeros((100, 200, 3), np.uint8)

    def look(self, *changed):
        """The box of the video, in pixels, after a look at which the parts `changed` differ from the look before."""
        for x0, y0, x1, y1 in changed:
            self.window[y0:y1, x0:x1] += 1
        self.be._look_for_video(self.stream, self.window)
        self.stream['t_sim'] += .25
        return None if self.stream['video'] is None else tuple(np.round(self.stream['video'] * [200, 100, 200, 100]).astype(int).tolist())

    def test_a_video_whose_still_parts_are_drawn_anew_now_and_then_is_found_from_several_looks(self):
        x0, y0, x1, y1 = self.VIDEO
        middle, edges = (x0 + 20, y0, x1 - 20, y1), [(x0, y0, x0 + 20, y1), (x1 - 20, y0, x1, y1)]
        found = [self.look()] + [self.look(middle, *(edges if n % 2 else ())) for n in range(13)]
        self.assertEqual(found[-1], self.VIDEO)

    def test_a_page_that_draws_itself_anew_now_and_then_is_not_taken_for_the_video(self):
        for moved in ((), self.VIDEO, (0, 0, 200, 100), *[self.VIDEO] * 4):
            found = self.look(*[moved] if moved else [])
        self.assertEqual(found, self.VIDEO)
        self.assertEqual([self.look((0, 0, 200, 100)), self.look(self.VIDEO)], [self.VIDEO] * 2)
        self.assertTrue(self.stream['agreed'])

    def test_a_video_that_fills_the_window_now_is_looked_at_often_until_it_is_found(self):
        self.look()
        for _ in range(10):
            self.look(self.VIDEO)
        self.assertTrue(self.stream['agreed'])
        for _ in range(4):
            found = self.look((0, 0, 200, 100))
            self.assertFalse(self.stream['agreed'])
        self.assertEqual(found, (0, 0, 200, 100))

    def test_somebody_who_moves_now_and_then_does_not_take_the_place_of_the_dancer(self):
        self.look()
        self.stream.update(person={'raw': np.array([.3, .3, .4, .7])}, change=np.zeros((100, 200), np.uint8))
        self.be._outdone = lambda *args: True
        for moved in [self.VIDEO, *[()] * 12, self.VIDEO]:
            self.look(*[moved] if moved else [])
            self.assertTrue(self.stream['person'])

    def test_somebody_who_moves_in_front_of_a_still_background_is_no_video(self):
        self.look()
        for n in range(12):
            x = 60 + 20 * (n // 3)
            found = self.look((x, 30, x + 10, 80), (x - 5, 40, x + 15, 45))
        self.assertIsNone(found)

    def test_a_video_that_was_scrolled_is_found_where_it_is_now(self):
        self.look()
        for _ in range(3):
            self.look(self.VIDEO)
        self.look((40, 0, 140, 80))
        found = [self.look((40, 0, 140, 60)) for _ in range(3)]
        self.assertEqual(found[-1], (40, 0, 140, 60))


class FollowPersonTests(unittest.TestCase):
    def setUp(self):
        backdrop = unittest.mock.patch('mocap.backend_instant.Backdrop', return_value=lambda bgr, region, box: None)
        backdrop.start()
        self.addCleanup(backdrop.stop)
        self.be = _backend()
        self.stream = self.be.new_stream()

    def step(self, bgr, **picture):
        """The answer to one picture, which does not wait for the next."""
        found = self.be.find(self.stream, bgr, **picture)
        answers = self.be.pose(self.stream, self.be.fit(self.stream, found, include_face=False)) + self.be.pose(self.stream, None)
        return dict(answers[-1], region=found['region'])

    def show(self, *people, seconds=1 / 30):
        """Plays the scene for `seconds`; returns the last answer and the centre of the last fitted box."""
        self.be.scene = people
        for _ in range(round(seconds * 30)):
            answer = self.step(np.zeros((SIZE, SIZE, 3), np.uint8), dt=1 / 30)
        x0, y0, x1, y1 = self.be.fitted[-1] if self.be.fitted else (0, 0, 0, 0)
        return answer, ((x0 + x1) / 2, (y0 + y1) / 2)

    def test_a_follow_may_start_with_a_part_of_the_window(self):
        self.be.video, self.be.scene = {}, [(DANCER, 0.9)]
        answer = self.step(np.zeros((SIZE, SIZE, 3), np.uint8), dt=1 / 30, region=(0.0, 0.0, 0.9, 1.0))
        self.assertEqual((answer['detected_person'], answer['region']), (True, list(WHOLE)))

    def test_somebody_back_after_a_while_is_in_the_air_only_by_what_they_rose(self):
        """The quick move after the pause is not taken to have gone on for as long as the pause."""
        low, tall = np.array([.3, .2, .5, .7]), _pose(0) * [1, -1, -1]
        self.be._hmr.body.run = lambda names, feeds, opts: [tall[None].astype(np.float32)]
        answers, high = [], 0.0
        for n in range(12):
            high += .067 * (n == 8)  # metres, in the picture after the one that shows them again
            flat = tall[:, :2] * [.4, .4] + [.5, .8 - .4 * high]
            dt = .42 if n == 7 else 1 / 30
            answers += self.be.pose(self.stream, dict(t=1 + n / 30 + (.42 if n >= 7 else 0), dt=dt, box=low, new=n == 0, still=False, camera=np.eye(2, 3), aspect=1.0,
                                                      face=None, flat=flat, seen=np.ones(70, bool), pose=(np.zeros(204), np.zeros(45))))
        self.assertTrue(all(a['foot_contacts'] == [1.0] * 4 for a in answers), [a['foot_contacts'] for a in answers])

    def test_every_follow_reads_faces_with_the_one_model_and_a_memory_of_its_own(self):
        self.be._face_model = types.SimpleNamespace(load=lambda: None, ready=False)
        self.be.scene, trackers = [(DANCER, 0.9)], []
        for stream in (self.be.new_stream(), self.be.new_stream()):
            found = self.be.find(stream, np.zeros((SIZE, SIZE, 3), np.uint8), dt=1 / 30)
            self.be.fit(stream, found, include_face=True)
            trackers.append(stream['face'])
        self.assertIsNot(trackers[0], trackers[1])
        self.assertEqual({id(tracker.model) for tracker in trackers}, {id(self.be._face_model)})

    def test_stays_with_the_person_when_another_scores_higher(self):
        self.show((DANCER, 0.9), (MIRROR, 0.5))
        _, centre = self.show((DANCER, 0.5), (MIRROR, 0.9), seconds=0.5)
        self.assertGreater(self.be.looks, 3)
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)

    def test_takes_another_person_only_after_the_followed_one_stays_away(self):
        self.show((DANCER, 0.9))
        answer, centre = self.show((MIRROR, 0.9), seconds=0.4)
        self.assertFalse(answer['detected_person'])
        np.testing.assert_allclose(centre, DANCER[:2], atol=1)
        answer, centre = self.show((MIRROR, 0.9), seconds=0.2)
        self.assertTrue(answer['detected_person'])
        np.testing.assert_allclose(centre, MIRROR[:2], atol=1)

    def test_another_camera_is_told_from_the_part_that_two_pictures_share(self):
        """A cut may come where the whole window follows a part of it, or a part the whole."""
        self.be._cv2.resize = lambda img, size, interpolation=None: np.broadcast_to(img.mean((0, 1)), (size[1], size[0]) + img.shape[2:])
        self.be.scene = [(DANCER, 0.9)]
        part = (0.0, 0.0, 0.5, 1.0)
        told = []
        for region, light in ((WHOLE, 40), (part, 40), (WHOLE, 140), (part, 40), (part, 40), (WHOLE, 40)):
            told.append(self.step(np.full((SIZE, round(SIZE * region[2]), 3), light, np.uint8), dt=1 / 30, region=region)['new_person'])
        self.assertEqual(told, [True, False, True, True, False, False])

    def test_between_two_looks_the_box_goes_with_the_joints(self):
        self.show((DANCER, 0.9))
        self.be.joints = lambda box: box + [6, 0, 6, 0]
        self.show((DANCER, 0.9), seconds=2 / 30)
        self.assertEqual(self.be.looks, 1)
        self.assertGreater(self.be.fitted[-1][0], self.be.fitted[0][0] + 2)
        self.show((DANCER, 0.9), seconds=1)
        self.assertLess(self.be.looks, 15)

    def test_the_box_catches_up_as_soon_at_any_frame_rate(self):
        behind = []
        for rate in (30, 60):
            self.be = _backend()
            self.stream = self.be.new_stream()
            self.be.scene = [(DANCER, 0.9)]
            picture = np.zeros((SIZE, SIZE, 3), np.uint8)
            self.step(picture, dt=1 / rate)
            start = self.be.fitted[-1][0]
            self.be.joints = lambda box: np.array([80, 30, 140, 170], float)
            self.be.scene = [((110, 100, 60, 140), 0.9)]
            for _ in range(rate // 15 + 1):  # the first of them is fitted in the box from before
                self.step(picture, dt=1 / rate)
            behind.append((80 - self.be.fitted[-1][0]) / (80 - start))
        self.assertGreater(min(behind), .1)
        self.assertAlmostEqual(*behind, delta=.05)

    def test_a_still_picture_keeps_its_fit_however_it_is_encoded_and_cut(self):
        del self.be._unchanged
        self.be._patches = lambda bgr: bgr[::8, ::8, 1].astype(np.float32)
        self.be.video = {'video': np.array(WHOLE)}
        rng, part, regions, fits, new = np.random.default_rng(0), WHOLE, [], [], []
        for n in range(90):  # the dancer starts to move at the 80th picture; every 20th is the whole for the video's sake
            self.stream['whole'] = (-9.0 if n % 20 == 18 else self.stream['t_sim'], None)
            regions.append(part)
            x0, y0, x1, y1 = part
            self.be.scene = [(((DANCER[0] - x0 * SIZE) / (x1 - x0), (DANCER[1] - y0 * SIZE) / (y1 - y0), DANCER[2] / (x1 - x0), DANCER[3] / (y1 - y0)), 0.9)]
            picture = np.full((SIZE, SIZE, 3), 100 + 10 * max(0, n - 79), np.uint8) + rng.integers(0, 2, (SIZE, SIZE, 3), np.uint8)
            answer = self.step(picture, dt=1 / 30, region=part)
            fits.append(len(self.be.fitted))
            new.append(answer['new_person'])
            part = tuple(answer['region'])
        self.assertIn(WHOLE, regions[20:79])
        self.assertEqual(len(set(regions[20:79])), 2)
        self.assertEqual(fits[20], fits[79])
        self.assertEqual(fits[89], fits[79] + 10)
        self.assertEqual(sum(new), 1)

    def test_a_still_picture_without_the_person_is_not_taken_for_one_with_them(self):
        del self.be._unchanged
        self.be._patches = lambda bgr: bgr[::8, ::8, 1].astype(np.float32)
        self.show((DANCER, 0.9), seconds=0.5)
        self.be.scene = []
        empty = np.full((SIZE, SIZE, 3), 10, np.uint8)
        self.step(empty, dt=0.03)
        self.assertFalse(any(self.step(empty, dt=dt)['detected_person'] for dt in (0.11, 0.03, 0.11, 0.11)))

    def test_somebody_who_walks_off_is_not_taken_for_an_onlooker_where_they_stood(self):
        at = [100 + 15 * max(0, n - 4) for n in range(22)]
        found = []
        for n, x in enumerate(at):
            self.be.scene = [((x, 100, 60, 140), 0.9)] + [((100, 100, 60, 140), 0.9)] * (n >= 8)
            found.append(self.be.find(self.stream, np.zeros((SIZE, SIZE, 3), np.uint8), dt=1 / 30))
            if n:  # the body network is a picture behind
                self.be.joints = lambda box: np.array([at[n - 1] - 30, 30, at[n - 1] + 30, 170])
                self.be.fit(self.stream, found[-2], include_face=False)
        self.assertTrue(all(f['box'] is not None for f in found))
        self.assertGreater(found[-1]['box'][[0, 2]].mean() * SIZE, at[-1] - 60)

    def test_a_person_the_detector_misses_is_followed_again_only_once_it_finds_them(self):
        self.show((DANCER, 0.9))
        self.be.scene = []
        picture = np.zeros((SIZE, SIZE, 3), np.uint8)
        self.assertFalse(self.step(picture, dt=1 / 60, region=(0.0, 0.0, 0.9, 0.9))['detected_person'])
        self.assertFalse(self.step(picture, dt=1 / 60, region=(0.0, 0.0, 0.9, 0.9))['detected_person'])

    def test_the_detector_looks_at_once_when_the_joints_have_left_the_box_or_the_picture_is_of_another_part(self):
        self.show((DANCER, 0.9))
        self.be.joints = lambda box: box + [40, 0, 40, 0]
        self.show((DANCER, 0.9))
        self.be.joints = lambda box: box
        self.show((DANCER, 0.9))
        self.assertEqual(self.be.looks, 2)
        self.step(np.zeros((SIZE, SIZE, 3), np.uint8), dt=1 / 30, region=(0.0, 0.0, 0.9, 0.9))
        self.assertEqual(self.be.looks, 3)

    def clip(self, *scenes, joints=None, pictures=None):
        """Analyses a clip whose frames show `scenes` and are `pictures`, else black; returns its npz."""
        def frames(path, max_seconds):
            yield from pictures or [np.zeros((SIZE, SIZE, 3), np.uint8) for _ in scenes]
        find = self.be._find_person

        def find_in_scene(bgr, st, t):
            self.be.scene = scenes[round(t * 30)]
            return find(bgr, st, t)
        self.be._find_person = find_in_scene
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
        self.assertEqual(npz['cuts'].tolist(), [])
        self.assertEqual(len(npz['joints3d']), 16)  # one pose for each frame, also for the first, which shows nobody
        self.assertEqual(len(self.be.fitted), 10)  # what the box holds without them is nobody's pose
        for box in self.be.fitted:
            self.assertLess(abs((box[0] + box[2]) / 2 - DANCER[0]), 20)

    def test_a_clip_says_where_somebody_else_comes(self):
        npz = self.clip((), *[((DANCER, 0.9),)] * 5, *[((MIRROR, 0.9),)] * 40)
        self.assertEqual((len(npz['joints3d']), npz['cuts'].tolist()), (46, [21]))

    def test_a_clip_keeps_up_with_somebody_quick(self):
        at = [100 + 15 * n for n in range(16)]
        self.clip(*[(((x, 100, 60, 140), 0.9),) for x in at])
        middles = [(box[0] + box[2]) / 2 for box in self.be.fitted]
        self.assertLess(np.abs(np.subtract(middles, at)).max(), 25)

    @staticmethod
    def flicker(count, x):
        """`count` pictures in which only what is around `x` changes."""
        pictures = [np.zeros((SIZE, SIZE, 3), np.uint8) for _ in range(count)]
        for n, bgr in enumerate(pictures):
            bgr[40 + 2 * (n % 10):160, x - 20:x + 20] = 200 * (n % 2)
        return pictures

    def test_a_clip_follows_the_one_who_moves_and_not_a_larger_onlooker(self):
        pictures = self.flicker(40, DANCER[0])
        pictures[20:20] = pictures[19:20] * 21  # held for longer than somebody may be missing
        npz = self.clip(*[((DANCER, 0.9), ((300, 200, 100, 300), 0.9))] * 61, pictures=pictures)
        self.assertEqual((len(npz['joints3d']), npz['cuts'].tolist()), (61, []))
        for box in self.be.fitted:
            self.assertLess(abs((box[0] + box[2]) / 2 - DANCER[0]), 20)

    def test_what_moves_in_a_clip_before_anybody_is_in_it_says_nothing_of_who_dances(self):
        for title in (20, 60):
            self.be = _backend()
            with self.subTest(title=title):
                self.clip(*[()] * title, *[((DANCER, 0.9), ((300, 200, 100, 300), 0.9))] * 20,
                          pictures=self.flicker(title, DANCER[0]) + self.flicker(20, 300))
                for box in self.be.fitted:
                    self.assertLess(abs((box[0] + box[2]) / 2 - 300), 20)

    def test_a_clip_of_fewer_pictures_tells_which_foot_moves_as_well(self):
        """The left foot is pulled over the floor at 0.8 m/s in front of a still background."""
        self.be.scene = [(DANCER, 0.9)]
        body = np.zeros((70, 3))
        body[LEGS], body[[5, 6]], body[[41, 62]], body[69] = STAND, [[.18, .45, 0], [-.18, .45, 0]], [[-.3, 0, 0], [.3, 0, 0]], [0, .5, 0]

        def at(t):
            joints = body.copy()
            joints[[13, 15, 16, 17], 0] += 0.8 * (t - 0.25)
            return joints

        def fit(bgr, box, camera, both):
            self.be.fitted.append(box)
            t, params = bgr[0, 0, 0] / 30, np.zeros((1, 204))
            params[0, 1] = t
            flat = SIZE * (0.5 + 0.3 * at(t)[:, :2] * [1, -1])
            return [{'joints_2d': joints[None], 'mhr_params': params, 'shape_params': np.zeros((1, 4)),
                     **{name: np.zeros((1, *shape)) for name, shape in zip(INNER, ((68,), (60, 68), (60,)))}} for joints in (flat, flat[SIDES])]
        self.be._fit_views = fit
        self.be._hmr.body.run = lambda names, feeds, opts: [at(feeds['mhr_params'][0, 1])[None] * [1, -1, -1]]
        for repeats in (1, 3):
            def frames(path, max_seconds):
                for n in range(0, 15, repeats):
                    yield from [np.full((SIZE, SIZE, 3), n, np.uint8)] * repeats
            self.be.fitted.clear()
            with unittest.mock.patch('mocap.backend_instant._decode_video_frames', frames), \
                    unittest.mock.patch('mocap.backend_instant.Backdrop', return_value=lambda bgr, region, box: np.eye(2, 3)):
                npz = np.load(io.BytesIO(self.be.analyze('clip.mp4', max_seconds=15.0)), allow_pickle=False)
            left, right = npz['foot_contacts'][4:-2, 0], npz['foot_contacts'][4:-2, 2]
            with self.subTest(repeats=repeats):
                self.assertEqual((left.tolist(), right.tolist()), ([0] * 9, [1] * 9))
                self.assertEqual(len(self.be.fitted), 15 // repeats)

    def test_of_two_who_overlap_the_one_who_moves_more_takes_the_place_of_the_first_choice(self):
        left, right = np.array([.2, .2, .5, .8]), np.array([.35, .2, .65, .8])
        self.be.scene = [(tuple(np.r_[(box[:2] + box[2:]) / 2, box[2:] - box[:2]] * SIZE), 0.9) for box in (left, right)]
        change = np.zeros((SIZE, SIZE), np.uint8)
        change[100:300, 215:265] = 200
        self.be._find_video = lambda moved: (np.array(WHOLE), True)
        bgr = np.zeros((SIZE, SIZE, 3), np.uint8)
        for first, stays in ((left, False), (right, True)):
            stream = self.be.new_stream()
            stream['person'].update(raw=first, seen=0.0)
            self.be._take_change(stream, bgr, change, np.array(WHOLE))
            self.assertEqual(bool(stream['person']), stays)

    def test_a_quick_dancer_is_still_the_one_who_moves_when_that_is_known(self):
        self.be.scene, stream = [(DANCER, 0.9)], self.be.new_stream()
        box = np.array([85, 30, 145, 170]) / SIZE  # where they were a picture before
        stream['person'].update(raw=box, seen=0.0)
        self.be._find_video = lambda moved: (np.array(WHOLE), True)
        self.be._take_change(stream, np.zeros((SIZE, SIZE, 3), np.uint8), np.full((SIZE, SIZE), 9, np.uint8), np.array(WHOLE))
        self.assertTrue(stream['person'])

    def test_the_face_starts_anew_when_faces_are_read_again(self):
        self.be.scene, picture = [(DANCER, 0.9)], np.zeros((SIZE, SIZE, 3), np.uint8)
        made = []
        with unittest.mock.patch('mocap.backend_instant.HeadRoiFaceTracker', side_effect=lambda model: made.append(unittest.mock.Mock()) or made[-1]):
            for face in (True, True, False, True):
                self.be.fit(self.stream, self.be.find(self.stream, picture, dt=1 / 30), include_face=face)
        self.assertEqual([tracker.step_bgr.call_count for tracker in made], [2, 1])

    def test_the_smoothing_and_the_answer_go_by_the_seconds_since_the_pose_before(self):
        picture, seconds = np.zeros((SIZE, SIZE, 3), np.uint8), []
        for spied in (LimbSmoother, Ground):
            def spy(*args, call=spied.__call__, **more):
                seconds.append(args[3])
                return call(*args, **more)
            patched = unittest.mock.patch.object(spied, '__call__', spy)
            patched.start()
            self.addCleanup(patched.stop)
        answers = []
        for people, region in (((DANCER, 0.9),), WHOLE), (((DANCER, 0.9),), WHOLE), ((), (0.0, 0.0, 0.9, 0.9)), (((DANCER, 0.9),), WHOLE):
            self.be.scene = people
            answers.append(self.step(picture, dt=1 / 60, region=region).get('dt'))
        self.assertIsNone(answers.pop(2))
        np.testing.assert_allclose(answers, [1 / 60, 1 / 60, 2 / 60])
        np.testing.assert_allclose(seconds, np.repeat(answers, 2))

    def test_a_pose_comes_with_the_picture_after_it_and_waits_for_no_picture_that_cannot_help(self):
        still, picture, told = [False], np.zeros((SIZE, SIZE, 3), np.uint8), []
        self.be._unchanged = lambda st, patches, region: still[0]

        def seen(*people, dt=0.125):
            self.be.scene = people
            answers = self.be.pose(self.stream, self.be.fit(self.stream, self.be.find(self.stream, picture, dt=dt), include_face=False))
            told.append([a['detected_person'] and (a['new_person'], a['dt']) for a in answers])
        for _ in range(3):
            seen((DANCER, 0.9))
        self.assertEqual(told, [[], [(True, 0.125)], [(False, 0.125)]])
        still[0] = True
        seen((DANCER, 0.9))
        seen((DANCER, 0.9))
        self.assertEqual(told[3:], [[(False, 0.125)] * 2, [(False, 0.125)]])
        still[0] = False
        seen((DANCER, 0.9))
        seen()
        self.assertEqual(told[5:], [[], [(False, 0.125), False]])
        seen((MIRROR, 0.9), dt=1.5)
        self.assertEqual([told[7], [a['new_person'] for a in self.be.pose(self.stream, None)], self.be.pose(self.stream, None)], [[], [True], []])

    def test_a_pose_waits_about_as_long_in_a_video_of_more_pictures(self):
        self.be._unchanged = lambda st, patches, region: False
        self.be.scene, picture = [(DANCER, 0.9)], np.zeros((SIZE, SIZE, 3), np.uint8)
        for rate, waits in ((24, 1), (30, 1), (60, 2)):
            stream = self.be.new_stream()
            told = [len(self.be.pose(stream, self.be.fit(stream, self.be.find(stream, picture, dt=1 / rate), include_face=False))) for _ in range(6)]
            self.assertEqual(told, [0] * waits + [1] * (6 - waits), rate)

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
        again = self.step(bgr, dt=1 / 30, region=region)
        np.testing.assert_allclose(again['region'], region, atol=0.01)


if __name__ == '__main__':
    unittest.main()
