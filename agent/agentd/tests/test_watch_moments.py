from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.watch_moments import WatchMoments

STEP_S = .5


def scene(seed):
    return np.random.default_rng(seed).integers(0, 256, (72, 128), dtype=np.uint8)


def moments(frames):
    watch = WatchMoments()
    return [index for index, frame in enumerate(frames) if watch.see(frame, index * STEP_S)]


class WatchMomentsTest(unittest.TestCase):
    def test_a_full_change_that_settles_is_one_moment(self):
        found = moments([scene(1)] * 10 + [scene(2)] * 20)
        self.assertEqual(len(found), 1)
        self.assertGreater(found[0], 10)

    def test_a_still_picture_has_no_moment(self):
        self.assertEqual(moments([scene(1)] * 60), [])

    def test_a_small_flickering_area_neither_makes_nor_hides_a_moment(self):
        def flicker(base, index):
            frame = base.copy()
            frame[20:40, 40:60] = 255 * (index % 2)
            return frame
        before = [flicker(scene(1), index) for index in range(60)]
        after = [flicker(scene(2), index) for index in range(20)]
        self.assertEqual(moments(before), [])
        self.assertEqual(len(moments(before + after)), 1)

    def test_constant_motion_is_a_moment_only_after_it_stops(self):
        motion = [scene(seed) for seed in range(40)]
        self.assertEqual(moments(motion), [])
        found = moments(motion + [motion[-1]] * 20)
        self.assertEqual(len(found), 1)
        self.assertGreaterEqual(found[0], 40)

    def test_later_frames_do_not_change_earlier_answers(self):
        frames = [scene(1)] * 5 + [scene(2)] * 8 + [scene(seed) for seed in range(3, 9)] + [scene(9)] * 8
        found = moments(frames)
        self.assertEqual(len(found), 2)
        for end in range(len(frames)):
            self.assertEqual(moments(frames[:end]), [index for index in found if index < end])


if __name__ == '__main__':
    unittest.main()
