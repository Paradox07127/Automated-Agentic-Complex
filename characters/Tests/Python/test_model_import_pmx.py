"""PMX files put together here, alone and in ZIPs, through the source and the reader to a Model."""
import io
from pathlib import Path
import stat
import struct
import tempfile
import tracemalloc
import unittest
from unittest import mock
import zipfile

import numpy as np

from test_model_import import BODY, CLOTH, base_rig, png
from agentic_complex_build.model_import import pmx, skeleton, source

NAMES = dict(hips='下半身', spine='上半身', head='頭', leftEye='左目', rightEye='右目',
             **{side+part: mark+name for side, mark in (('left', '左'), ('right', '右')) for part, name in dict(UpperArm='腕', LowerArm='ひじ', Hand='手首', UpperLeg='足', LowerLeg='ひざ', Foot='足首').items()})
CORNERS = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)], float)
# Clockwise from outside in the file's left-handed axes.
FACES = np.array([[0, 1, 3], [0, 3, 2], [4, 6, 7], [4, 7, 5], [0, 4, 5], [0, 5, 1], [2, 3, 7], [2, 7, 6], [0, 2, 6], [0, 6, 4], [1, 5, 7], [1, 7, 3]])


def text(s, encoding='utf-16-le'):data = s.encode(encoding); return struct.pack('<i', len(data))+data


class Figure:
    """BODY in a PMX file's axes and units, a box a bone; the test adds to its lists before bytes() writes it."""

    def __init__(self, widths=(1, 1, 1, 1, 1, 1), version=2., spare=0):
        self.widths, self.version = widths, version; self.names = ['センター']; self.bones = [('センター', (0, 8, 0), -1, None)]; self.vertices, self.triangles = [], []
        self.textures, self.morphs, self.bodies, self.joints = ['tex\\cloth.png'], [], [], []
        for slot, (parent, place) in BODY.items():
            # The torso hangs beside the pelvis in the file.
            self.bone(NAMES[slot], np.array(place)*(1, 1, -1)/.08, NAMES[parent] if parent not in (None, 'hips') or slot.endswith('Leg') else 'センター')
        # Vertices no triangle uses, to push the numbers of the rest up.
        self.vertices += [((0, 10, 0), (0, struct.pack('<b' if widths[3] == 1 else '<h' if widths[3] == 2 else '<i', 1)))]*spare
        for name in NAMES.values():self.box(name)

    def index(self, i, kind):return struct.pack(('<b', '<h', '<i')[self.widths[kind].bit_length()-1], i)

    def vertex(self, i):return struct.pack(('<B', '<H', '<I')[self.widths[0].bit_length()-1], i)

    def bone(self, name, place, parent, append=None):self.names.append(name); self.bones.append((name, tuple(place), self.names.index(parent), append))

    def box(self, name, weights=None, centre=None):
        """A box at a bone; weights: (kind of deform, its bytes)."""
        at = self.names.index(name); first = len(self.vertices); centre = self.bones[at][1] if centre is None else centre
        self.vertices += [(p*.5+centre, weights or (0, self.index(at, 3))) for p in CORNERS]; self.triangles += (FACES+first).tolist(); return first

    def swing(self, name, place, parent, joined, spring=0, **body):
        """A bone with a body that swings, and the joint from body `joined` to it."""
        self.bone(name, place, parent); self.body(name, 1, **body); self.joints.append((joined, len(self.bodies)-1, spring))

    def body(self, name, mode, shape=0, size=(1, 1, 1), group=0, mask=0xffff):self.bodies.append((self.names.index(name), group, mask, shape, size, self.bones[self.names.index(name)][1], .5, mode))

    def bytes(self):
        out = b'PMX '+struct.pack('<f9B', self.version, 8, 0, 0, *self.widths)+text('箱')+text('')+text('注释\r\n第二行')+text('')+struct.pack('<i', len(self.vertices))
        out += b''.join(struct.pack('<8f', *p, 0, 1, 0, .5, .5)+bytes([kind])+held+struct.pack('<f', 1) for p, (kind, held) in self.vertices)
        out += struct.pack('<i', 3*len(self.triangles))+b''.join(self.vertex(i) for t in self.triangles for i in t)+struct.pack('<i', len(self.textures))+b''.join(map(text, self.textures))
        out += struct.pack('<i', 1)+text('服')+text('')+struct.pack('<4f3ff3fB4ff', 1, 1, 1, 1, 0, 0, 0, 5, .5, .5, .5, 1, 0, 0, 0, 1, 1)+self.index(0, 1)+self.index(-1, 1)+b'\0\1\0'+text('')+struct.pack('<i', 3*len(self.triangles))
        out += struct.pack('<i', len(self.bones))
        for name, place, parent, append in self.bones:
            out += text(name)+text('')+struct.pack('<3f', *place)+self.index(parent, 3)+struct.pack('<iH', 0, 0x1a | (0x100 if append else 0))+struct.pack('<3f', 0, -1, 0)
            if append:out += self.index(self.names.index(append[0]), 3)+struct.pack('<f', append[1])
        out += struct.pack('<i', len(self.morphs))+b''.join(text(name)+text('')+bytes([1, kind])+struct.pack('<i', len(rows))+b''.join(rows) for name, kind, rows in self.morphs)
        out += struct.pack('<i', 1)+text('Root')+text('')+b'\1'+struct.pack('<i', 1)+b'\0'+self.index(0, 3)+struct.pack('<i', len(self.bodies))
        for bone, group, mask, shape, size, place, damping, mode in self.bodies:
            out += text('b')+text('')+self.index(bone, 3)+struct.pack('<BHB9f5fB', group, mask, shape, *size, *place, 0, 0, 0, 1, damping, damping, 0, .5, mode)
        out += struct.pack('<i', len(self.joints))+b''.join(text('j')+text('')+b'\0'+self.index(a, 5)+self.index(b, 5)+struct.pack('<24f', *[0]*21, *[k]*3) for a, b, k in self.joints)
        return out+(struct.pack('<i', 0) if self.version > 2 else b'')


def packed(files):
    """A ZIP of two (raw name bytes, data) whose names carry no UTF-8 flag."""
    blob = io.BytesIO()
    with zipfile.ZipFile(blob, 'w') as z:
        for k, (_, data) in enumerate(files):z.writestr(zipfile.ZipInfo('QZ'[k]*len(files[k][0])), data)
    out = blob.getvalue()
    for k, (name, _) in enumerate(files):out = out.replace(b'QZ'[k:k+1]*len(name), name)
    return out


class PmxImport(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.folder = Path(folder.name)

    def opened(self, name, data):path = self.folder/name; path.write_bytes(data); return source.open(path)

    def read(self, figure):
        (self.folder/'tex').mkdir(exist_ok=True); (self.folder/'tex/Cloth.PNG').write_bytes(png(CLOTH)); return pmx.read(self.opened('box.pmx', figure.bytes()), 'box.pmx')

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

    def test_every_kind_of_weights_keeps_the_records_after_it_in_place(self):
        figure = Figure(version=2.1); a, b = (figure.index(figure.names.index(n), 3) for n in ('左足', '左ひざ')); none = figure.index(-1, 3); starts = []
        for kind, held in ((1, a+b+struct.pack('<f', .25)), (2, a+b+none*2+struct.pack('<4f', 1, 3, 5, 0)), (3, a+b+struct.pack('<10f', .25, *range(9))), (4, a+b+none*2+struct.pack('<4f', .5, 1.5, 0, 0))):
            starts.append(figure.box('左足', (kind, held)))
        model = self.read(figure); mesh, = model.meshes; upper, lower = (model.humanoid['left'+s] for s in ('UpperLeg', 'LowerLeg'))
        for at in starts:
            np.testing.assert_allclose([(mesh.weights[at]*(mesh.joints[at] == b)).sum() for b in (upper, lower)], (.25, .75), atol=1e-6)

    def test_copies_of_a_bone_join_it_and_shares_stay(self):
        figure = Figure(); thigh = figure.bones[figure.names.index('左足')][1]; figure.bone('左足D', thigh, '下半身', ('左足', 1.)); figure.bone('左足捩', thigh, '下半身', ('左足', .5))
        copy, share = figure.box('左足D'), figure.box('左足捩'); model = self.read(figure); mesh, = model.meshes; upper = model.humanoid['leftUpperLeg']
        self.assertEqual(mesh.joints[copy, 0], upper); self.assertNotIn('左足D', [b.name for b in model.bones])
        (c,), bone = model.constraints, mesh.joints[share, 0]; self.assertEqual((c.bone, c.source, c.weight), (bone, upper, .5))

    def test_a_group_is_the_sum_of_its_morphs(self):
        """Half of a vertex morph, and a bone morph that turns the forearm a quarter about Z, which carries the hand."""
        figure = Figure(); head, elbow, hand = (figure.names.index(n) for n in ('頭', '左ひじ', '左手首')); first = 8*list(NAMES).index('head')
        figure.morphs = [('微動', 1, [figure.vertex(first)+struct.pack('<3f', 0, 1, 0)]), ('曲げ', 2, [figure.index(elbow, 3)+struct.pack('<7f', 0, 0, 0, 0, 0, .5**.5, .5**.5)]),
                         ('笑顔総', 0, [figure.index(0, 4)+struct.pack('<f', .5), figure.index(1, 4)+struct.pack('<f', 1)]), ('色', 8, [figure.index(-1, 2)+b'\0'+bytes(112)])]
        model = self.read(figure); mesh, = model.meshes; self.assertEqual(set(model.expressions), {'微動', '曲げ', 'happy'}); self.assertEqual(model.left_out, ['material_morph:色'])
        moved = np.zeros_like(mesh.positions); at, moves = mesh.morphs['happy']; moved[at] = moves; np.testing.assert_allclose(moved[first], (0, .04, 0), atol=1e-6)
        mine = slice(8*list(NAMES).index('leftHand'), 8*list(NAMES).index('leftHand')+8); arm = np.array(BODY['leftHand'][1])-BODY['leftLowerArm'][1]
        np.testing.assert_allclose((mesh.positions+moved)[mine].mean(0), BODY['leftLowerArm'][1]+np.array([0, arm[0], 0]), atol=1e-6)

    def test_bodies_become_springs_and_colliders(self):
        figure = Figure(); figure.body('下半身', 0, 1, (2, .5, .7)); figure.body('頭', 0, group=3)
        for k, x in enumerate((-1, 1)):
            for i in range(2):
                figure.swing(f'裾{k}_{i}', (x, 9-i, -1), f'裾{k}_{i-1}' if i else '下半身', len(figure.bodies)-1 if i else 0, 10, group=1, mask=0xfff7); figure.box(f'裾{k}_{i}')
        # A joint across the two strands.
        figure.joints.append((3, 5, 0)); figure.swing('髪', (0, 16, 1), '頭', 1); figure.box('髪'); model = self.read(figure); skirt = [s for s in model.springs if s.name.startswith('裾')]
        self.assertEqual([[model.bones[b].name for b in s.bones] for s in model.springs], [[f'裾{k}_0', f'裾{k}_1', f'裾{k}_1_tip'] for k in range(2)]+[['髪', '髪_tip']])
        self.assertEqual([s.ring for s in model.springs], [0, 0, None]); self.assertEqual([s.colliders for s in skirt], [[0], [0]])
        box = model.colliders[0]; self.assertAlmostEqual(box.radius, .6*.08); np.testing.assert_allclose(abs(box.end-box.start), (2*1.4*.08, 0, 0), atol=1e-6)
        self.assertGreater(skirt[0].stiffness[0], model.springs[2].stiffness[0]); np.testing.assert_allclose(1-(1-skirt[0].drag)**60, .5, atol=1e-6)

    def test_a_zip_in_an_old_encoding_finds_its_textures(self):
        for encoding, folder, picture in (('cp932', 'モデル', 'ソ表.png'), ('gbk', '模型', '衣服颜色.png')):
            figure = Figure(); figure.textures = ['tex\\'+picture]; data = packed([(f'{folder}/a.pmx'.encode(encoding), figure.bytes()), (f'{folder}/Tex/{picture}'.encode(encoding), png(CLOTH))])
            found = self.opened(encoding+'.zip', data); self.assertEqual(found.models, [folder+'/a.pmx']); model = pmx.read(found, found.models[0])
            self.assertIsNotNone(model.materials[0].color); self.assertEqual(found.used, [folder+'/a.pmx', f'{folder}/Tex/{picture}'])

    def test_what_a_source_refuses(self):
        model = Figure().bytes()
        def archive(*files, attributes=0):
            blob = io.BytesIO()
            with zipfile.ZipFile(blob, 'w') as z:
                for name in ('a.pmx', *files):item = zipfile.ZipInfo(name); item.external_attr = attributes if name != 'a.pmx' else 0; z.writestr(item, model)
            return blob.getvalue()
        locked = bytearray(archive()); locked[locked.index(b'PK\1\2')+8] |= 1
        for data, code in ((archive('../b.png'), 'path_parent'), (archive('/b.png'), 'path_absolute'), (archive('C:\\b.png'), 'path_drive'), (archive('t/B.png', 'T\\b.png'), 'duplicate_name'),
                           (archive('b.png', attributes=(stat.S_IFLNK | 0o777) << 16), 'link'), (bytes(locked), 'encrypted'), (b'Rar!\x1a\x07\1\0', 'archive_format'), (b'PK\3\4broken', 'archive')):
            with self.subTest(code), self.assertRaisesRegex(ValueError, f'^unsupported_model:{code}(:|$)'):self.opened('x.zip', data)
        alone = self.opened('box.pmx', model)
        with self.assertRaisesRegex(ValueError, 'path_parent'):alone.file('../outside.png')
        with mock.patch.object(source, 'MAX_BYTES', len(model)):
            both = self.opened('y.zip', archive('b.png')); both.file('a.pmx')
            with self.assertRaisesRegex(ValueError, 'too_large'):both.file('b.png')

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
        with self.assertRaisesRegex(ValueError, 'trailing:1'):pmx.read(self.opened('box.pmx', data+b'\0'), 'box.pmx')


if __name__ == '__main__':
    unittest.main()
