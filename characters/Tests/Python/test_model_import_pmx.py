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
from agentic_complex_build.model_import import images, pmx, skeleton, source
import import_model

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
        # By a bone's name: (its name, its English one) in the file, the bone it points at, (what its IK brings to it, the bones that turn for it).
        self.called, self.tails, self.iks = {}, {}, {}
        # (name, opacity, texture, how many of the triangles); one of all of them when empty.
        self.materials = []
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
        materials = self.materials or [('服', 1, 0, len(self.triangles))]; out += struct.pack('<i', len(materials))
        for name, opacity, texture, count in materials:
            out += text(name)+text('')+struct.pack('<4f3ff3fB4ff', 1, 1, 1, opacity, 0, 0, 0, 5, .5, .5, .5, 1, 0, 0, 0, 1, 1)+self.index(texture, 1)+self.index(-1, 1)+b'\0\1\0'+text('')+struct.pack('<i', 3*count)
        out += struct.pack('<i', len(self.bones))
        for name, place, parent, append in self.bones:
            tail, ik = self.tails.get(name), self.iks.get(name); out += b''.join(map(text, self.called.get(name, (name, ''))))+struct.pack('<3f', *place)+self.index(parent, 3)
            out += struct.pack('<iH', 0, 0x1a | (0x100 if append else 0) | (0x20 if ik else 0) | (tail is not None))+(struct.pack('<3f', 0, -1, 0) if tail is None else self.index(tail, 3))
            if append:out += self.index(self.names.index(append[0]), 3)+struct.pack('<f', append[1])
            if ik:out += self.index(self.names.index(ik[0]), 3)+struct.pack('<ifi', 1, 1, len(ik[1]))+b''.join(self.index(self.names.index(n), 3)+b'\0' for n in ik[1])
        out += struct.pack('<i', len(self.morphs))+b''.join(text(name)+text('')+bytes([1, kind])+struct.pack('<i', len(rows))+b''.join(rows) for name, kind, rows in self.morphs)
        out += struct.pack('<i', 1)+text('Root')+text('')+b'\1'+struct.pack('<i', 1)+b'\0'+self.index(0, 3)+struct.pack('<i', len(self.bodies))
        for bone, group, mask, shape, size, place, damping, mode in self.bodies:
            out += text('b')+text('')+self.index(bone, 3)+struct.pack('<BHB9f5fB', group, mask, shape, *size, *place, 0, 0, 0, 1, damping, damping, 0, .5, mode)
        out += struct.pack('<i', len(self.joints))+b''.join(text('j')+text('')+b'\0'+self.index(a, 5)+self.index(b, 5)+struct.pack('<24f', *[0]*21, *[k]*3) for a, b, k in self.joints)
        return out+(struct.pack('<i', 0) if self.version > 2 else b'')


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

    def test_a_zip_with_a_model_that_only_some_encodings_read_lists_it(self):
        # cp932 reads b'\x81\\' as one letter; gbk reads b'\xb1\x81' as one, then a separator and a hidden name.
        found = self.opened('a.zip', packed([(b'main.pmx', Figure().bytes()), (b'\xb1\x81\\.x.pmx', Figure().bytes())]))
        self.assertEqual(found.models, ['main.pmx', 'ｱ―.x.pmx'])

    def test_an_archive_is_opened_once_and_each_model_read_once(self):
        held = Figure().bytes(); data = packed([('模型/a.pmx'.encode('gbk'), held), ('模型/b.pmx'.encode('gbk'), held)]); path = self.folder/'a.zip'; path.write_bytes(data); real = zipfile.ZipFile
        with mock.patch.object(real, 'open', autospec=True, side_effect=real.open) as read, mock.patch.object(source.zipfile, 'ZipFile', wraps=real) as opened:
            found = source.open(path)
            for name in found.models:found.file(name)
        self.assertEqual((opened.call_count, read.call_count), (1, 4))

    def test_telling_an_archive_s_encoding_holds_one_model_at_a_time(self):
        size = 4*1024**2; held = Figure().bytes(); names = [f'モデル/{k}.pmx'.encode('cp932') for k in range(3)]
        path = self.folder/'a.zip'; path.write_bytes(packed([(n, held.ljust(size, b'\0')) for n in names])); tracemalloc.start()
        try:found = source.open(path); peak = tracemalloc.get_traced_memory()[1]
        finally:tracemalloc.stop()
        self.assertEqual(found.models, ['モデル/0.pmx', 'モデル/1.pmx', 'モデル/2.pmx']); self.assertLess(peak, 3*size)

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
        # Two names that differ in case only, as a case-sensitive volume holds them; the folder is listed once for all lookups.
        alone = self.opened('box.pmx', model)
        with mock.patch.object(Path, 'iterdir', autospec=True, return_value=[self.folder/'Skin.png', self.folder/'skin.png', self.folder/'b.png']) as listed:
            self.assertTrue(alone.holds('b.png')); self.assertFalse(alone.holds('c.png'))
            for find in (alone.file, alone.holds):
                with self.assertRaisesRegex(ValueError, 'duplicate_name:skin.png'):find('skin.png')
        self.assertEqual(listed.call_count, 1)
        for name in ('../b.png', '/b.png', 'C:\\b.png'):self.assertFalse(alone.holds(name))
        for find in ('file', 'holds'):
            alone = self.opened('box.pmx', model)
            with mock.patch.object(Path, 'iterdir', side_effect=PermissionError(13, 'denied')), self.assertRaisesRegex(ValueError, 'unreadable'):getattr(alone, find)('tex/b.png')
        (self.folder/'tex').mkdir(); scandir = source.os.scandir
        def denied(top):
            if Path(top).name == 'tex':raise PermissionError(13, 'denied', top)
            return scandir(top)
        with mock.patch.object(source.os, 'scandir', side_effect=denied), self.assertRaisesRegex(ValueError, 'unreadable:tex$'):source.folder(self.folder)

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


    def test_a_texture_beside_the_model_s_folder(self):
        figure = Figure(); figure.textures = ['..\\tex\\cloth.png', '..\\..\\tex\\cloth.png']; figure.materials = [('服', 1, 0, 1), ('外', 1, 1, len(figure.triangles)-1)]; blob = io.BytesIO()
        with zipfile.ZipFile(blob, 'w') as z:z.writestr('models/a.pmx', figure.bytes()); z.writestr('tex/cloth.png', png(CLOTH))
        model = pmx.read(self.opened('a.zip', blob.getvalue()), 'models/a.pmx'); self.assertEqual([m.color is None for m in model.materials], [False, True])
        self.assertEqual(model.left_out, ['missing_texture:'+figure.textures[1]])

    def test_what_does_not_show_takes_no_texture_and_no_height(self):
        """Its missing or many textures and its far places would spoil the rest."""
        figure = Figure(); count = len(figure.triangles); figure.vertices.append(((0, 900, 0), (0, figure.index(0, 3)))); figure.box('頭', centre=(0, 500, 0)); figure.textures += ['a.png', 'tex/cloth.png']
        figure.materials = [('服', 1, 0, count), ('空', 1, 1, 0), ('効果', 0, 2, len(FACES))]; model = self.read(figure); mesh, = model.meshes
        self.assertEqual(model.left_out, ['hidden_material:効果']); self.assertEqual([m.name for m in model.materials], ['服', '空', '効果']); self.assertEqual([m.color is None for m in model.materials], [False, True, True])
        np.testing.assert_allclose(model.bones[model.humanoid['head']].head, BODY['head'][1], atol=1e-6)

    def test_pictures_over_the_limit_stop_the_import(self):
        with mock.patch.object(images, 'HELD', []), mock.patch.object(images, 'MAX_PIXELS', 1), self.assertRaisesRegex(ValueError, 'images_too_large'):self.read(Figure())

    def test_bones_that_lead_to_each_other_are_refused(self):
        """Neither IK bone moves anything, and the parent of each is a copy of the other."""
        figure = Figure()
        for a, b in ('甲乙', '乙甲'):figure.bone(a+'親', (0, 1, 0), 'センター', (b, 1.)); figure.bone(a, (0, 1, 0), a+'親'); figure.iks[a] = '頭', []
        with self.assertRaisesRegex(ValueError, 'unsupported_model:skeleton'):self.read(figure)

    def test_groups_of_groups_are_summed_once(self):
        """Forty groups that each hold the one before twice, the first itself too."""
        figure = Figure(); part = lambda i, share: figure.index(i, 4)+struct.pack('<f', share)
        figure.morphs = [('微動', 1, [figure.vertex(0)+struct.pack('<3f', 0, 1, 0)]), ('組1', 0, [part(0, .5), part(0, .5), part(1, 1), part(-1, 1)]), *((f'組{k}', 0, [part(k-1, .5)]*2) for k in range(2, 41))]
        mesh, = self.read(figure).meshes
        for k in (1, 40):np.testing.assert_allclose(mesh.morphs[f'組{k}'][1], [(0, .08, 0)], atol=1e-6)
        with mock.patch.object(pmx, 'MAX_SPREAD', 100), self.assertRaisesRegex(ValueError, 'unsupported_model:morph'):self.read(figure)

    def test_bones_that_follow_take_every_turn(self):
        """Two quarter turns of one bone in a group reach the bone that follows it and the one that follows that, which comes first in the file."""
        figure = Figure(); names = ('後', '先', '軸')
        for k, (name, append) in enumerate(zip(names, (('先', 1.), ('軸', 1.), None))):figure.bone(name, (3*k, 20, 0), 'センター', append)
        first = [figure.box(n) for n in names]; quarter = figure.index(figure.names.index('軸'), 3)+struct.pack('<7f', 0, 0, 0, 0, 0, .5**.5, .5**.5)
        figure.morphs = [('回一', 2, [quarter]), ('回二', 2, [quarter]), ('半周', 0, [figure.index(i, 4)+struct.pack('<f', 1) for i in range(2)])]; mesh, = self.read(figure).meshes
        moved = np.zeros_like(mesh.positions); at, way = mesh.morphs['半周']; moved[at] = way; np.testing.assert_allclose(moved[first], [(.08, .08, 0)]*3, atol=1e-6)

    def test_bones_named_in_english(self):
        """In the second name with none in the first; and as another program names them."""
        limbs = {'腕': ('arm', 'Arm'), 'ひじ': ('elbow', 'ForeArm'), '手首': ('wrist', 'Hand'), '足': ('leg', 'UpLeg'), 'ひざ': ('knee', 'Leg'), '足首': ('ankle', 'Foot'), '目': ('eye', 'Eye')}
        dance = {'センター': 'center', '下半身': 'lower body', '上半身': 'upper body', '頭': 'head'} | {mark+n: f'{own}_{side}' for mark, side in ('左L', '右R') for n, (own, _) in limbs.items()}
        other = {'センター': 'Hips', '下半身': 'Seat', '上半身': 'Spine', '頭': 'Head'} | {mark+n: side+own for mark, side in (('左', 'Left'), ('右', 'Right')) for n, (_, own) in limbs.items()}
        for called in ({n: ('', e) for n, e in dance.items()}, {n: ('mixamorig:'+e, '') for n, e in other.items()}):
            with self.subTest(called['頭']):
                figure = Figure(); figure.called = called; model = self.read(figure)
                for slot in set(BODY)-{'hips'}:np.testing.assert_allclose(model.bones[model.humanoid[slot]].head, BODY[slot][1], atol=1e-6)
                self.assertTrue(model.bones[model.humanoid['head']].name.lower().endswith('head'))

    def test_a_skirt_s_link_joins_the_first_bone_of_the_file(self):
        figure = Figure(); figure.called = {'センター': ('下半身', ''), '下半身': ('腰', '')}; figure.bone('裾', figure.bones[0][1], 'センター'); figure.bone('裾ＩＫ', (0, 5, 0), 'センター'); figure.iks['裾ＩＫ'] = '裾', ['裾']
        first = figure.box('裾'); model = self.read(figure); self.assertEqual((model.left_out, model.meshes[0].joints[first, 0]), ([], model.humanoid['hips']))

    def test_numbers_of_nothing_are_refused(self):
        """-1 stands for none."""
        def tail(figure, i):figure.tails['頭'] = i
        def texture(figure, i):figure.materials = [('服', 1, i, len(figure.triangles))]
        def group(figure, i):figure.morphs = [('組', 0, [figure.index(i, 4)+struct.pack('<f', 1)])]
        for edit, code in ((tail, 'joint'), (texture, 'index'), (group, 'morph')):
            for i in (-1, 99, -2):
                with self.subTest(code, i=i):
                    figure = Figure(); edit(figure, i)
                    if i == -1:self.read(figure); continue
                    with self.assertRaisesRegex(ValueError, f'^unsupported_model:{code}:'):self.read(figure)

    def test_the_command_replaces_nothing_and_leaves_no_part(self):
        # A folder that is not there yet, and a name as long as a folder's entries may be.
        out = self.folder/'made/new'/('x'*248+'.acchar'); (self.folder/'card.json').write_text('{}', encoding='utf-8')
        run = lambda out=out, id='box': import_model.main(['m.pmx', *(f'--{k}={v}' for k, v in dict(library='l', base='b', id=id, name='x', persona=self.folder/'card.json', out=out).items())])
        def write(base, model, id, name, persona, path):path.write_bytes(b'new'); return {}
        def files():return [(p.name, p.read_bytes()) for p in out.parent.iterdir()]
        with mock.patch.multiple(import_model, Library=mock.DEFAULT, Package=mock.DEFAULT, formats=mock.DEFAULT, print=mock.DEFAULT, taken=mock.DEFAULT, create=True) as held, mock.patch.object(import_model.build, 'write', side_effect=write):
            held['taken'].return_value = {'b', 'taken'}
            for args, code in ((dict(out=self.folder/'x.zip'), 'unsupported_package_file'), (dict(id='b'), 'invalid_character_id'), (dict(id='taken'), 'invalid_character_id')):
                with self.subTest(code), self.assertRaisesRegex(ValueError, code):run(**args)
            held['Package'].side_effect = [None, ValueError('broken')]
            with self.assertRaisesRegex(ValueError, 'broken'):run()
            self.assertEqual(list(out.parent.iterdir()), [])
            held['Package'].side_effect = None
            with mock.patch.object(import_model.os, 'replace', side_effect=OSError('full')), self.assertRaisesRegex(OSError, 'full'):run()
            self.assertEqual(list(out.parent.iterdir()), []); run(); self.assertEqual(files(), [(out.name, b'new')])
            out.write_bytes(b'old')
            with self.assertRaisesRegex(ValueError, 'output_already_exists'):run()
            self.assertEqual(files(), [(out.name, b'old')]); out.unlink()
            # Another run writes the file after this one looked.
            held['Package'].side_effect = lambda path: out.write_bytes(b'other') if path.parent.parent == out.parent else None
            with mock.patch.object(import_model.os.path, 'lexists', return_value=False), self.assertRaisesRegex(ValueError, 'output_already_exists'):run()
            self.assertEqual(files(), [(out.name, b'other')])


if __name__ == '__main__':
    unittest.main()
