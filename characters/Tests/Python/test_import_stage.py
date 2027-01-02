"""A stage written here, through import_stage to the file the renderers read."""
import contextlib
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import zipfile

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT/'characters'), str(ROOT/'characters/packaging'), str(ROOT/'agent/agentd')]
import container
from agentic_complex_build import import_stage
from agentic_complex_build.model_import import images
from stage_fixtures import WHITE, pmx, png, quad, write_stage


class ImportStage(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.folder = Path(folder.name); write_stage(self.folder)

    def packed(self):
        """(stage.json, the file, the line it prints)."""
        with contextlib.redirect_stdout(io.StringIO()) as out:import_stage.main([str(self.folder), '--output', str(self.folder/'out/stage.acstage')])
        package = container.Package(self.folder/'out/stage.acstage'); return json.loads(package.read('stage.json')), package, json.loads(out.getvalue())

    def test_a_stage_keeps_its_triangles_places_and_pictures(self):
        document, package, said = self.packed(); vertices = np.frombuffer(package.read('vertices.bin'), '<f4').reshape(-1, 5); indices = np.frombuffer(package.read('indices.bin'), '<u4')
        floor, wall, glass, pillar, hedge = document['materials']
        self.assertEqual((said['triangles'], said['textures'], said['left_out']), (20, 3, [])); self.assertEqual([m['count'] for m in document['materials']], [6, 12, 6, 30, 6])
        # In the file's own axes and units: the renderer has the dance to place them by.
        here = vertices[indices[pillar['first']:pillar['first']+pillar['count']], :3]; self.assertEqual((here.min(0).tolist(), here.max(0).tolist()), ([-9, 0, -7], [-6, 22, -4]))
        self.assertEqual([(m['blend'], m['cutoff'], m['two_sided'], m['texture'] is None) for m in document['materials']],
                         [(False, 0, False, False), (False, 0, False, False), (True, 0, True, True), (False, 0, False, True), (False, .5, True, False)])
        self.assertAlmostEqual(glass['tint'][3], .4, places=6); self.assertAlmostEqual(floor['tint'][0], 1, places=6)
        # Its diffuse colour in the light of MikuMikuDance plus the ambient one, as light.
        self.assertAlmostEqual(pillar['tint'][2], ((.2*154/255+.1+.055)/1.055)**2.4, places=5)
        t = document['textures'][floor['texture']]; self.assertEqual((t['format'], t['width'], t['height'], t['mips']), ('bc7', 256, 256, 9))
        block = images.bc7_pixels(np.frombuffer(package.read(t['file'])[(10*64+10)*16:][:16], np.uint8).reshape(1, 16))[0, 0]; np.testing.assert_allclose(block, (150, 155, 170, 255), atol=3)

    def test_a_picture_that_is_missing_leaves_its_surface_plain(self):
        (self.folder/'tex/floor.png').unlink(); document, _, said = self.packed()
        self.assertEqual(said['left_out'], ['missing_texture:tex\\floor.png']); self.assertIsNone(document['materials'][0]['texture']); self.assertEqual(len(document['textures']), 2)

    def test_its_own_files_read_the_same_apart_from_what_lay_around_them(self):
        """A model in a folder of its own, whose pictures lie beside that folder, two folders down in a ZIP with more in it."""
        data = (self.folder/'stage.pmx').read_bytes().replace('tex\\'.encode('utf-16-le'), '..\\\\'.encode('utf-16-le')); names = {}
        with zipfile.ZipFile(self.folder/'all.zip', 'w') as z:
            z.writestr('MMD/Hall/model/stage.pmx', data); z.writestr('MMD/readme.txt', '')
            for p in (self.folder/'tex').iterdir():z.writestr('MMD/Hall/'+p.name, p.read_bytes())
        files, [model] = import_stage.opened(self.folder/'all.zip')
        with zipfile.ZipFile(self.folder/'own.zip', 'w') as z:
            for name, held in import_stage.own_files(files, model, []):z.writestr(name, held); names[name] = len(held)
        self.assertEqual(sorted(names), ['floor.png', 'hedge.png', 'model/stage.pmx', 'wall.png'])
        entries, left_out = import_stage.write(self.folder/'own.zip', self.folder/'own.acstage')
        self.assertEqual((left_out, sum(n.startswith('textures/') for n in entries)), ([], 3))

    def test_a_picture_that_moved_is_kept_and_a_broken_one_costs_only_itself(self):
        (self.folder/'tex/floor.png').rename(self.folder/'floor.png'); (self.folder/'all').mkdir(); whole = (self.folder/'tex/hedge.png').read_bytes()
        with zipfile.ZipFile(self.folder/'all.zip', 'w') as z:
            for name in ('stage.pmx', 'floor.png', 'tex/wall.png', 'tex/hedge.png'):z.write(self.folder/name, name)
        data = (self.folder/'all.zip').read_bytes(); at = data.index(whole)+len(whole)//2; (self.folder/'all.zip').write_bytes(data[:at]+bytes([data[at] ^ 1])+data[at+1:])
        files, [model] = import_stage.opened(self.folder/'all.zip'); left_out = []; self.assertEqual(import_stage.look(files, model)[2], ['floor.png', 'tex/wall.png', 'tex/hedge.png'])
        self.assertEqual([n for n, _ in import_stage.own_files(files, model, left_out)], ['stage.pmx', 'floor.png', 'tex/wall.png']); self.assertEqual(left_out, ['image_format:tex\\hedge.png'])
        entries, told = import_stage.stage(files, model); self.assertEqual((told, sum(n.startswith('textures/') for n in entries)), (['image_format:tex\\hedge.png'], 2))

    def test_each_of_many_pictures_stays_on_its_own_surface(self):
        """More than are read together, a broken one among them: each surface in one colour of its own."""
        colours = [(20*k, 255-20*k, 90, 255) for k in range(11)]; (self.folder/'many').mkdir()
        for k, colour in enumerate(colours):(self.folder/'many'/('%d.png' % k)).write_bytes(png(np.full((8, 8, 4), colour, np.uint8)))
        (self.folder/'many/6.png').write_bytes(b'no picture')
        (self.folder/'many/stage.pmx').write_bytes(pmx([('m%d' % k, [quad((-60, k, -40), (120, 0, 0), (0, 0, 100))], *WHITE, k, False) for k in range(11)], ['%d.png' % k for k in range(11)]))
        files, [model] = import_stage.opened(self.folder/'many'); left_out = []
        with zipfile.ZipFile(self.folder/'many.zip', 'w') as z:
            for name, held in import_stage.own_files(files, model, left_out):z.writestr(name, held)
        self.assertEqual(left_out, ['image_format:6.png']); entries, _ = import_stage.write(self.folder/'many.zip', self.folder/'many.acstage'); document = json.loads(entries['stage.json'])
        seen = [None if (t := m['texture']) is None else tuple(entries[document['textures'][t]['file']][:4]) for m in document['materials']]
        self.assertEqual(seen, [None if k == 6 else colour for k, colour in enumerate(colours)])

    def test_a_vertex_without_a_bone_and_a_colour_that_is_none_do_not_spoil_a_stage(self):
        path = self.folder/'stage.pmx'; data = bytearray(path.read_bytes()); at = 17
        for _ in range(4):at += 4+struct.unpack_from('<i', data, at)[0]
        data[at+4+33] = 255; name = '柱'.encode('utf-16-le'); struct.pack_into('<f', data, data.index(name)+len(name)+4, float('nan')); path.write_bytes(data)
        files, [model] = import_stage.opened(path); self.assertEqual(import_stage.look(files, model)[:2], (False, True))
        document = json.loads(import_stage.stage(files, model)[0]['stage.json'], parse_constant=self.fail); self.assertEqual(document['materials'][3]['tint'][0], 1)

    def test_what_is_no_stage_writes_nothing(self):
        (self.folder/'stage.pmx').write_bytes(b'PMX nothing')
        with self.assertRaisesRegex(ValueError, 'unsupported_model:pmx_version'):import_stage.main([str(self.folder/'stage.pmx'), '--output', str(self.folder/'stage.acstage')])
        self.assertFalse((self.folder/'stage.acstage').exists())


if __name__ == '__main__':
    unittest.main()
