"""The flat figure of a motion: from the pose that tells it, whole where one of its clips cannot be read."""
from pathlib import Path
import sys
import unittest

import numpy as np

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(CHARACTERS.parent / 'agent/agentd')]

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


if __name__ == '__main__':
    unittest.main()
