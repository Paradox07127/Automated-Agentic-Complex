"""PMX files put together here, alone and in ZIPs, through the source and the reader to a Model."""
import io
import json
from pathlib import Path
import stat
import struct
import tempfile
import tracemalloc
from types import SimpleNamespace
import unittest
from unittest import mock
import warnings
import zipfile

import numpy as np

from test_model_import import BODY, CLOTH, base_rig, painted, png
from test_model_import_cloth import Work
from agentic_complex_build.mmd import morph
from agentic_complex_build.mmd.rotation import as_matrix
from agentic_complex_build.model_import import chains, cloth, cutout, face, kit, parts, pmx, rigid, skeleton, source, switches

NAMES = dict(hips='下半身', spine='上半身', head='頭', leftEye='左目', rightEye='右目',
             **{side+part: mark+name for side, mark in (('left', '左'), ('right', '右')) for part, name in dict(UpperArm='腕', LowerArm='ひじ', Hand='手首', UpperLeg='足', LowerLeg='ひざ', Foot='足首').items()})
CORNERS = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)], float)
# Clockwise from outside in the file's left-handed axes.
FACES = np.array([[0, 1, 3], [0, 3, 2], [4, 6, 7], [4, 7, 5], [0, 4, 5], [0, 5, 1], [2, 3, 7], [2, 7, 6], [0, 2, 6], [0, 6, 4], [1, 5, 7], [1, 7, 3]])


def text(s, encoding='utf-16-le'):data = s.encode(encoding); return struct.pack('<i', len(data))+data


class Figure:
    """BODY in a PMX file's axes and units, a box a bone; the test adds to its lists before bytes() writes it."""

    def __init__(self, widths=(1, 1, 1, 1, 1, 1), spare=0):
        self.widths = widths; self.names = ['センター']; self.bones = [('センター', (0, 8, 0), -1, None)]; self.vertices, self.triangles = [], []
        self.textures, self.morphs, self.bodies, self.joints = ['tex\\cloth.png'], [], [], []
        # By a bone's name: (what its IK brings to it, the bones that turn for it).
        self.iks = {}
        # (name, triangles, alpha) of materials that take the last triangles, and what is set of all.
        self.more = []; self.flags = 1
        # How many of the last triangles no material has.
        self.bare = 0
        for slot, (parent, place) in BODY.items():
            # The torso hangs beside the pelvis in the file.
            self.bone(NAMES[slot], np.array(place)*(1, 1, -1)/.08, NAMES[parent] if parent not in (None, 'hips') or slot.endswith('Leg') else 'センター')
        # Vertices no triangle uses, to push the numbers of the rest up.
        self.vertices += [((0, 10, 0), (0, struct.pack('<b' if widths[3] == 1 else '<h' if widths[3] == 2 else '<i', 1)))]*spare
        for name in NAMES.values():self.box(name)

    def index(self, i, kind):return struct.pack(('<b', '<h', '<i')[self.widths[kind].bit_length()-1], i)

    def vertex(self, i):return struct.pack(('<B', '<H', '<I')[self.widths[0].bit_length()-1], i)

    def bone(self, name, place, parent, append=None):
        """append: (the bone it takes a share of, the share, its flags when that is not of the turn alone)."""
        self.names.append(name); self.bones.append((name, tuple(place), self.names.index(parent), append))

    def box(self, name):
        """A box at a bone."""
        at = self.names.index(name); first = len(self.vertices); centre = self.bones[at][1]
        self.vertices += [(p*.5+centre, (0, self.index(at, 3))) for p in CORNERS]; self.triangles += (FACES+first).tolist(); return first

    def swing(self, name, place, parent, joined, spring=0, turn=.5, **body):
        """A bone with a body that swings, and the joint from body `joined` to it, which turns up to `turn` either way."""
        self.bone(name, place, parent); self.body(name, 1, **body); self.joints.append((joined, len(self.bodies)-1, spring, turn))

    mass = 1
    def body(self, name, mode, shape=0, size=(1, 1, 1), group=0, mask=0xffff):self.bodies.append((self.names.index(name), group, mask, shape, size, self.bones[self.names.index(name)][1], .5, mode))

    def bytes(self):
        out = b'PMX '+struct.pack('<f9B', 2., 8, 0, 0, *self.widths)+text('箱')+text('')+text('注释\r\n第二行')+text('')+struct.pack('<i', len(self.vertices))
        out += b''.join(struct.pack('<8f', *p, 0, 1, 0, .5, .5)+bytes([kind])+held+struct.pack('<f', 1) for p, (kind, held) in self.vertices)
        out += struct.pack('<i', 3*len(self.triangles))+b''.join(self.vertex(i) for t in self.triangles for i in t)+struct.pack('<i', len(self.textures))+b''.join(map(text, self.textures))
        rows = [('服', len(self.triangles)-self.bare-sum(n for _, n, _ in self.more), 1), *self.more]; out += struct.pack('<i', len(rows))
        for name, n, alpha in rows:out += text(name)+text('')+struct.pack('<4f3ff3fB4ff', 1, 1, 1, alpha, 0, 0, 0, 5, .5, .5, .5, self.flags, 0, 0, 0, 1, 1)+self.index(0, 1)+self.index(-1, 1)+b'\0\1\0'+text('')+struct.pack('<i', 3*n)
        out += struct.pack('<i', len(self.bones))
        for name, place, parent, append in self.bones:
            ik = self.iks.get(name); out += text(name)+text('')+struct.pack('<3f', *place)+self.index(parent, 3)
            out += struct.pack('<iH', 0, 0x1a | (append[2] if append and len(append) > 2 else 0x100 if append else 0) | (0x20 if ik else 0))+struct.pack('<3f', 0, -1, 0)
            if append:out += self.index(self.names.index(append[0]), 3)+struct.pack('<f', append[1])
            if ik:out += self.index(self.names.index(ik[0]), 3)+struct.pack('<ifi', 1, 1, len(ik[1]))+b''.join(self.index(self.names.index(n), 3)+b'\0' for n in ik[1])
        out += struct.pack('<i', len(self.morphs))+b''.join(text(name)+text('')+bytes([*(panel or [1]), kind])+struct.pack('<i', len(rows))+b''.join(rows) for name, kind, rows, *panel in self.morphs)
        out += struct.pack('<i', 1)+text('Root')+text('')+b'\1'+struct.pack('<i', 1)+b'\0'+self.index(0, 3)+struct.pack('<i', len(self.bodies))
        for bone, group, mask, shape, size, place, damping, mode in self.bodies:
            out += text('b')+text('')+self.index(bone, 3)+struct.pack('<BHB9f5fB', group, mask, shape, *size, *place, 0, 0, 0, self.mass, damping, damping, 0, .5, mode)
        out += struct.pack('<i', len(self.joints))+b''.join(text('j')+text('')+b'\0'+self.index(a, 5)+self.index(b, 5)+struct.pack('<24f', *[0]*3, *(tilt or [0]*3), *[0]*6, *(-np.broadcast_to(turn, 3)), *np.broadcast_to(turn, 3), *[0]*3, *np.broadcast_to(k, 3)) for a, b, k, turn, *tilt in self.joints)
        return out


def packed(files):
    """A ZIP of up to three (raw name bytes, data) whose names carry no UTF-8 flag."""
    blob = io.BytesIO()
    with zipfile.ZipFile(blob, 'w') as z:
        for k, (_, data) in enumerate(files):z.writestr(zipfile.ZipInfo('QZX'[k]*len(files[k][0])), data)
    out = blob.getvalue()
    for k, (name, _) in enumerate(files):out = out.replace(b'QZX'[k:k+1]*len(name), name)
    return out


class PmxImport(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.folder = Path(folder.name)

    def opened(self, name, data):path = self.folder/name; path.write_bytes(data); return source.open(path)

    def read(self, figure, picture=png(CLOTH)):
        (self.folder/'tex').mkdir(exist_ok=True); (self.folder/'tex/Cloth.PNG').write_bytes(picture); return pmx.read(self.opened('box.pmx', figure.bytes()), 'box.pmx')

    def test_the_figure_reads_in_every_index_width(self):
        """The last vertex has the number that means none in the file's other indices."""
        for width, last in ((1, 255), (2, 65535), (4, 65535)):
            boxes = 8*len(NAMES); figure = Figure((width, *[w for w in (1, 2, 4) if w != width], 4, 2, 1), spare=last+1-boxes); self.assertEqual(len(figure.vertices)-1, last)
            figure.morphs = [('あ', 1, [figure.vertex(last)+struct.pack('<3f', 0, -1, -1)])]; model = self.read(figure); mesh, = model.meshes
            self.assertEqual((len(mesh.positions), len(mesh.triangles)), (boxes, 12*len(NAMES))); at, moves = mesh.morphs['aa']
            self.assertEqual(at.tolist(), [boxes-1]); np.testing.assert_allclose(moves, [(0, -.08, .08)], atol=1e-6)
            corner = mesh.positions[mesh.triangles]; middle = corner.mean(1); centre = np.array([mesh.positions[t//8*8:t//8*8+8].mean(0) for t in mesh.triangles[:, 0]])
            self.assertGreater((np.cross(corner[:, 1]-corner[:, 0], corner[:, 2]-corner[:, 0])*(middle-centre)).sum(1).min(), 0)
            self.assertEqual(model.materials[0].color[0, 0].tolist(), [*CLOTH, 255]); self.assertEqual((model.info.name, model.info.comment, model.info.author, model.info.license), ('箱', '注释\r\n第二行', None, {}))

    def test_she_stands_on_the_rig_facing_as_it_does(self):
        model = self.read(Figure()); places = {s: model.bones[i].head for s, i in model.humanoid.items()}
        for slot, (_, place) in BODY.items():np.testing.assert_allclose(places[slot], place, atol=1e-6)
        self.assertEqual(model.bones[model.humanoid['spine']].parent, model.humanoid['hips'])
        nodes, slots = base_rig(); fit = skeleton.Fit(nodes, slots, model); self.assertLess(fit.at['leftHand'][0], 0); self.assertGreater(fit.at['rightHand'][0], 0)
        self.assertAlmostEqual(fit.placed(model.meshes[0])[:, 1].min(), 0, places=6)

    def test_a_file_with_bones_named_in_chinese_is_read(self):
        limbs = dict(UpperArm='大臂', LowerArm='小臂', Hand='手', UpperLeg='大腿', LowerLeg='小腿', Foot='脚')
        with mock.patch.dict(NAMES, spine='腰部', hips='骨盆', head='头', leftEye='左眼', rightEye='右眼', **{side+part: mark+name for side, mark in (('left', '左'), ('right', '右')) for part, name in limbs.items()}):
            model = self.read(Figure()); self.assertEqual({s: model.bones[model.humanoid[s]].name for s in BODY if s != 'hips'}, {s: n for s, n in NAMES.items() if s != 'hips'})

    def test_bodies_become_springs_and_colliders(self):
        figure = Figure(); figure.body('下半身', 0, 1, (2, .5, .7)); figure.body('頭', 0, group=3)
        for k, x in enumerate((-1, 1)):
            for i in range(2):
                figure.swing(f'裾{k}_{i}', (x, 9-i, -1), f'裾{k}_{i-1}' if i else '下半身', len(figure.bodies)-1 if i else 0, 10, group=1, mask=0xfff7); figure.box(f'裾{k}_{i}')
        # A joint across the two strands.
        figure.joints.append((3, 5, 0, .5)); figure.swing('髪', (0, 16, 1), '頭', 1); figure.box('髪'); model = self.read(figure); skirt = [s for s in model.springs if s.name.startswith('裾')]
        self.assertEqual([[model.bones[b].name for b in s.bones] for s in model.springs], [[f'裾{k}_0', f'裾{k}_1', f'裾{k}_1_tip'] for k in range(2)]+[['髪', '髪_tip']])
        self.assertEqual([s.ring for s in model.springs], [0, 0, None]); self.assertEqual([s.colliders for s in skirt], [[0], [0]])
        box = model.colliders[0]; self.assertAlmostEqual(box.radius, .6*.08); np.testing.assert_allclose(abs(box.end-box.start), (2*1.4*.08, 0, 0), atol=1e-6)
        self.assertGreater(skirt[0].stiffness[0], model.springs[2].stiffness[0]); np.testing.assert_allclose(1-(1-skirt[0].drag)**60, .5, atol=1e-6)

    def test_what_the_user_takes_is_told_by_the_names_of_the_bones(self):
        """Hair, what is worn and what hangs on it; a bone without a word of its own goes by the one it hangs on. Skirts, breasts and what no name tells are no hold."""
        figure = Figure(); figure.body('頭', 0); figure.body('下半身', 0); told = dict(髪1='hair', 先='hair', 尻尾='hair', 鈴='hung', リボン='hung', マント='worn', スカート=None, 胸=None, 芯=None)
        for k, name in enumerate(told):figure.swing(name, (k-4, 15, 1), '髪1' if name == '先' else '頭', 2 if name == '先' else 0); figure.box(name)
        m = self.read(figure); fit = skeleton.Fit(*base_rig(), m); work = Work(); rigid.write(work, m, fit); bone = {fit.own[i]: b.name for i, b in enumerate(m.bones) if i in fit.own}
        self.assertEqual({bone[b['node']]: b.get('grip') for b in work.files[rigid.FILE]['bodies'] if b['writes']}, told)

    def test_bodies_and_joints_reach_the_player_as_the_file_has_them(self):
        """A chain whose bodies the file sets, one of them on a bone no skin hangs on, and a bone that takes a share of one's swing."""
        figure = Figure(); figure.body('頭', 0, shape=2, size=(1, 2, 0), group=3, mask=0xfff0); figure.swing('髪1', (1, 17, 1), '頭', 0, 40, .25); figure.swing('髪2', (1, 15, 1), '髪1', 1); figure.box('髪2')
        figure.bone('飾り', (1, 16, 2), '髪1', ('髪2', .5)); figure.box('飾り'); figure.bone('滑り', (1, 16, 3), '髪1', ('髪2', .5, 0x200)); figure.box('滑り'); figure.swing('芯', (0, 5, 0), '下半身', 0); m = self.read(figure); fit = skeleton.Fit(*base_rig(), m); work = Work()
        bar = cloth.Shape(0, (-.2, .4, .1), (.2, .4, .1), (.04, .04), 'seat')
        with mock.patch.object(rigid, 'seats', return_value=[(bar, ['sit'])]):rigid.write(work, m, fit)
        doc = work.files[rigid.FILE]; bone = {b.name: i for i, b in enumerate(m.bones)}; head, one, two, core, seat = doc['bodies']; joint = doc['joints'][0]
        self.assertEqual([b['node'] for b in (head, one, two)], [fit.slots['head'], fit.own[bone['髪1']], fit.own[bone['髪2']]]); self.assertEqual([(b['mode'], b['writes']) for b in doc['bodies']], [(0, False), (1, True), (1, True), (1, False), (0, False)])
        self.assertEqual((head['shape'], head['size'], head['group'], head['mask'], one['mass'], one['linearDamping'], one['friction']), (2, [1, 2, 0], 3, 0xfff0, 1, .5, .5))
        # The player reads the same of a seat as of any body, but whom it meets.
        self.assertEqual({*head}-{*seat}, {'group', 'mask'}); self.assertEqual((seat['node'], seat['clips']), (0, ['sit'])); np.testing.assert_allclose((*seat['size'], *seat['p'], *as_matrix(np.array(seat['q']))[:, 1]), (.5, 5, 0, 0, 5, 1.25, 1, 0, 0), atol=1e-6)
        # Places are the rig's, in the file's unit: over the bone each hangs on; the joint keeps its limits and springs.
        for b in (one, two):np.testing.assert_allclose(b['p'], fit.bind[b['node']][:3, 3]/.08, atol=1e-5); np.testing.assert_allclose(doc['nodes'][b['node']]['p'], b['p'], atol=1e-5)
        self.assertEqual((joint['a'], joint['b'], joint['turnLow'], joint['turnHigh'], joint['moveLow'], joint['turnSpring']), (0, 1, [-.25]*3, [.25]*3, [0]*3, [40]*3))
        self.assertEqual(doc['appends'], [dict(node=fit.own[bone[name]], source=two['node'], above=one['node'], share=.5, turns=turns, moves=not turns) for name, turns in (('飾り', True), ('滑り', False))]); self.assertNotIn('copies', doc)
        self.assertEqual([work.files[cloth.FILE][k] for k in ('teams', 'boneTurns', 'ribbonDrivers', 'attachmentRebinds')], [[]]*4); self.assertEqual([r['file'] for r in work.pack['interaction']['data']], [rigid.FILE, cloth.FILE])
        still = Figure(); still.body('頭', 0); self.assertIsNone(self.read(still).rigid)
        # Nor does a body that hangs on no bone move her, while one whose numbers are broken leaves the others to.
        still.bodies.append((-1, *still.bodies[0][1:7], 1)); self.assertIsNone(self.read(still).rigid)
        light = Figure(); light.body('頭', 0); light.swing('髪', (0, 16, 1), '頭', 0); light.box('髪'); light.mass = 0; m = self.read(light); self.assertIsNone(m.rigid); self.assertTrue(m.springs)
        figure.bodies.append((*figure.bodies[0][:6], float('nan'), 0)); m = self.read(figure); work = Work(); rigid.write(work, m, skeleton.Fit(*base_rig(), m)); json.dumps(work.files[rigid.FILE], allow_nan=False)

    def test_a_model_on_the_base_s_skeleton_rests_on_its_cloth(self):
        """The bodies keep nodes of their own, which copy the base's where the bodies rest; what the base has not swings there by springs."""
        nodes, slots = base_rig(); nodes.append(dict(nodes[-1], index=len(nodes), parent=len(nodes)-1, path=nodes[-1]['path']+'/tail_jnt', source_id='tail', position=[0., .2, 0]))
        figure = Figure(); figure.body('頭', 0); top = np.array(BODY['head'][1])/.08
        for name, up, parent, joined in (('hair_jnt', .1, '頭', 0), ('tail_jnt', .2, 'hair_jnt', 1)):figure.swing(name, top+(0, up/.08, 0), parent, joined); figure.box(name)
        figure.swing('帯1', top+(2, 0, 0), '頭', 0); figure.swing('帯2', top+(2, -2, 0), '帯1', 3); figure.box('帯1'); figure.box('帯2'); m = self.read(figure); bone = {b.name: i for i, b in enumerate(m.bones)}
        plain = Work(); rigid.write(plain, m, skeleton.Fit(*base_rig(), m)); fit = skeleton.Fit(nodes, slots, m); work = Work()
        with mock.patch.object(cloth, 'games', lambda work, fit: dict(teams=[dict(name='game')])):rigid.write(work, m, fit)
        doc = work.files[rigid.FILE]; self.assertEqual([(r['node'], r['source']) for r in doc['copies']][:2], [(fit.own[bone[n]], len(nodes)-2+k) for k, n in enumerate(('hair_jnt', 'tail_jnt'))]); self.assertEqual(doc['own'], len(nodes))
        # The bodies are where they are without the base's bones, and those stand at the model's.
        for a, b in zip(doc['bodies'], plain.files[rigid.FILE]['bodies']):np.testing.assert_allclose(a['p'], b['p'])
        for r in doc['copies'][:2]:np.testing.assert_allclose(fit.bind[r['node']][:3, 3], fit.bind[r['source']][:3, 3], atol=1e-6)
        rest, turns = (work.files[f]['teams'] for f in (cloth.FILE, rigid.TURNS)); self.assertEqual((turns, rest[0]['name']), ([], 'game')); self.assertEqual([[b['bone'].split('_', 2)[2] for b in t['bones'] if b['attribute'] == 'Move'][0] for t in rest[1:]], ['帯2'])
        self.assertFalse(fit.kept(copied=False)[-1]); self.assertTrue(fit.kept()[-1])
        # A bone counts once and one of her body not at all; where most of what swings is none of the base's, the bodies have it always.
        figure.body('帯1', 1); figure.body('帯2', 1); figure.body('下半身', 1); m = self.read(figure); self.assertTrue(skeleton.Fit(nodes, slots, m).copies)
        figure.swing('帯3', top+(2, -4, 0), '帯2', 4); figure.box('帯3'); m = self.read(figure); fit = skeleton.Fit(nodes, slots, m); work = Work(); rigid.write(work, m, fit)
        self.assertEqual((fit.copies, fit.game), ({}, {})); self.assertNotIn(rigid.TURNS, work.files); self.assertNotIn('copies', work.files[rigid.FILE])

    def test_what_a_chain_adds_to_the_base_s_swings_on_by_springs(self):
        """A chain that starts as the base's and goes on as the model's own, and a bone that turns with a copied one the bodies leave."""
        nodes, slots = base_rig(); nodes.append(dict(nodes[-1], index=len(nodes), parent=len(nodes)-1, path=nodes[-1]['path']+'/tail_jnt', source_id='tail', position=[0., .2, 0]))
        figure = Figure(); figure.body('頭', 0); top = np.array(BODY['head'][1])/.08
        for k, (name, at, parent) in enumerate((('hair_jnt', (0, .1, 0), '頭'), ('tail_jnt', (0, .2, 0), 'hair_jnt'), ('房1', (.3, .2, 0), 'tail_jnt'), ('房2', (.6, .2, 0), '房1'))):figure.swing(name, top+np.array(at)/.08, parent, k); figure.box(name)
        m = self.read(figure); fit = skeleton.Fit(nodes, slots, m); work = Work(); bone = {b.name: i for i, b in enumerate(m.bones)}
        with mock.patch.object(cloth, 'games', lambda work, fit: dict(teams=[])):rigid.write(work, m, fit)
        self.assertEqual({*fit.copies} & {*bone.values()}, {bone['hair_jnt'], bone['tail_jnt']}); moves = [b['bone'].split('_', 2)[2] for t in work.files[cloth.FILE]['teams'] for b in t['bones'] if b['attribute'] == 'Move']
        self.assertIn('房2', moves); self.assertNotIn('tail_jnt', moves); self.assertEqual(work.files[rigid.TURNS]['teams'], [])

    def test_a_locked_joint_holds_harder_than_a_free_one(self):
        figure = Figure(); figure.body('頭', 0)
        for name, x, turn, spring in (('耳', 1, 0, 0), ('髪', -1, .5, 1000)):figure.swing(name, (x, 17, 0), '頭', 0, spring, turn); figure.box(name)
        held = {s.name: s.stiffness[0] for s in self.read(figure).springs}; self.assertGreater(held['耳'], 2*held['髪'])

    def test_a_joint_across_a_cloth_does_not_limit_how_far_its_chains_bend(self):
        figure = Figure(); figure.body('頭', 0)
        for name, x, turn in (('髪', 1, .2), ('帯', -1, .4)):figure.swing(name, (x, 17, 0), '頭', 0, 0, turn); figure.box(name)
        figure.joints.append((1, 2, 0, .01)); limits = {s.name: s.limit[0] for s in self.read(figure).springs}
        self.assertAlmostEqual(limits['髪'], np.degrees(.2), 3); self.assertAlmostEqual(limits['帯'], np.degrees(.4), 3)

    def test_a_breast_swings_what_the_file_ties_to_it_as_far_as_its_joints_allow(self):
        figure = Figure(); figure.body('上半身', 0); figure.bone('左胸上', (1, 14, -1), '上半身'); figure.body('左胸上', 1); figure.joints.append((0, 1, 0, .1))
        # No skin hangs on the bone that swings; two bodies are its, and MikuMikuDance leaves it as the last has it.
        figure.bone('左胸', (1, 14, -2), '上半身'); figure.body('左胸', 1, size=(3, 1, 1)); figure.body('左胸', 1, size=(.5, 1, 1)); figure.joints += [(0, 2, 0, 0), (1, 3, (100, 0, 0), (.2, 0, 0))]
        figure.bone('左胸D', (1, 14, -1), '上半身', ('左胸', .7)); figure.bone('左胸先', (1, 14, -2), '左胸D'); figure.box('左胸先'); model = self.read(figure); named = {b.name: i for i, b in enumerate(model.bones)}
        spring, = model.springs; self.assertEqual([model.bones[b].name for b in spring.bones], ['左胸', '左胸_tip']); self.assertEqual([(c.bone, c.source, round(c.weight, 5)) for c in model.constraints], [(named['左胸D'], named['左胸'], .7)])
        self.assertAlmostEqual(spring.radius[0], .5*.08, 6); self.assertAlmostEqual(spring.limit[0], np.degrees(.3), 3)
        # Its spring is the one about the axis it turns on.
        length = float(np.linalg.norm(model.bones[spring.bones[1]].head-model.bones[spring.bones[0]].head)); self.assertAlmostEqual(spring.stiffness[0], pmx.stiffness(100, length), 5)

    def test_a_bone_swings_as_far_as_the_axes_across_it_allow(self):
        # A bone here points down. One turned the wrong way round is free; the tilt lays the joint's X along the bone.
        for turn, tilt, limit in (((.2, -1, 0), (), .2), ((.1, .5, .2), (), .2), ((-1, .2, .2), (), np.pi), ((0, .2, 0), (), 0), ((-1, .2, .1), (0, 0, np.pi/2), .2)):
            with self.subTest(turn=turn, tilt=tilt):
                figure = Figure(); figure.body('上半身', 0); figure.swing('左胸', (1, 14, -1), '上半身', 0); figure.box('左胸'); figure.joints[0] = (0, 1, 0, turn, *tilt)
                self.assertAlmostEqual(self.read(figure).springs[0].limit[0], np.degrees(limit), 3)
        # It leans 40 degrees from the one axis the joint turns about, and goes round it on a cone.
        figure.joints[0] = (0, 1, 0, (0, .5, 0), 0, 0, np.radians(40)); self.assertAlmostEqual(self.read(figure).springs[0].limit[0], np.degrees(2*np.arcsin(np.sin(np.radians(40))*np.sin(.25))), 3)

    def test_a_breast_another_loose_body_ties_to_her_keeps_its_least_limit(self):
        figure = Figure(); figure.body('上半身', 0); figure.bone('横', (1, 14, -.5), '上半身'); figure.body('横', 1); figure.swing('左胸', (1, 14, -1), '上半身', 0); figure.box('左胸')
        figure.joints = [(0, 1, 0, (0, .5, 0)), (1, 2, 0, (0, .5, 0))]; self.assertLess(self.read(figure).springs[0].limit[0], 1)
        # Joints that give nowhere on the way to her set no limit, whatever turns below it.
        figure = Figure(); figure.body('上半身', 0); figure.bone('横', (1, 14, 0), '上半身'); figure.body('横', 0); figure.swing('髪', (1, 14, -1), '上半身', 1, 0, 0); figure.swing('髪先', (1, 13, -1), '髪', 2, 0, .5); figure.box('髪先')
        self.assertEqual(self.read(figure).springs[0].limit[0], 180)

    def test_a_joint_written_from_the_far_end_gives_its_spring_to_what_moves(self):
        held = []
        for ends in ((0, 1), (1, 0)):
            figure = Figure(); figure.body('上半身', 0); figure.swing('左胸', (1, 14, -1), '上半身', 0); figure.box('左胸'); figure.joints = [(*ends, 100, .2)]; held.append(self.read(figure).springs[0].stiffness[0])
            # So does one to a body beside it that stays with her.
            figure.bone('留め', (1, 14, 0), '上半身'); figure.body('留め', 0); figure.joints = [(2*ends[0], ends[1], 100, .2) if ends[1] else (1, 2, 100, .2)]; held.append(self.read(figure).springs[0].stiffness[0])
        for stiffness in held:self.assertAlmostEqual(stiffness, held[0])

    def test_a_chain_no_skin_hangs_on_swings_whole_for_what_takes_its_turn(self):
        figure = Figure(); figure.body('上半身', 0); figure.swing('左胸', (1, 14, -1), '上半身', 0); figure.swing('左胸先', (1, 13, -1), '左胸', 1); figure.bone('左胸D', (1, 13, -1), '上半身', ('左胸先', .7)); figure.box('左胸D'); model = self.read(figure)
        self.assertEqual([[model.bones[b].name for b in s.bones] for s in model.springs], [['左胸', '左胸先', '左胸先_tip']])

    def test_what_hangs_on_the_side_of_a_swinging_bone_does_not_steer_it(self):
        # A bone here ends a unit below its head: the strap sits by the head, the strand goes on from the end.
        for name, place, chains in (('紐', (1, 14, -2.1), [['左胸', '左胸_tip'], ['紐', '紐_tip']]), ('髪', (1, 13, -2), [['左胸', '髪', '髪_tip']])):
            figure = Figure(); figure.body('上半身', 0); figure.swing('左胸', (1, 14, -2), '上半身', 0); figure.box('左胸'); figure.swing(name, place, '左胸', 1); figure.box(name); model = self.read(figure)
            self.assertEqual([[model.bones[b].name for b in s.bones] for s in model.springs], chains)
        # So it stays in what is written, where the one it hangs on is the second of its chain.
        figure = Figure(); figure.body('上半身', 0); figure.swing('左胸', (1, 14, -2), '上半身', 0); figure.swing('左胸先', (1, 13, -2), '左胸', 1); figure.box('左胸先'); figure.bone('結び', (1, 13, -2.1), '左胸先'); figure.swing('紐', (1, 13, -2.2), '結び', 2); figure.box('紐')
        work = Work(); model = self.read(figure); cloth.write(work, model, skeleton.Fit(*base_rig(), model))
        self.assertEqual([(t['name'], [b['bone'].split('_', 2)[2] for b in t['bones']]) for t in work.files[cloth.FILE]['teams']], [('VRM_Bust_1', ['左胸', '左胸先', '左胸先_tip']), ('VRM_Belt_1', ['紐', '紐_tip'])])

    def test_a_strand_swings_with_the_bone_it_hangs_on_only_where_a_joint_ties_them(self):
        # The strand goes on from the breast's end; body 0 is the torso's, 1 the breast's.
        for ties, chains in (((0,), [['左胸', '左胸_tip'], ['髪', '髪_tip']]), ((0, 1), [['左胸', '髪', '髪_tip']])):
            with self.subTest(ties=ties):
                figure = Figure(); figure.body('上半身', 0); figure.swing('左胸', (1, 14, -2), '上半身', 0); figure.box('左胸'); figure.swing('髪', (1, 13, -2), '左胸', ties[0]); figure.box('髪'); figure.joints += [(i, 2, 0, .5) for i in ties[1:]]
                model = self.read(figure); self.assertEqual(sorted([model.bones[b].name for b in s.bones] for s in model.springs), chains); self.assertEqual(model.bones[next(i for i, b in enumerate(model.bones) if b.name == '髪')].parent, next(i for i, b in enumerate(model.bones) if b.name == '左胸'))

    def test_a_ball_swings_by_its_middle(self):
        figure = Figure(); figure.body('上半身', 0); figure.swing('左胸', (1, 14, -1), '上半身', 0); figure.box('左胸'); figure.bodies[-1] = (*figure.bodies[-1][:5], (1, 14, -2), *figure.bodies[-1][6:])
        model = self.read(figure); np.testing.assert_allclose(model.bones[model.springs[0].bones[-1]].head, np.array((1, 14, -2))*pmx.AXES*.08, atol=1e-6)

    def test_a_morph_that_shows_or_hides_materials_is_a_switch(self):
        figure = Figure(); figure.box('頭'); figure.box('頭'); figure.more = [('上着', 12, 1), ('照れ', 12, 0)]
        def morph(name, *rows):return name, 8, [figure.index(i, 2)+struct.pack('<B28f', 1, 0, 0, 0, alpha, *[0]*24) for i, alpha in rows]
        # The third shows what the second does, and the last is a heading of the list.
        figure.morphs = [morph('脱上着', (1, -1)), morph('照れ', (2, 1)), morph('赤面', (2, 1)), morph('--服--')]; model = self.read(figure)
        self.assertEqual([(s.name, s.shows, s.hides) for s in model.switches], [('脱上着', [], [1]), ('照れ', [2], [])])
        self.assertEqual(model.materials[2].factor[3], 1); self.assertIn(2, {m.material for m in model.meshes}); self.assertEqual((model.left_out, model.variants), ([], []))

    def test_bones_that_take_each_others_turns_across_two_branches_are_read(self):
        """Joining one pair must not hang the other in a ring."""
        figure = Figure(); place = (0, 17, 1)
        for name, parent, source in (('枝1', '頭', '枝4'), ('枝2', '枝1', None), ('枝3', '頭', '枝2'), ('枝4', '枝3', None)):
            figure.names.append(name); figure.bones.append((name, place, figure.names.index(parent), source and (source, 1))); figure.box(name)
        bones = self.read(figure).bones; at = {b.name: i for i, b in enumerate(bones)}; self.assertNotIn('枝1', at); self.assertEqual([bones[at[a]].parent for a in ('枝4', '枝2')], [at['枝3'], at['枝4']])

    def test_a_bone_that_takes_the_turn_of_one_above_it_once_more_stays_its_own(self):
        for above in '根', '間':
            figure = Figure(); figure.bone('根', (0, 17, 1), '頭'); figure.box('根'); figure.bone('間', (0, 17, 1), '根'); figure.box('間'); figure.bone('倍', (0, 17, 1), above, ('根', 1)); figure.box('倍')
            model = self.read(figure); at = {b.name: i for i, b in enumerate(model.bones)}; self.assertIn('倍', at)
            self.assertIn((at['倍'], at['根'], 1), [(c.bone, c.source, round(c.weight, 3)) for c in model.constraints])

    def test_expressions_of_one_name_keep_their_own_part_and_name(self):
        figure = Figure(); first = 8*list(NAMES.values()).index('頭'); rows = lambda k: [figure.vertex(first)+struct.pack('<3f', 0, -.1*k, 0)]
        figure.morphs = [('口', 8, [figure.index(0, 2)+struct.pack('<B28f', 0, *[1]*28)], 1), ('口', 1, rows(1), 3), ('笑', 1, rows(2), 2), ('笑', 1, rows(3), 3), ('笑_2', 1, rows(4), 1)]
        model = self.read(figure); mesh, = model.meshes; self.assertEqual({n: (round(float(-mesh.morphs[key][1][0, 1])/.008), part) for n, (key, part) in model.morphs.items()}, {'口': (1, 'mouth'), '笑': (2, 'eye'), '笑_3': (3, 'mouth'), '笑_2': (4, 'brow')})

    def test_triangles_without_a_material_are_told_of(self):
        figure = Figure(); self.assertEqual(self.read(figure).left_out, []); figure.bare = 12; model = self.read(figure); self.assertEqual(model.left_out, ['damaged:箱']); self.assertEqual(len(model.meshes[0].triangles), 12*(len(NAMES)-1))

    def test_a_switch_may_take_off_a_part_of_what_another_shows(self):
        figure = Figure(); figure.box('頭'); figure.box('頭'); figure.more = [('紐1', 12, 0), ('紐2', 12, 0)]; row = lambda m, alpha: figure.index(m, 2)+struct.pack('<B28f', 1, *[0]*3, alpha, *[0]*24)
        figure.morphs = [('紐1-', 8, [row(1, -1)]), ('紐+', 8, [row(1, 1), row(2, 1)])]; model = self.read(figure)
        self.assertEqual([(s.name, s.shows, s.hides) for s in model.switches], [('紐1-', [], [1]), ('紐+', [1, 2], [])]); self.assertEqual([s['name'] for s in switches.read(model)[0]], ['紐1-', '紐+'])

    def test_a_model_of_which_only_switches_show_anything_is_refused(self):
        figure = Figure(); figure.more = [('全部', len(figure.triangles), 0)]; figure.morphs = [('表示', 8, [figure.index(1, 2)+struct.pack('<B28f', 1, 0, 0, 0, 1, *[0]*24)])]; model = self.read(figure)
        self.assertEqual([s.shows for s in model.switches], [[1]])
        with self.assertRaisesRegex(ValueError, '^unsupported_model:no_mesh'):parts.decide(model)

    def looks(self, *morphs, picture=png(CLOTH)):
        """(the model of a figure with a coat that the morphs change, material -> the values of the switches it is drawn under, its Parts by material)."""
        figure = Figure(); first = figure.box('頭'); figure.more = [('上着', 12, 1)]; figure.flags |= pmx.OUTLINED; figure.morphs = [m(figure, first) for m in morphs]; model = self.read(figure, picture)
        chains.grow(model); decided = parts.decide(model); count = len(model.meshes); before = [m.uvs.copy() for m in model.meshes]; told = kit.levels(model, model.materials, decided); made, (_, measured, _) = kit.parts(model, decided)
        # What only a switch shows has no say in how the rest looks.
        self.assertEqual(repr(measured), repr(told)); [np.testing.assert_array_equal(m.uvs, b) for m, b in zip(model.meshes[:count], before)]
        return model, switches.read(model)[1], {p.material: p for p in made}

    @staticmethod
    def moved(name, x, y):return lambda figure, first: (name, 3, [figure.vertex(first+k)+struct.pack('<4f', x, y, 0, 0) for k in range(8)])

    @staticmethod
    def painted(name, adds, **numbers):
        at = dict(diffuse=0, specular=4, ambient=8, line=11, picture=16); values = [0. if adds else 1.]*28
        for k, v in numbers.items():values[at[k]:at[k]+len(v)] = v
        return lambda figure, first: (name, 8, [figure.index(1, 2)+struct.pack('<B28f', adds, *values)])

    def test_a_morph_that_moves_the_picture_is_a_switch(self):
        model, conditions, made = self.looks(self.moved('破', .5, 0), self.moved('切換', 0, -.5)); torn, other = (s['id'] for s in switches.read(model)[0]); self.assertEqual(model.left_out, [])
        places = {tuple(conditions[m][k][0] for k in (torn, other)): model.meshes[p.pieces[0][0]].uvs[0].tolist() for m, p in made.items() if m in conditions}
        # Each on its own and both at once, as the file adds them up.
        self.assertEqual(places, {(0, 0): [.5, .5], (1, 0): [1., .5], (0, 1): [.5, 0.], (1, 1): [1., 0.]}); self.assertNotIn(0, conditions)

    def test_a_switch_keeps_its_id_in_a_rebuild_that_finds_one_more_before_it(self):
        more = lambda figure, first: ('歪', 3, [figure.vertex(first)+struct.pack('<4f', 1, 0, 0, 0)]); hat = self.painted('帽子', 1, diffuse=(0, 0, 0, -1)); old = switches.read(self.looks(hat)[0])[0]
        model = self.looks(more, hat)[0]; self.assertEqual([s.name for s in model.switches], ['歪', '帽子']); settings, conditions, _ = switches.read(model, old)
        self.assertEqual([(s['id'], s['name']) for s in settings], [('setting', '帽子'), ('setting_2', '歪')]); self.assertEqual(conditions[1]['setting'], [0])
        # An id is not given again once its switch is gone.
        self.assertEqual([s['id'] for s in switches.read(self.looks(more)[0], old)[0]], ['setting_2'])

    def test_a_picture_that_moves_by_whole_ones_is_stretched_where_a_corner_stays(self):
        """It repeats, so only a triangle that moves by them as a whole looks as before."""
        corner = lambda *ways: lambda figure, first: ('歪', 3, [figure.vertex(first+k)+struct.pack('<4f', way, 0, 0, 0) for k, way in enumerate(ways)])
        for ways in ((1,), (1, .5)):
            model, conditions, made = self.looks(corner(*ways)); self.assertEqual(model.left_out, []); changed = next(p for m, p in made.items() if 1 in next(iter(conditions.get(m, {}).values()), ()))
            self.assertEqual(model.meshes[changed.pieces[0][0]].uvs[:, 0].tolist(), [.5+w for w in (*ways, *[0]*(8-len(ways)))])
        model, conditions, _ = self.looks(corner(*[1]*8)); self.assertEqual((model.left_out, conditions), (['uv_morph:歪'], {}))

    def test_the_copies_of_a_part_do_not_thicken_what_cloth_lies_on(self):
        def held(model):bones = range(len(model.bones)); return [len(cloth.body(model, SimpleNamespace(carriers=lambda _: np.array(bones), follows={}, copies={}, own={}, placed=lambda m: m.positions), {})[0])]+[
            cloth.hems(model, SimpleNamespace(own={b: b for b in bones}, placed=lambda m: m.positions, heads=[b.head for b in model.bones]))]
        with mock.patch.object(kit, 'varied', lambda model, made: made):plain = held(self.looks(self.moved('柄', .5, 0))[0])
        self.assertEqual(held(self.looks(self.moved('柄', .5, 0))[0]), plain)

    def test_a_soft_part_stays_soft_where_its_picture_moves(self):
        model, conditions, made = self.looks(self.moved('切換', .75, 0), picture=png((*CLOTH, 255), (*CLOTH, 128))); self.assertEqual([(model.materials[m].alpha, p.kind) for m, p in made.items() if m in conditions], [('blend', 'glass')]*2)

    def test_a_morph_that_changes_a_colour_is_a_switch(self):
        model, conditions, made = self.looks(self.painted('赤', 1, diffuse=(1, -1, -1), ambient=(1, -1, -1)), self.painted('薄く', 0, diffuse=(1, 1, 1, .5))); red, thin = (s['id'] for s in switches.read(model)[0])
        seen = {tuple(conditions[m][k][0] for k in (red, thin)): (model.materials[m].factor.round(3).tolist(), p.kind) for m, p in made.items() if m in conditions}
        self.assertEqual({k: v[0][3] for k, v in seen.items()}, {(0, 0): 1, (1, 0): 1, (0, 1): .5, (1, 1): .5}); self.assertEqual([seen[k][0][:3] for k in ((1, 0), (1, 1))], [[1, 0, 0]]*2)
        self.assertEqual({k: v[1] == 'glass' for k, v in seen.items()}, {(0, 0): False, (1, 0): False, (0, 1): True, (1, 1): True})

    def test_a_part_made_see_through_is_drawn_once_however_many_kinds_it_was_split_in(self):
        """The player refuses the switches of a look in which two pieces have one name."""
        figure = Figure(); figure.box('頭'); figure.more = [('上着', 12, 1)]; figure.morphs = [self.painted('薄く', 0, diffuse=(1, 1, 1, .5))(figure, 0)]; model = self.read(figure); half = np.arange(12) < 6
        made = kit.varied(model, [kit.Part('skin1', 'skin', 1, [(1, half, None)]), kit.Part('cloth1', 'cloth', 1, [(1, ~half, None)])])
        self.assertEqual([(p.name, sum(m.sum() for _, m, _ in p.pieces)) for p in made], [('skin1', 6), ('glass2', 12), ('cloth1', 6)])

    def test_hair_and_eyes_made_see_through_are_drawn_so(self):
        for name, kind in (('髪', 'glass'), ('瞳', 'overlay')):
            with self.subTest(name):
                figure = Figure(); figure.box('頭'); figure.more = [(name, 12, 1)]; figure.morphs = [self.painted('赤', 0, diffuse=(1, 0, 0, 1))(figure, 0), self.painted('薄く', 0, diffuse=(1, 1, 1, .75))(figure, 0)]
                model = self.read(figure); chains.grow(model); made, told = kit.parts(model, parts.decide(model)); kit.paint(model, told); plain, *looks = [p for p in made if model.materials[p.material].name == name]
                self.assertEqual({round(float(model.materials[p.material].factor[3]), 2): p.kind for p in looks}, {1: plain.kind, .75: kind})
                [self.assertNotEqual(p.textures['_BaseMap'].data, plain.textures['_BaseMap'].data) for p in looks]

    def test_a_lens_without_a_picture_is_painted(self):
        figure = Figure(); figure.box('頭'); figure.more = [('glass', 12, .5)]; figure.textures = ['gone.png']; model = self.read(figure); made, told = kit.parts(model, parts.decide(model)); kit.paint(model, told)
        self.assertEqual([p.kind for p in made if p.material == 1], ['glass']); self.assertTrue(all(p.textures for p in made))

    def test_a_morph_that_changes_a_picture_or_a_line_is_a_switch(self):
        model, conditions, made = self.looks(self.painted('無地', 0, picture=(1, 1, 1, 0)), self.painted('線無し', 1, line=(0, 0, 0, -1)))
        on = {tuple(v[0] for v in conditions[m].values()): model.materials[m] for m in made if m in conditions}; self.assertEqual(len(on), 4)
        # A picture whose share is 0 leaves the plain colour.
        self.assertTrue((on[1, 0].color[..., :3] == 255).all()); self.assertFalse((on[0, 0].color[..., :3] == 255).all()); self.assertEqual({k: m.outlined for k, m in on.items()}, {(0, 0): True, (1, 0): True, (0, 1): False, (1, 1): False})

    def worn(self, *morphs, more):
        """(the model of a figure with the materials `more`, of a box at her head each, {its name: (its first vertex's x on the picture, its green, rounded)} of each that
        shows while the switches named are on)."""
        figure = Figure(); first = [figure.box('頭') for _ in more]; figure.more = [(name, 12, alpha) for name, alpha in more]; figure.morphs = [m(figure, first) for m in morphs]; model = self.read(figure)
        made, _ = kit.parts(model, parts.decide(model)); settings, conditions, _ = switches.read(model); ids = {s['name']: s['id'] for s in settings}
        def drawn(*on):
            on = {ids[n] for n in on}; chosen = [p for p in made if (c := conditions.get(p.material, {})) is not False and all((k in on) in v for k, v in c.items())]; looks = {p.material for p in chosen}; self.assertEqual(len({model.materials[m].name for m in looks}), len(looks))
            return {model.materials[p.material].name: (round(float(model.meshes[p.pieces[0][0]].uvs[0, 0]), 2), round(float(model.materials[p.material].factor[1]), 2)) for p in chosen if p.material}
        return model, drawn

    SHOW = dict(diffuse=(0, 0, 0, 1)); RED = dict(diffuse=(1, 0, 0, 1), ambient=(1, 0, 0))

    @staticmethod
    def group(name, *rows):return lambda figure, first: (name, 0, [figure.index(i, 4)+struct.pack('<f', share) for i, share in rows])

    def test_a_group_shows_a_part_the_way_it_changes_it_besides(self):
        """The hat has a switch of its own; the group shows it too, red and with its picture moved."""
        hat = [self.painted('帽', 1, **self.SHOW), self.painted('赤', 0, **self.RED), self.moved_of(0, '柄', .25)]; up = lambda figure, first: ('上移', 2, [figure.index(0, 3)+struct.pack('<7f', 0, .1, 0, 0, 0, 0, 1)])
        for name, more in (('平', ()), ('高', ((3, 1),))):
            with self.subTest(name):
                model, drawn = self.worn(*hat, up, self.group('一式', (0, 1), (1, 1), (2, 1), *more), more=[('帽子', 0)]); self.assertEqual(model.left_out, []); self.assertEqual([s.name for s in model.switches], ['帽', '赤', '柄', '一式'])
                white = drawn('帽')['帽子'][1]; self.assertEqual(drawn(), {}); self.assertEqual((drawn('帽'), drawn('帽', '柄')), ({'帽子': (.5, white)}, {'帽子': (.75, white)})); red = drawn('帽', '赤', '柄')['帽子']; self.assertEqual(red, (.75, 0))
                for on in (['一式'], ['一式', '帽']):self.assertEqual(drawn(*on), {'帽子': red})

    @staticmethod
    def moved_of(n, name, x):return lambda figure, first: (name, 3, [figure.vertex(first[n]+k)+struct.pack('<4f', x, 0, 0, 0) for k in range(8)])

    def test_a_set_of_changes_leaves_the_mixes_of_its_parts_as_they_are(self):
        """A material that more than three switches change shows one of them at a time; a set of them counts as none of the three."""
        model, drawn = self.worn(*(self.moved_of(0, f'柄{k}', .1*k) for k in (1, 2, 3)), self.group('一式', (0, 1), (1, 1)), self.group('他', (1, 1), (2, 1)), more=[('帽子', 1)])
        self.assertEqual([drawn(*on)['帽子'][0] for on in ((), ('柄1', '柄2', '柄3'), ('一式',), ('他',), ('一式', '他', '柄3'))], [.5, 1.1, .8, 1., .8])

    def test_a_group_that_shapes_her_too_shows_none_of_another_switch_s(self):
        """An expression with a blush."""
        model, _ = self.worn(self.painted('照れ', 1, **self.SHOW), lambda figure, first: ('笑', 1, [figure.vertex(0)+struct.pack('<3f', 0, .1, 0)]), self.group('笑顔', (0, 1), (1, 1)), more=[('頬', 0)]); self.assertEqual([s.name for s in model.switches], ['照れ'])

    def test_many_changes_of_one_part_all_stay(self):
        model, conditions, made = self.looks(*(self.moved(f'柄{k}', .1*k, 0) for k in range(1, 7))); ids = [s['id'] for s in switches.read(model)[0]]
        def drawn(on):return [round(float(model.meshes[p.pieces[0][0]].uvs[0, 0]), 3) for m, p in made.items() if m in conditions and all((k in on) in v for k, v in conditions[m].items())]
        self.assertEqual(drawn(()), [.5]); self.assertEqual([drawn((k,)) for k in ids], [[round(.5+.1*k, 3)] for k in range(1, 7)]); self.assertEqual(len(drawn(ids[1:4])), 1)

    def test_more_looks_than_the_player_takes_mix_less_and_then_are_told(self):
        """The player refuses the whole table for one piece too many."""
        for most, mixes, told in ((7, 7, []), (4, 3, []), (2, 2, ['uv_morph:柄3'])):
            with self.subTest(most=most), mock.patch.object(pmx, 'MAX_COPIES', most):
                model, conditions, made = self.looks(*(self.moved(f'柄{k}', .1*k, 0) for k in range(1, 4))); self.assertEqual((len(model.variants), model.left_out), (mixes, told))
                self.assertEqual(len(switches.read(model)[0]), 3-len(told))

    def test_more_pieces_than_the_player_takes_cost_the_last_switch_its_copies(self):
        figure = Figure(); first = figure.box('頭'); figure.more = [('上着', 12, 1)]; figure.morphs = [self.moved(f'柄{k}', .1*k, 0)(figure, first) for k in range(1, 4)]; half = np.arange(12) < 6
        # Skin and cloth in one material; the cloth's back sides are a piece of their own in the outlines where the base's cloth shows one side.
        for most, lent, copies, told in ((16, None, 7, False), (15, None, 3, True), (24, dict(cloth=('', False)), 7, False), (23, dict(cloth=('', False)), 3, True)):
            with self.subTest(most), mock.patch.object(kit, 'MAX_SEGMENTS', most):
                model = self.read(figure); made = [kit.Part(f'{kind}1', kind, 1, [(1, mask, ~half)]) for kind, mask in (('skin', half), ('cloth', ~half))]; model.variants = kit.roomy(model, made, lent)
                self.assertEqual((len(model.variants), model.left_out), (copies, ['material_morph:柄3'] if told else [])); kit.varied(model, made); self.assertEqual(len(switches.read(model)[0]), 2 if told else 3)

    def shod(self, *more):
        """(the model of a figure in flat shoes, whose heels need the foot their group gives her, what draws each look)."""
        figure = Figure(); foot = [figure.names.index(n) for n in ('左足首', '右足首')]; first = [len(figure.vertices)-8*(len(NAMES)-list(NAMES.values()).index(n)) for n in ('左足首', '右足首')]
        for side in '左右':figure.box(side+'足首')
        for side in '左右':start = figure.box(side+'足首'); figure.vertices[start:] = [((x, y-.5, z), held) for (x, y, z), held in figure.vertices[start:]]
        figure.more = [('鞋', 24, 1), ('高跟鞋', 24, 0)]; shown = lambda name, m, alpha: (name, 8, [figure.index(m, 2)+struct.pack('<B28f', 1, *[0]*3, alpha, *[0]*24)])
        figure.morphs = [shown('鞋 off', 1, -1), shown('高跟鞋+', 2, 1), ('足', 1, [figure.vertex(f+k)+struct.pack('<3f', 0, -.5, 0) for f in first for k in range(8)]), ('上移', 2, [figure.index(0, 3)+struct.pack('<7f', 0, .1, 0, 0, 0, 0, 1)]),
                         ('[HighHeels]', 0, [figure.index(i, 4)+struct.pack('<f', w) for i, w in ((0, 1), (1, 1), (2, 1), (3, 4))]), *more]
        model = self.read(figure); decided = (chains.grow(model), parts.decide(model))[1]; made, _ = kit.parts(model, decided); settings, conditions, raises = switches.read(model); ids = {s['name']: s['id'] for s in settings}
        def drawn(*on):
            on = {ids[n] for n in on}; chosen = [p for p in made if all((k in on) in v for k, v in conditions.get(p.material, {}).items())]; looks = {p.material for p in chosen}; self.assertEqual(len({model.materials[m].name for m in looks}), len(looks))
            return {n: round(float(min(model.meshes[i].positions[model.meshes[i].triangles[mask]][..., 1].min() for p in chosen if model.materials[p.material].name == n for i, mask, _ in p.pieces))/.08, 3) for n in {model.materials[p.material].name for p in chosen}}
        return model, drawn, switches.grounded(model, SimpleNamespace(placed=lambda m: m.positions), made, conditions, raises)

    def test_a_group_that_raises_her_gives_her_the_foot_its_shoes_need(self):
        model, drawn, raises = self.shod(); flat = drawn()['服']; heels = {'服': flat-.5, '高跟鞋': flat-.5}
        self.assertEqual(drawn(), {'服': flat, '鞋': flat}); self.assertEqual(drawn('高跟鞋+'), {'服': flat, '鞋': flat, '高跟鞋': flat-.5})
        # Whether the heels' own switch is on too: they are drawn once.
        for on in (['[HighHeels]'], ['[HighHeels]', '高跟鞋+']):self.assertEqual(drawn(*on), heels)
        self.assertEqual([(k, round(up/.08, 3)) for k, up in raises], [('highheels', .5)]); self.assertEqual(model.left_out, [])

    def test_of_two_groups_that_raise_her_the_first_that_is_on_counts(self):
        row = lambda i, w: struct.pack('<bf', i, w)
        model, drawn, raises = self.shod(('[FlatFoot]', 0, [row(2, -1), row(3, -4)])); flat = drawn()['服']
        self.assertEqual([drawn(*on)['服'] for on in (['[FlatFoot]'], ['[HighHeels]', '[FlatFoot]'])], [flat+.5, flat-.5]); self.assertEqual([k for k, _ in raises], ['highheels', 'flatfoot'])

    def test_of_two_shoes_that_raise_her_she_wears_those_of_the_first_that_is_on(self):
        """The second pair goes with the other height; what it hides of her stays hidden only while it counts."""
        row = lambda i, w: struct.pack('<bf', i, w); show = lambda m, alpha: lambda figure, first: (str(m), 8, [figure.index(m, 2)+struct.pack('<B28f', 1, *[0]*3, alpha, *[0]*24)])
        up = lambda figure, first: ('上移', 2, [figure.index(0, 3)+struct.pack('<7f', 0, .1, 0, 0, 0, 0, 1)]); hide = lambda m: show(m, -1)
        # The materials by number: 1 heels, 2 boots, 3 socks.
        model, drawn = self.worn(show(1, 1), show(2, 1), hide(3), up, self.group('[Heels]', (0, 1), (3, 4)), self.group('[Boots]', (1, 1), (2, 1), (3, 8)), more=[('ヒール', 0), ('ブーツ', 0), ('靴下', 1)])
        self.assertEqual([s.name for s in model.switches if s.raises], ['[Heels]', '[Boots]'])
        self.assertEqual([sorted(drawn(*on)) for on in ((), ('[Heels]',), ('[Boots]',), ('[Heels]', '[Boots]'), ('[Heels]', '[Boots]', '3'))], [['靴下'], ['ヒール', '靴下'], ['ブーツ'], ['ヒール', '靴下'], ['ヒール']])

    def test_a_group_that_only_poses_her_is_no_switch(self):
        # The last lowers her too, to sit: her motions pose her, so its pose may not stay in her shape.
        legs = '膝', 2, [struct.pack('<b7f', Figure().names.index('左足'), 0, 0, 0, .7, 0, 0, .7)]
        model, *_ = self.shod(('姿勢', 0, [struct.pack('<bf', 2, 1)]), legs, ('座る', 0, [struct.pack('<bf', 3, -4), struct.pack('<bf', 6, 1)]))
        self.assertEqual([s.name for s in model.switches], ['鞋 off', '高跟鞋+', '[HighHeels]'])

    def test_a_group_may_turn_her_feet_as_it_lowers_her(self):
        ankles = '平足', 2, [struct.pack('<b7f', Figure().names.index(n), 0, 0, 0, np.sin(.25), 0, 0, np.cos(.25)) for n in ('左足首', '右足首')]
        model, drawn, raises = self.shod(ankles, ('[FlatFoot]', 0, [struct.pack('<bf', i, w) for i, w in ((3, -4), (5, 1), (0, 1))])); first = drawn()['服']
        # A box of half a unit's half edge turned by half a radian about its middle.
        self.assertEqual(drawn('[FlatFoot]'), {'服': round(first+.5-.5*(np.sin(.5)+np.cos(.5)), 3)}); copy = [m for m in model.meshes if m.like is not None and len(m.positions) > 100][-1]
        self.assertEqual(sorted({*copy.normals[:, 1].round(3).tolist()}), [round(float(np.cos(.5)), 3), 1.])

    def test_expressions_are_known_in_the_languages_authors_name_them_in(self):
        order = ('blink', 'blinkLeft', 'blinkRight', 'aa', 'ih', 'ou', 'ee', 'oh', 'happy', 'angry', 'sad', 'relaxed', 'surprised')
        for named in (('まばたき', 'ウィンク２', 'ｳｨﾝｸ２右', 'あ', 'い', 'う', 'え', 'お', '笑い', '怒り', '困る', 'なごみ', 'びっくり'),
                      ('眨眼', '左眨眼', '右眨眼', '啊', '咿', '呜', '诶', '哦', '微笑', '生气', '悲伤', '平静', '惊讶'),
                      ('眨眼', '左眼閉', '右眼閉', '啊', '咿', '嗚', '誒', '喔', '笑容', '生氣', '難過', '放鬆', '驚訝'),
                      ('눈 깜빡임', '왼쪽 윙크', '오른쪽 윙크', '아', '이', '우', '에', '오', '웃음', '화남', '슬픔', '편안', '놀람'),
                      ('Blink', 'Wink', 'Wink Right', 'A', 'I', 'U', 'E', 'O', 'Smile', 'Anger', 'Sadness', 'Calm', 'Surprise'),
                      ('blink', 'wink_L', 'wink.R', 'mouth_a', 'mouth_i', 'mouth_u', 'mouth_e', 'mouth_o', 'joy', 'angry', 'sorrow', 'fun', 'surprised')):
            with self.subTest(named[0]+named[8]):self.assertEqual(pmx.expressions(dict.fromkeys(named)), dict(zip(named, order)))
        # Between the two smiles the plain one is the mood.
        self.assertEqual(pmx.expressions(dict.fromkeys(('微笑', '笑'))), {'微笑': 'relaxed', '笑': 'happy'})

    def test_a_game_characters_maps_beside_its_colour_are_taken_as_they_are(self):
        """The file names the colour alone; its maps lie with it or in the next folder."""
        N, P, HN = (140, 120, 0), (200, 30, 90), (120, 130, 60); figure = Figure(); figure.box('頭'); figure.more = [('尾', 12, 1)]; figure.textures = ['tex\\T_actor_box_cloth_01_D.png', 'tex\\T_actor_box_hair_01_D.png']; data = figure.bytes()
        # The second material's colour is the hair's.
        at = data.index(text('尾')); data = data[:at]+data[at:].replace(b'\0\xff\0\1\0', b'\1\xff\0\1\0', 1)
        files = {'tex/T_actor_box_cloth_01_D.png': CLOTH, 'tex/T_actor_box_cloth_01_P.png': P, 'other/T_actor_box_cloth_01_N.png': N, 'tex/T_actor_box_hair_01_D.png': CLOTH, 'other/T_actor_box_hair_01_HN.png': HN}
        for name, rgb in files.items():(self.folder/name).parent.mkdir(exist_ok=True); (self.folder/name).write_bytes(png(rgb))
        alone = self.opened('box.pmx', data); blob = io.BytesIO()
        with zipfile.ZipFile(blob, 'w') as z:
            z.writestr('her/box.pmx', data)
            for name, rgb in files.items():z.writestr('her/'+name, png(rgb))
        # A map the file does not name may be broken.
        whole = blob.getvalue(); at = whole.rindex(png(HN))+50; broken = self.opened('broken.zip', whole[:at]+bytes([whole[at] ^ 1])+whole[at+1:]); model = pmx.read(broken, broken.models[0])
        self.assertEqual((model.left_out, model.materials[1].color is None), (['image_format:her/other/T_actor_box_hair_01_HN.png'], False))
        for found in (alone, self.opened('box.zip', whole)):
            model = pmx.read(found, found.models[0]); self.assertEqual((model.left_out, len(found.used)), ([], 6)); decisions = parts.decide(model); self.assertEqual([{parts.KINDS[k] for k in d.kinds} for d in decisions], [{'cloth', 'eyes'}, {'hair'}])
            first = {(p.kind, slot): tuple(np.frombuffer(t.data, np.uint8)[:3]) for p in painted(model, decisions) for slot, t in p.textures.items()}
            self.assertEqual([first[k] for k in (('cloth', '_MetallicGlossMap'), ('cloth', '_BumpMap'), ('hair', '_SplitNormalMap'))], [P, N, HN])

    def test_a_game_characters_colours_are_not_toned_again(self):
        """Her face tells that the whole model wears the game's textures."""
        def shown(face):
            figure = Figure(); figure.textures = [face]; (self.folder/face).write_bytes(png(CLOTH)); model = pmx.read(self.opened('box.pmx', figure.bytes()), 'box.pmx')
            part = next(p for p in painted(model, parts.decide(model)) if p.kind == 'cloth'); return tuple(np.frombuffer(part.textures['_BaseMap'].data, np.uint8)[:3])
        self.assertEqual(shown('T_actor_box_face_01_D.png'), CLOTH); self.assertNotEqual(shown('face.png'), CLOTH)

    def test_cloth_of_the_base_is_lent_by_the_texture_it_is_painted_with(self):
        """The lent material keeps what the model has no picture of; the colour stays the model's, its alpha is the base's, bottom row first: the
        material reads it as a mask, which files for MMD fill."""
        P = (200, 30, 90); figure = Figure(); figure.textures = ['T_actor_box_cloth_02_D.png']
        for name, rgb in (('T_actor_box_cloth_02_D.png', CLOTH), ('T_actor_box_cloth_02_P.png', P)):(self.folder/name).write_bytes(png(rgb))
        def draw(number, painted, queue=2000, count=3, *maps):
            resources = [dict(names=['_BaseMap'], file=painted, texture=dict(name=painted, width=1, height=2, rd_format_name='R8G8B8A8_SRGB', mips=[dict(offset=0, size=8)])), *(dict(names=[m]) for m in maps)]
            return dict(mesh=f'S_actor_box_cloth_{number}', material=f'M_{number}', pass_name='ForwardLit', queue=queue, index_count=count, resources=resources, native_state=dict(fields=dict(culling=2*(number == '03'))))
        one, two = 'T_actor_box_cloth_01_D', 'T_actor_box_cloth_02_D'
        source = dict(draws=[draw('01', one, 2000, 9), draw('02', two), draw('03', two, 2000, 6), draw('04', two, 2450), draw('05', two, 3000)])
        def lent(kind, name=two):return kit.painted(source, kind, name)
        self.assertEqual([lent(k) for k in ('cloth', 'cut', 'glass', 'emit', 'hair')], [('S_actor_box_cloth_03', False), ('S_actor_box_cloth_04', True), ('S_actor_box_cloth_05', True), None, None])
        self.assertEqual((lent('cloth', one.lower()), lent('cloth', 'T_actor_other_cloth_02_D')), (('S_actor_box_cloth_01', True), None))
        source['draws'].append(draw('06', two, 2000, 1, '_EmissionMap')); self.assertEqual(lent('emit'), ('S_actor_box_cloth_06', True))
        def cloth(*args):
            model = pmx.read(self.opened('box.pmx', figure.bytes()), 'box.pmx'); decisions = parts.decide(model)
            self.assertTrue(kit.lends(source, model, decisions, read)); self.assertFalse(kit.lends(dict(draws=source['draws'][:1]), model, decisions, read))
            part = next(p for p in painted(model, decisions, **dict(args)) if p.kind == 'cloth'); return part.lent, {slot: tuple(np.frombuffer(t.data, np.uint8)[[0, 1, 2, 3, -1]].tolist()) for slot, t in part.textures.items()}
        def read(r):return bytes((9, 9, 9, 40, 9, 9, 9, 200))
        self.assertEqual(cloth(('source', source), ('read', read)), (('S_actor_box_cloth_03', False), {'_BaseMap': (*CLOTH, 40, 120), '_MetallicGlossMap': (*P, 255, 255)}))
        mesh, slots = cloth(); self.assertIsNone(mesh); self.assertIn('_EmissionMap', slots)
        # A picture that is the base's own takes nothing of the file's.
        self.assertEqual(cloth(('source', source), ('read', lambda r: bytes((*CLOTH, 40, *CLOTH, 200)))), (('S_actor_box_cloth_03', False), {}))
        # So does one the file names and does not have.
        picture = self.folder/'T_actor_box_cloth_02_D.png'; held = picture.read_bytes(); picture.unlink(); self.assertEqual(cloth(('source', source), ('read', read)), (('S_actor_box_cloth_03', False), {})); picture.write_bytes(held)
        # One its material colours, or that cutout.write cuts by plain pixels, is painted.
        same = bytes((*CLOTH, 40, *CLOTH, 200)); model = pmx.read(self.opened('box.pmx', figure.bytes()), 'box.pmx'); decisions = parts.decide(model); material = next(m for m in model.materials if m.game); material.factor = np.array([1., .2, 1, 1])
        self.assertIn('_BaseMap', next(p for p in painted(model, decisions, source=source, read=lambda r: same) if p.kind == 'cloth').textures); material.factor = np.ones(4)
        with mock.patch.object(cutout, 'alpha', lambda m: np.full(m.color.shape[:2], 255, np.float32) if m.game else None):self.assertIn('_BaseMap', next(p for p in painted(model, decisions, source=source, read=lambda r: same) if p.kind == 'cut').textures)

    def test_a_renamed_texture_is_known_by_where_the_model_lies_on_it(self):
        rng = np.random.default_rng(1); at = rng.random((400, 2)).astype(np.float32); triangles = rng.integers(0, 400, (300, 3))
        name = 'T_actor_box_hair_01_D'; draw = dict(mesh='S_actor_box_hair_01', pass_name='ForwardLit', queue=2000, index_count=900, index_component_bytes=2, indices=dict(file='all'), native_state=dict(fields=dict(culling=0)),
                                                    attributes=[dict(source_channel=4, format='R32G32_SFLOAT', file='uv')], resources=[dict(names=['_BaseMap'], texture=dict(name=name))])
        # A small piece with a picture of its own takes its coordinates from the same stream.
        small = dict(draw, indices=dict(file='few'), resources=[dict(names=['_BaseMap'], texture=dict(name='T_actor_box_hair_02_D'))]); held = dict(uv=at, all=triangles.astype('<u2'), few=triangles[:1].astype('<u2'))
        def worn(uvs, game=None, others=()):
            mesh = SimpleNamespace(material=0, uvs=uvs*[1, -1]+[0, 1], triangles=triangles); first = SimpleNamespace(game=game, color=np.zeros((2, 2, 4)))
            model = SimpleNamespace(meshes=[mesh], materials=[first, *(SimpleNamespace(game=None, color=first.color if same else np.ones((2, 2, 4))) for same in others)])
            return kit.worn(dict(draws=[draw, small]), model, lambda r: held[r['file']].tobytes())
        self.assertEqual(worn(at+1e-4), {0: name}); self.assertEqual(kit.painted(dict(draws=[draw]), 'hair', name), ('S_actor_box_hair_01', True))
        moved = at.copy(); moved[:100] = rng.random((100, 2)); self.assertEqual((worn(moved), worn(at*0)), ({}, {}))
        self.assertEqual(worn(moved, SimpleNamespace(name='told')), {0: 'told'}); self.assertEqual(worn(at, None, (True, False)), {0: name, 1: name})

    def test_a_dance_moves_the_files_own_expressions(self):
        """Each half of a face has its own control, so that a blink of one eye leaves the other; both sides of a sheet move, and what moves no part of the head is no expression."""
        figure = Figure(); first = 8*list(NAMES.values()).index('頭'); way = (0, -.5, .25); row = lambda i: figure.vertex(i)+struct.pack('<3f', *way)
        figure.morphs = [('なごみ', 1, [row(first+k) for k in range(8)]), ('ｱｲｳｴｵｶｷｸ', 1, [row(first+k) for k in range(8)]), ('腰', 1, [row(k) for k in range(8)])]; model = self.read(figure); mesh, = model.meshes; at, moves = mesh.morphs[model.morphs['なごみ'][0]]
        nodes, slots = base_rig(); fit = skeleton.Fit(nodes, slots, model); drawn = np.r_[np.arange(len(mesh.positions)), at]; written = {}
        def attributes(*channels):return [dict(source_channel=c, file='at') for c in channels]
        (self.folder/'animation').mkdir(); (self.folder/face.CONTROLS).write_text(json.dumps(dict(controls=[], poses=[], lipsync_groups=[dict(label='normal', vowels={})])), encoding='utf-8')
        work = SimpleNamespace(root=self.folder, write=written.__setitem__, place=lambda name: self.folder/name, pack=dict(animation=dict(data=[])), source=dict(draws=[dict(mesh='M', attributes=attributes(0, 9)), dict(mesh='M', attributes=attributes(0))]))
        face.shapes(work, model, fit, dict(M=drawn), np.eye(3)); doc = written[face.SHAPES]['meshes'][0]; rows = np.fromfile(self.folder/face.DELTAS, face.DELTA); moved = np.zeros((len(drawn), 3))
        for shape in doc['shapes'][:2]:part = rows[shape['first']:][:shape['count']]; moved[part['vertex']] += part['position']
        want = np.zeros((len(mesh.positions), 3)); want[at] = moves@skeleton.RIG; np.testing.assert_allclose(moved, want[drawn], atol=1e-7); self.assertGreater(abs(moved).max(), .03)
        self.assertEqual(([s['name'] for s in doc['shapes'][:2]], [s['channel'] for s in doc['streams']]), (['brow_model_0_L_ctrl', 'brow_model_0_R_ctrl'], [0, 9]))
        self.assertEqual(morph.resolve(written[face.CONTROLS], dict(default='normal'), written[face.DANCES], None, {'なごみ': 'smile'}), {'なごみ': [('brow_model_0_L_ctrl', 1.), ('brow_model_0_R_ctrl', 1.)], morph.morph_key('ｱｲｳｴｵｶｷｸ'): [('brow_model_1_L_ctrl', 1.), ('brow_model_1_R_ctrl', 1.)]})

    def test_a_zip_in_an_old_encoding_finds_its_textures(self):
        for encoding, folder, picture in (('cp932', 'モデル', 'ソ表.png'), ('gbk', '模型', '衣服颜色.png')):
            figure = Figure(); figure.textures = ['tex\\'+picture]; held = figure.bytes()
            data = packed([(f'{folder}/a.pmx'.encode(encoding), held), (f'{folder}/Tex/{picture}'.encode(encoding), png(CLOTH)), (f'{folder}/b.pmx'.encode(encoding), held)])
            # The files read to tell the encoding are none of the import's.
            with mock.patch.object(source, 'MAX_BYTES', 2*len(held)):found = self.opened(encoding+'.zip', data); model = pmx.read(found, found.models[0])
            self.assertEqual(found.models, [folder+'/a.pmx', folder+'/b.pmx'])
            self.assertIsNotNone(model.materials[0].color); self.assertEqual(found.used, [folder+'/a.pmx', f'{folder}/Tex/{picture}'])
        # A glTF names its pictures in UTF-8, whatever the ZIP's names are written in.
        for encoding, picture in (('gbk', '衣服颜色.png'), ('cp932', 'ソ表.png'), ('utf-8', '模型.png')):
            with self.subTest(encoding):
                data = packed([(b'a.gltf', ('{"images": [{"uri": "%s"}]}' % picture).encode()), (picture.encode(encoding), png(CLOTH))])
                self.assertTrue(self.opened(encoding+'.zip', data).holds(picture))

    def test_a_zip_with_names_of_no_such_encoding_opens(self):
        found = self.opened('x.zip', packed([(b'box.pmx', Figure().bytes()), (b'tex/caf\x82.png', png(CLOTH))])); self.assertEqual(found.models, ['box.pmx']); self.assertTrue(found.holds('tex/caf\u00e9.png'))

    def test_a_zip_marked_as_utf_8_throughout_takes_the_names_its_model_asks_for(self):
        # The GBK of 图 is UTF-8 too, of another letter.
        for member, picture, encodings in (('頭髪.pmx', '服.png', ('utf-8', 'cp932')), ('模型.pmx', '图.png', ('gbk', 'gbk'))):
            with self.subTest(member):
                figure = Figure(); figure.textures = [picture]; data = bytearray(packed([(member.encode(encodings[0]), figure.bytes()), (picture.encode(encodings[1]), png(CLOTH))]))
                for magic, flags in ((b'PK\3\4', 7), (b'PK\1\2', 9)):
                    at = -1
                    while (at := data.find(magic, at+1)) >= 0:data[at+flags] |= 8
                found = self.opened('x.zip', bytes(data)); self.assertEqual(found.models, [member])
                self.assertIsNotNone(pmx.read(found, member).materials[0].color); self.assertEqual(found.used, [member, picture])

    def test_a_zip_whose_files_do_not_tell_its_encoding_is_read_in_the_one_its_names_fit(self):
        for encoding, folders in (('gbk', ('佩丽卡', '管理员', '骏卫', '女仆装', '嘅佩丽卡')), ('cp932', ('夏服', '水着', '制服', 'メイド服', 'モデル', '夏服ソ'))):
            for folder in folders:
                with self.subTest(folder):
                    data = packed([(f'{folder}/mod.ini'.encode(encoding), b'[Constants]'), (f'{folder}/a.dds'.encode(encoding), b'x')])
                    path = self.folder/'mod.zip'; path.write_bytes(data)
                    self.assertEqual(source.archive(path, ('.ini',)).models, [folder+'/mod.ini'])

    def test_what_a_source_refuses(self):
        model = Figure().bytes()
        def archive(*files, attributes=0):
            blob = io.BytesIO()
            with zipfile.ZipFile(blob, 'w') as z:
                for name in ('a.pmx', *files):item = zipfile.ZipInfo(name); item.external_attr = attributes if name != 'a.pmx' else 0; z.writestr(item, model)
            return blob.getvalue()
        locked = bytearray(archive()); locked[locked.index(b'PK\1\2')+8] |= 1
        for data, code in ((archive('../b.png'), 'path_parent'), (archive('/b.png'), 'path_absolute'), (archive('C:\\b.png'), 'path_drive'), (archive('t/B.png', 'T\\b.png'), 'duplicate_name'),
                           (archive('b.png', attributes=(stat.S_IFLNK | 0o777) << 16), 'link'), (bytes(locked), 'encrypted'), (b'Rar!\x1a\x07\1\0', 'archive_format'), (bytes(257)+b'ustar', 'archive_format'), (b'PK\3\4broken', 'archive')):
            with self.subTest(code), self.assertRaisesRegex(ValueError, f'^unsupported_model:{code}(:|$)'):self.opened('x.zip', data)
        self.assertEqual(self.opened('x.gltf', b'{'.ljust(257)+b'ustar').models, ['x.gltf'])
        # A ZIP that was added to holds the old file too; the last is the one meant.
        blob = io.BytesIO()
        with zipfile.ZipFile(blob, 'w') as z, warnings.catch_warnings():
            warnings.simplefilter('ignore')
            for data in (b'old', model):z.writestr('a.pmx', data)
        self.assertEqual(self.opened('x.zip', blob.getvalue()).file('a.pmx'), model)
        for name in ('b.png', 'c.png', '.d.png'):(self.folder/name).write_bytes(b'x')
        alone = self.opened('box.pmx', model); self.assertFalse(alone.holds('.d.png')); self.assertTrue(alone.holds('tex/../b.png'))
        with self.assertRaisesRegex(ValueError, 'path_parent'):alone.file('tex/../../outside.png')
        with mock.patch.object(source, 'MAX_FILES', 2):
            for name in ('box.pmx', 'b.png', 'b.png'):alone.file(name)
            with self.assertRaisesRegex(ValueError, 'too_many_files'):alone.file('c.png')
        with mock.patch.object(source, 'MAX_BYTES', len(model)):
            both = self.opened('y.zip', archive('b.png')); both.file('a.pmx')
            with self.assertRaisesRegex(ValueError, 'too_large'):both.file('b.png')
        (self.folder/'__MACOSX').mkdir(); (self.folder/'__MACOSX/b.png').write_bytes(b'x'); self.assertFalse(self.opened('box.pmx', model).holds('__MACOSX/b.png'))

    def test_a_false_length_takes_no_memory(self):
        data = Figure().bytes(); start = 4+4+1+8
        for _ in range(4):start += 4+struct.unpack_from('<i', data, start)[0]
        for at in (17, start):
            for value in (0x7fffffff, -1):
                broken = bytearray(data); struct.pack_into('<i', broken, at, value); found = self.opened('box.pmx', bytes(broken)); tracemalloc.start()
                try:
                    with self.assertRaisesRegex(ValueError, 'unsupported_model:truncated'):pmx.read(found, 'box.pmx')
                    self.assertLess(tracemalloc.get_traced_memory()[1], 2**22)
                finally:tracemalloc.stop()
        self.assertEqual(len(pmx.read(self.opened('box.pmx', data+b'\0'), 'box.pmx').meshes), 1)

    def test_what_is_broken_beside_her_body_is_left_out(self):
        """Editors leave numbers of bones, bodies and morphs that are gone, and numbers that are none."""
        nan = float('nan'); vertex, bone = (lambda f, i, *v: f.vertex(i)+struct.pack('<3f', *v)), (lambda f, i, *v: f.index(i, 3)+struct.pack('<7f', *v, 0, 0, 0, 1))
        def last(figure, flag, more):
            """The file with a flag of its last bone, the strand, set and what the flag asks for behind the bone."""
            data = figure.bytes(); name = text('髪')+text(''); at = data.index(name)+len(name)+12+1+4; flags, = struct.unpack_from('<H', data, at); end = at+2+12
            return data[:at]+struct.pack('<H', flags | flag)+(more+data[end:] if flag == 1 else data[at+2:end]+more+data[end:])
        def swinging(edit=lambda f: None):
            figure = Figure(); figure.body('頭', 0); figure.swing('髪', (0, 16, 1), '頭', 0, 10); figure.box('髪'); figure.morphs = [('あ', 1, [vertex(figure, 5, 0, -1, 0)])]; edit(figure); return figure
        far = 99; whole = swinging()
        for told, data in (('髪', last(whole, 1, struct.pack('<b', far))), ('髪', last(whole, 0x100, struct.pack('<bf', far, .5))), ('髪', last(whole, 0x100, struct.pack('<bf', 1, nan))), ('髪', last(whole, 0x20, struct.pack('<bifi', far, 1, 1, 0))),
                           ('b', swinging(lambda f: f.bodies.append((far, *f.bodies[0][1:]))).bytes()), ('b', swinging(lambda f: f.bodies.append((*f.bodies[0][:4], (nan, 1, 1), *f.bodies[0][5:]))).bytes()),
                           ('j', swinging(lambda f: f.joints.append((0, far, 0, .5))).bytes()), ('j', swinging(lambda f: f.joints.append((0, 1, nan, .5))).bytes()),
                           ('い', swinging(lambda f: f.morphs.append(('い', 1, [vertex(f, 255, 0, 1, 0), vertex(f, 6, 0, 1, 0)]))).bytes()), ('い', swinging(lambda f: f.morphs.append(('い', 2, [bone(f, far, 0, 1, 0), bone(f, 3, 0, 1, 0)]))).bytes()),
                           ('い', swinging(lambda f: f.morphs.append(('い', 2, [bone(f, 3, nan, 1, 0), bone(f, 3, 0, 1, 0)]))).bytes()), ('い', swinging(lambda f: f.morphs.append(('い', 0, [f.index(i, 4)+struct.pack('<f', 1) for i in (far, 0)]))).bytes()),
                           ('柄', swinging(lambda f: f.morphs.append(('柄', 3, [vertex(f, i, .5, 0, 0)+bytes(4) for i in (255, 6)]))).bytes()), ('柄', swinging(lambda f: f.morphs.append(('柄', 3, [vertex(f, 6, nan, 0, 0)+bytes(4)]))).bytes()),
                           ('服', swinging(lambda f: f.morphs.append(('服', 8, [f.index(far, 2)+struct.pack('<B28f', 1, *[0]*28)]))).bytes())):
            with self.subTest(told, size=len(data)):
                model = pmx.read(self.opened('box.pmx', data), 'box.pmx'); self.assertIn('damaged:'+told, model.left_out); self.assertEqual([s.name for s in model.springs], ['髪']); self.assertAlmostEqual(model.springs[0].limit[0], np.degrees(.5), 4)
                self.assertEqual('ih' in model.meshes[0].morphs, told == 'い')
        self.assertNotIn('damaged', ' '.join(self.read(whole).left_out))
        # Of a vertex's bones one that holds none of it may be anything; one that holds some may not.
        def held(*weights):figure = Figure(); figure.vertices[3] = figure.vertices[3][0], (2, struct.pack('<4b4f', 1, 2, far, far, *weights)); return figure
        self.read(held(.5, .5, 0, 0))
        with self.assertRaisesRegex(ValueError, 'unsupported_model:joint'):self.read(held(.5, .4, .1, 0))

    def test_a_file_cut_short_after_her_bones_keeps_her(self):
        figure = Figure(); figure.morphs = [('あ', 1, [figure.vertex(5)+struct.pack('<3f', 0, -1, 0)])]; data = figure.bytes()
        model = pmx.read(self.opened('box.pmx', data[:-4]), 'box.pmx'); self.assertTrue(any(l.startswith('damaged:') for l in model.left_out)); self.assertIn('aa', model.meshes[0].morphs)

    def test_a_group_of_material_changes_is_a_switch(self):
        figure = Figure(); figure.more = [('帽子', 12, 1)]; change = figure.index(1, 2)+struct.pack('<B28f', 0, *[0]*28); figure.morphs = [('帽', 8, [change]), ('全部', 0, [figure.index(0, 4)+struct.pack('<f', 1)])]
        self.assertEqual([(s.name, s.hides) for s in self.read(figure).switches], [('帽', [1])]); figure.morphs[0] = ('帽', 8, [change, figure.index(0, 2)+struct.pack('<B28f', 1, *[0]*28)]); self.assertEqual(self.read(figure).switches[0].hides, [1])

    def test_a_group_hides_by_its_shares(self):
        figure = Figure(); figure.more = [('帽子', 12, 1), ('手袋', 12, 1)]; hide = lambda m: figure.index(m, 2)+struct.pack('<B28f', 1, *[0]*3, -1, *[0]*24); half = lambda m: figure.index(m, 2)+struct.pack('<B28f', 1, *[0]*3, -.5, *[0]*24)
        figure.morphs = [('半', 8, [half(1)]), ('消', 8, [half(2)]), ('組', 0, [figure.index(k, 4)+struct.pack('<f', share) for k, share in ((0, 2), (1, 0))])]
        self.assertEqual([(s.name, s.shows, s.hides) for s in self.read(figure).switches], [('半', [], []), ('消', [], []), ('組', [], [1])])
        # Eight levels of groups that each hold the next ten times.
        figure.morphs = [('帽', 8, [hide(1)]), *((f'組{k}', 0, [figure.index(k, 4)+struct.pack('<f', 1)]*10) for k in range(8))]; self.assertEqual([s.name for s in self.read(figure).switches], ['帽'])

    def test_a_group_does_not_take_a_parts_own_switch(self):
        """The group comes first in the file, shows the hidden hat and hides the clothes."""
        figure = Figure(); figure.more = [('帽子', 12, 0)]; row = lambda m, adds, alpha: figure.index(m, 2)+struct.pack('<B28f', adds, *[0]*3, alpha, *[0]*24)
        figure.morphs = [('套', 0, [figure.index(k, 4)+struct.pack('<f', 1) for k in (1, 2)]), ('帽', 8, [row(1, 1, 1)]), ('服', 8, [row(0, 0, 0)])]
        self.assertEqual([(s.name, s.shows, s.hides) for s in self.read(figure).switches], [('帽', [1], []), ('服', [], [0]), ('套', [], [0])])

    def test_numbers_that_are_none_on_a_vertex_do_not_spoil_the_model(self):
        for field, value in ((3, float('nan')), (6, float('inf'))):
            data = bytearray(Figure().bytes()); at = 17
            for _ in range(4):at += 4+struct.unpack_from('<i', data, at)[0]
            struct.pack_into('<f', data, at+4+3*(32+1+1+4)+4*field, value); mesh, = pmx.read(self.opened('box.pmx', bytes(data)), 'box.pmx').meshes
            np.testing.assert_allclose(np.linalg.norm(mesh.normals, axis=1), 1); self.assertTrue(np.isfinite(mesh.uvs).all())
        figure = Figure(); figure.vertices[3] = figure.vertices[3][0], (1, struct.pack('<bbf', 1, 2, float('nan'))); mesh, = self.read(figure).meshes; self.assertEqual(mesh.weights[3].sum(), 1)

    def test_a_picture_is_found_by_its_name_where_the_file_has_another_path_for_it(self):
        figure = Figure(); figure.textures = ['C:\\Users\\me\\model\\cloth.png']; data = packed([(b'her/a.pmx', figure.bytes()), (b'her/maps/Cloth.png', png(CLOTH))])
        found = self.opened('x.zip', data); model = pmx.read(found, found.models[0]); self.assertEqual((model.left_out, model.materials[0].color[0, 0].tolist()), ([], [*CLOTH, 255]))

    def test_groups_of_groups_are_summed_once(self):
        """Forty groups that each hold the one before twice, the first itself too."""
        figure = Figure(); part = lambda i, share: figure.index(i, 4)+struct.pack('<f', share)
        figure.morphs = [('微動', 1, [figure.vertex(0)+struct.pack('<3f', 0, 1, 0)]), ('組1', 0, [part(0, .5), part(0, .5), part(1, 1), part(-1, 1)]), *((f'組{k}', 0, [part(k-1, .5)]*2) for k in range(2, 41))]
        mesh, = self.read(figure).meshes
        for k in (1, 40):np.testing.assert_allclose(mesh.morphs[f'組{k}'][1], [(0, .08, 0)], atol=1e-6)
        with mock.patch.object(pmx, 'MAX_SPREAD', 100), self.assertRaisesRegex(ValueError, 'unsupported_model:morph'):self.read(figure)


if __name__ == '__main__':
    unittest.main()
