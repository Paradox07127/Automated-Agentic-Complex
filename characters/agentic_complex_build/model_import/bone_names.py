"""Which humanoid bone each name of a skeleton means, for models and motions.

The bone names and the way the tables are scored are from the human_bone_mapper of VRM Add-on for Blender
(https://github.com/saturday06/VRM-Addon-for-Blender), used under the MIT License: Copyright (c) 2018 iCyP, Copyright (c) 2022 saturday06."""
import re
import unicodedata

from .model import REQUIRED, bad_model

SIDES = ('left', 'right')
CENTRE = ('hips', 'spine', 'chest', 'upperChest', 'neck', 'head')
SIDED = ('Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes', 'Eye')
FINGERS = [*('Thumb'+p for p in ('Metacarpal', 'Proximal', 'Distal')), *(f+p for f in ('Index', 'Middle', 'Ring', 'Little') for p in ('Proximal', 'Intermediate', 'Distal'))]
LEG = SIDED[4:7]
# Each slot's nearest slot above it, which comes before it.
ABOVE = {'hips': None, **dict(zip(CENTRE[1:], CENTRE))}
for _s in SIDES:
    ABOVE.update({_s+'Shoulder': 'upperChest', _s+'UpperLeg': 'hips', _s+'Eye': 'head'})
    ABOVE.update({_s+b: _s+a for a, b in zip(SIDED[:3]+SIDED[4:7], SIDED[1:4]+SIDED[5:8])})
    ABOVE.update({_s+f: _s+(FINGERS[i-1] if i % 3 else 'Hand') for i, f in enumerate(FINGERS)})
MARKS = dict(l='left', r='right', left='left', right='right', 左='left', 右='right', 왼='left', 왼쪽='left', 오른='right', 오른쪽='right')
WORDS = re.compile(r'[左右]|[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+|[^\W\d_A-Za-z左右]+')
PREFIX = re.compile(r'^(mixamorig( \d+)?|bip \d+|cc base|j (bip|adj)( c)?|def|org) ')


def words(name):return [w.lower() for w in WORDS.findall(unicodedata.normalize('NFKC', name))]


def known(name):
    """(side or '', the name without its side, its system's prefix, case and separators)."""
    parts = PREFIX.sub('', ' '.join(words(name.rsplit(':', 1)[-1]))).split()
    at = next((i for i, w in enumerate(parts) if w in MARKS), None); side = '' if at is None else MARKS[parts.pop(at)]; base = ''.join(parts)
    if not side and (m := re.search('^(left|right|왼쪽?|오른쪽?)(?=.)|(?<=.)(왼쪽|오른쪽)$', base)):side, base = MARKS[m[0]], base[:m.start()]+base[m.end():]
    return side, base


def table(mark, centre, sided, *fingers):
    """(what shows in a bone name of its files, slot without its side -> its bone's names). fingers: (five names, the ends of a
    finger's three joints)."""
    names = ['|'.join(column) for column in zip(*([f+j for f in five.split() for j in joints] for five, joints in fingers))]
    return mark, {s: [known(n)[1] for n in several.split('|')] for s, several in zip((*CENTRE, *SIDED, *FINGERS), (*centre.split(), *sided.split(), *names)) if several != '-'}


# Of two tables that find as much the one whose mark shows wins.
TABLES = {
    'mixamo': table('^mixamorig', 'Hips Spine Spine1 Spine2 Neck Head', 'Shoulder Arm ForeArm Hand UpLeg Leg Foot ToeBase Eye', ('HandThumb HandIndex HandMiddle HandRing HandPinky', '123')),
    'ready_player_me': table('^Hips$', 'Hips Spine Spine1 Spine2 Neck Head', 'Shoulder Arm ForeArm Hand UpLeg Leg Foot ToeBase Eye', ('HandThumb HandIndex HandMiddle HandRing HandPinky', '123')),
    'unreal': table('^ik_', 'pelvis spine_01 spine_02 spine_03 neck_01 head', 'clavicle upperarm lowerarm hand thigh calf foot ball -', ('thumb_ index_ middle_ ring_ pinky_', ('01', '02', '03'))),
    'biped': table('^Bip001', 'Pelvis Spine Spine2|Spine1 - Neck Head', 'Clavicle UpperArm Forearm Hand Thigh Calf Foot Toe0 -', ('Finger0 Finger1 Finger2 Finger3 Finger4', ('', '1', '2'))),
    'rocketbox': table('^Bip0[12] ', 'Pelvis Spine1 Spine2 - Neck Head', 'Clavicle UpperArm Forearm Hand Thigh Calf Foot Toe0 Eye', ('Finger0 Finger1 Finger2 Finger3 Finger4', ('', '1', '2'))),
    'vroid': table('^J_Bip', 'Hips Spine Chest UpperChest Neck Head', 'Shoulder UpperArm LowerArm Hand UpperLeg LowerLeg Foot ToeBase FaceEye', ('Thumb Index Middle Ring Little', '123')),
    'rigify': table('^(DEF|ORG)-', 'spine spine.001 spine.002 spine.003 spine.004 spine.006', 'shoulder upper_arm forearm hand thigh shin foot toe eye', ('thumb. f_index. f_middle. f_ring. f_pinky.', ('01', '02', '03'))),
    'character_creator': table('^CC_Base', 'Hip Waist Spine01 Spine02 NeckTwist01 Head', 'Clavicle Upperarm Forearm Hand Thigh Calf Foot ToeBase Eye', ('Thumb Index Mid Ring Pinky', '123'),
                               ('Finger0 Finger1 Finger2 Finger3 Finger4', '012')),
    # MikuMikuDance's, whose thumb counts from 0, in a file of another format; as Blender's mmd_tools translates them; as others do.
    'mmd': table('^(全ての親|センター)$', '下半身 上半身 上半身2 上半身3 首 頭', '肩 腕 ひじ|肘 手首 足 ひざ|膝 足首 足先EX|つま先EX|つま先 目', *(('親指 人指 中指 薬指 小指', j) for j in ('012', '123')), *(('親指 人差指 中指 薬指 小指', j) for j in ('012', '123'))),
    'mmd_english': table('^(ParentNode|UpperBody)$', 'LowerBody UpperBody UpperBody2 UpperBody3 Neck Head', 'Shoulder Arm Elbow Wrist Leg Knee Ankle LegTipEX|ToeTipEX|ToeTip|Toe Eye',
                         *((five, j) for five in ('Thumb IndexFinger MiddleFinger RingFinger LittleFinger', 'Thumb Fore Middle Third Little') for j in ('012', '123'))),
    'chinese': table('[头颈脚腿]', '下半身|骨盆|盆骨|臀部|臀|髋部|髋|髖部|髖|胯部|胯 上半身|腰部|腰|脊椎|脊柱 上半身2|胸部|胸|脊椎1|脊柱1 上半身3|上胸部|上胸|脊椎2|脊柱2 脖子|颈部|颈椎|颈|頸部|頸椎|頸|首 头部|头|頭部|頭',
                     '肩膀|肩部|肩|锁骨|鎖骨 上臂|大臂|手臂|胳膊|腕 前臂|小臂|下臂|手肘|肘部|肘 手腕|手掌|手部|手|手首 大腿|腿 小腿|膝盖|膝蓋|膝 脚踝|脚腕|脚掌|脚|腳踝|腳腕|腳掌|腳|踝|足首|足 脚尖|脚趾|腳尖|腳趾|足尖|足趾 眼睛|眼球|眼珠|眼|目',
                     *((five, j) for five in ('大拇指 食指 中指 无名指 小拇指', '拇指 食指 中指 無名指 小指', '拇指 食指 中指 无名指 小指') for j in ('012', '123'))),
    'korean': table('[가-힣]', '하반신|골반|엉덩이 상반신|허리|척추 상반신2|가슴|척추1 상반신3|윗가슴|척추2 목 머리', '어깨|쇄골 위팔|상완|팔 아래팔|팔꿈치|하완 손목|손 허벅지|다리 종아리|무릎 발목|발 발끝|발가락 눈|눈알',
                    *((five, j) for five in ('엄지 검지 중지 약지 소지', '엄지 검지 중지 약지 새끼', '엄지손가락 집게손가락 가운뎃손가락 약손가락 새끼손가락') for j in ('012', '123'))),
    # Plain English, for rigs of no system.
    'plain': table('$^', 'hips|hip|pelvis spine|spine1|waist|torso chest|spine2 upperchest neck head', 'shoulder|clavicle|collar upperarm|uparm|bicep|arm lowerarm|forearm|elbow hand|wrist '
                   'upperleg|upleg|thigh|quad|leg lowerleg|calf|shin|knee|leg foot|ankle toes|toe|toebase|ball eye', *((five, joints) for five in ('thumb index middle ring pinky', 'thumb index middle ring little')
                                                                                                                     for joints in ('123', ('01', '02', '03'), ('001', '002', '003')))),
    # Older motion files, whose sided shoulder and hip are the limb's own joints.
    'bvh': table('$^', 'hips|hip|pelvis spine|lowback|abdomen chest - neck|neck1 head', 'collar|clavicle uparm|arm|shldr|shoulder lowarm|forearm|elbow hand|wrist upleg|hip|thigh lowleg|leg|knee|shin ankle|foot toebase|toe|foot -')}


def ancestors(parent, b):
    """The bones above b, nearest first."""
    out = []
    while (b := parent[b]) >= 0:
        out.append(b)
        if len(out) > len(parent):raise bad_model('skeleton', b)
    return out


def matched(names, found, parent):
    """Slot -> bone by one table's names; found: known() of a bone -> the bones."""
    out = {}
    for slot in ABOVE:
        side = next((s for s in SIDES if slot.startswith(s)), ''); used = set(out.values()); above = nearest(slot, out); called = names.get(slot[len(side):], ())
        # MikuMikuDance hangs the legs' skin on copies of their bones, named with a D.
        if slot.endswith(LEG):called = [*(n+'d' for n in called), *called]
        fits = [b for n in called for b in found.get((side, n), ()) if b not in used and (above is None or out[above] in ancestors(parent, b))]
        # MikuMikuDance's torso hangs beside its pelvis: what both hang from carries both.
        if not fits and slot == 'spine' and 'hips' in out:
            hold = ancestors(parent, out['hips'])
            for b in (b for n in names.get(slot, ()) for b in found.get(('', n), ()) if b not in used):
                if both := [a for a in ancestors(parent, b) if a in hold]:out['hips'] = both[0]; fits = [b]; break
        if fits:out[slot] = fits[0]
    return out


def required(slots):return sum(s in slots for s in REQUIRED)


def nearest(slot, slots):
    above = ABOVE[slot]
    while above is not None and above not in slots:above = ABOVE[above]
    return above


def joined(slots, more, parent):
    """slots with the slots of `more` they lack, each below the bone of the slot above it and above those of the slots below it."""
    out = dict(slots)
    for slot in ABOVE:
        if slot in out or (b := more.get(slot)) is None or b in out.values():continue
        above, below = nearest(slot, out), [out[s] for s in out if nearest(s, {**out, slot: b}) == slot]
        if (above is None or out[above] in ancestors(parent, b)) and all(b in ancestors(parent, c) for c in below):out[slot] = b
    return out


def named(names, parent, usable):
    """(the name of the table the usable bones follow, slot -> bone)."""
    found = {}
    for i in usable:found.setdefault(known(names[i]), []).append(i)
    def score(row):name, (mark, _), slots = row; return required(slots), len(slots), any(re.search(mark, names[i]) for i in usable)
    rows = [(name, t, matched(t[1], found, parent)) for name, t in TABLES.items()]; system, _, slots = max(rows, key=score)
    # A slot its system finds no bone for takes the one bone the other systems name for it.
    more = {}
    for name, _, other in rows:
        if name != system:
            for slot, b in other.items():more.setdefault(slot, set()).add(b)
    return system, joined(slots, {slot: b for slot, (b, *rest) in more.items() if not rest}, parent)
