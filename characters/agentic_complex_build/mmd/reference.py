"""Authored standard-control reference; not a recovered character/model asset."""
from functools import cache
import numpy as np
from .io import wide_key
from .rig_math import units
FINGER_LAYOUT = {  # base offset (along forearm f, along index-side a, along palmar n) and joint spacings
    '人指': ((0.95, 0.32, 0.0), (0.42, 0.30)), '中指': ((1.0, 0.08, 0.0), (0.46, 0.32)),
    '薬指': ((0.95, -0.15, 0.0), (0.42, 0.30)), '小指': ((0.85, -0.36, 0.0), (0.32, 0.24))}


def bones():
    """[(name, parent, pos RH)] of a semi-standard skeleton, parents first. A bone that is only semi-standard (全ての親, グルーブ,
    上半身2, 足IK親, 親指０, 足先EX) rests at identity between two standard ones, so a VMD without its keys gives the same pose."""
    out = []

    def add(name, parent, pos):
        out.append((name, parent, np.asarray(pos, float)))
    add('全ての親', None, (0, 0, 0))
    add('センター', '全ての親', (0, 8.0, 0))
    add('グルーブ', 'センター', (0, 8.0, 0))
    spine, neck = np.array((0, 11.3, 0.1)), np.array((0, 15.7, -0.1))
    add('腰', 'グルーブ', (0, 10.85, 0.1))
    add('上半身', '腰', spine)
    add('上半身2', '上半身', (spine + neck) / 2)
    add('首', '上半身2', neck)
    add('頭', '首', (0, 16.4, 0.0))
    add('下半身', '腰', (0, 11.3, 0.1))
    f = units((2.1, -1.64, 0))
    a = np.array([0, 0, 1.0])
    n = np.cross(f, a)  # palmar normal of the palm-down left hand
    for s, sx in [('左', 1), ('右', -1)]:
        P = lambda p: np.asarray(p, float) * [sx, 1, 1]
        add(s + '肩P', '上半身2', P((0.3, 15.25, 0.0)))
        add(s + '肩', s + '肩P', P((0.3, 15.25, 0.0)))
        add(s + '腕', s + '肩', P((1.3, 15.0, -0.05)))
        add(s + '腕捩', s + '腕', P((2.45, 14.1, -0.075)))
        add(s + 'ひじ', s + '腕捩', P((3.6, 13.2, -0.1)))
        add(s + '手捩', s + 'ひじ', P((4.65, 12.38, -0.1)))
        wrist = np.array((5.7, 11.56, -0.1))
        add(s + '手首', s + '手捩', P(wrist))
        t1 = wrist + 0.3 * f + 0.32 * a + 0.12 * n
        dt = units(0.55 * f + 0.75 * a + 0.35 * n)
        add(s + '親指０', s + '手首', P((wrist + t1) / 2))
        add(s + '親指１', s + '親指０', P(t1))
        add(s + '親指２', s + '親指１', P(t1 + 0.45 * dt))
        for fn, (base, sp) in FINGER_LAYOUT.items():
            p1 = wrist + base[0] * f + base[1] * a + base[2] * n
            add(s + fn + '１', s + '手首', P(p1))
            add(s + fn + '２', s + fn + '１', P(p1 + sp[0] * f))
            add(s + fn + '３', s + fn + '２', P(p1 + (sp[0] + sp[1]) * f))
    for s, sx in [('左', 1), ('右', -1)]:
        P = lambda p: np.asarray(p, float) * [sx, 1, 1]
        add(s + '足', '下半身', P((0.95, 10.4, 0.1)))
        add(s + 'ひざ', s + '足', P((0.95, 5.85, 0.15)))
        ankle, toe = np.array((0.95, 1.25, 0.05)), np.array((0.95, 0.15, 1.15))
        add(s + '足首', s + 'ひざ', P(ankle))
        add(s + '足先EX', s + '足首', P((ankle + toe) / 2))
        add(s + 'つま先', s + '足先EX', P(toe))
        add(s + '足IK親', '全ての親', P((0.95, 0, 0.05)))
        add(s + '足ＩＫ', s + '足IK親', P(ankle))
        add(s + 'つま先ＩＫ', s + '足ＩＫ', P(toe))
    return out


# (IK bone, its position is the goal; target moved onto it; links, target side first; turns of the last link; its largest turn in radians)
IKS = [(s + '足ＩＫ', s + '足首', (s + 'ひざ', s + '足'), 2, 2.0) for s in '左右'] + \
      [(s + 'つま先ＩＫ', s + 'つま先', (s + '足首',), 3, np.pi) for s in '左右']
# {bone: the one above it whose own turn does not reach it}: a model's 肩C and 腰キャンセル.
CANCELS = {s + bone: source for s in '左右' for bone, source in (('腕', s + '肩P'), ('足', '腰'))}
# {helper bone: the leg bone it turns on top of the leg's IK}
LEG_HELPERS = {s + bone + 'D': s + bone for s in '左右' for bone in ('足', 'ひざ', '足首')}


@cache
def dancer_keys():
    """wide_key of the bones only a dancer has: a prop's file moves its センター too."""
    return {wide_key(name) for name in {*(name for name, _, _ in bones()), *LEG_HELPERS} - {'全ての親', 'センター', 'グルーブ', '腰'}}
