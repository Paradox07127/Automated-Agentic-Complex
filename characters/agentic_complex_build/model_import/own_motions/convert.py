"""Write motions.npz from the FBX files that LICENSE.md is for:
python -m agentic_complex_build.model_import.own_motions.convert <folder of the files>"""
from pathlib import Path
import sys

from .. import own_motion

# Motion -> its file, and its first and last frame where it is a part of it: a gesture runs from arms that hang to arms that hang.
TAKES = dict(idle_1=('idle_neutral_01',), idle_2=('idle_neutral_02',), idle_3=('idle_neutral_03',), wave=('wave_01',), walk_start=('walk_start',), walk=('walk_neutral',), walk_stop=('walk_stop',),
             turn_left_90=('turn_left_90',), turn_right_90=('turn_right_90',), turn_left_180=('turn_left_180',), turn_right_180=('turn_right_180',),
             talk_1=('gestic_talk_neutral_01', 151, 287), talk_2=('gestic_talk_neutral_01', 586, 801), talk_3=('gestic_talk_neutral_02', 533, 725), talk_4=('gestic_talk_neutral_03', 789, 940),
             talk_5=('gestic_talk_relaxed_01', 272, 469), talk_6=('gestic_talk_relaxed_01', 591, 759), talk_7=('gestic_talk_relaxed_02', 25, 185), talk_8=('gestic_talk_relaxed_02', 207, 459))


def main():
    read = {name: own_motion.read(Path(sys.argv[1])/('f_%s.max.fbx' % name)) for name in dict.fromkeys(t[0] for t in TAKES.values())}
    own_motion.save(own_motion.STORED, {name: own_motion.part(read[file], *frames) for name, (file, *frames) in TAKES.items()})


if __name__ == '__main__':main()
