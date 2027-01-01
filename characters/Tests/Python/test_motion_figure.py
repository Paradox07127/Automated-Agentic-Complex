"""The flat figure of a motion: from the pose that tells it, whole where one of its clips cannot be read."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(CHARACTERS.parent / 'agent/agentd')]

from agentic_complex_build import motion_figure  # noqa: E402
from agentic_complex_build.motion_figure import AT, FRAMES, JOINTS, Rig, parts, seen  # noqa: E402

STAND = np.zeros((len(JOINTS), 3))
for name, place in dict(hips=(0, .7, 0), head=(0, 1.1, 0)).items():
    STAND[AT[name]] = place
for side, x in (('left', 1), ('right', -1)):
    for part, place in dict(UpperArm=(.15, .95), LowerArm=(.15, .7), Hand=(.15, .5), UpperLeg=(.07, .7), LowerLeg=(.07, .35), Foot=(.07, 0)).items():
        STAND[AT[side+part]] = (x*place[0], place[1], 0)
WAVE = STAND.copy()
WAVE[AT['rightLowerArm']], WAVE[AT['rightHand']] = (-.3, 1.1, 0), (-.25, 1.35, 0)


class MotionFigureTests(unittest.TestCase):
    def test_a_wave_among_standing_frames_and_unreadable_clips_shows_the_raised_hand(self):
        rig = Rig.__new__(Rig)
        rig.stand = STAND
        clips = dict(idle=np.repeat(STAND[None], FRAMES, 0), wave=np.stack([WAVE if 4 < i < 16 else STAND for i in range(FRAMES)]))

        def sample(name):
            if name not in clips:
                raise ValueError('unknown_key_payload')
            return clips[name]
        rig.sample = sample
        drawn = parts(seen(rig.telling(['broken', 'idle', 'wave'])))
        self.assertEqual(sorted(kind for kind, *_ in drawn), ['arm', 'arm', 'head', 'leg', 'leg', 'trunk'])
        head = next(at for kind, *at in drawn if kind == 'head')
        self.assertGreater(max(at[-1] for kind, *at in drawn if kind == 'arm'), head[1])
        self.assertIsNone(rig.telling(['broken']))

    def test_clips_that_cannot_be_read_leave_the_figure_to_the_one_after_them(self):
        rig = Rig.__new__(Rig)
        rig.stand, asked = STAND, []

        def sample(name):
            asked.append(name)
            if name.startswith('broken'):
                raise ValueError('unknown_key_payload')
            return np.repeat(WAVE[None], FRAMES, 0)
        rig.sample = sample
        broken, waves = [f'broken{i}' for i in range(motion_figure.CLIPS)], [f'wave{i}' for i in range(motion_figure.CLIPS+1)]
        self.assertIsNotNone(rig.telling([*broken, *waves]))
        self.assertEqual(asked, [*broken, *waves[:-1]])

    def test_a_motion_whose_clip_is_missing_is_named_in_the_log_and_the_others_have_their_figure(self):
        rig = Rig.__new__(Rig)
        rig.stand = STAND

        def sample(name):
            if name == 'gone':
                raise FileNotFoundError(name)
            return np.repeat(WAVE[None], FRAMES, 0)
        rig.sample = sample
        with tempfile.TemporaryDirectory() as root, patch.object(motion_figure, 'Rig', lambda _: rig), self.assertLogs(motion_figure.__name__, 'WARNING') as told:
            drawn = motion_figure.figures(Path(root), [dict(id='bow', clips=['gone']), dict(id='wave', clips=['wave'])])
        self.assertEqual(list(drawn), ['wave'])
        self.assertIn('gone', told.output[0])


if __name__ == '__main__':
    unittest.main()
