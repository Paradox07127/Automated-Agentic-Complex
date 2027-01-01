"""What an FBX file says of its colours, its see-through and hidden parts and its default shape: test_model_import_formats' figure, changed."""
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import numpy as np

from test_model_import import CLOTH
from test_model_import_formats import figure
from test_model_import_images import tga
from agentic_complex_build.model_import import fbx, formats, images
from agentic_complex_build.motion_import import fbx as motion

PHONG, NOT_DRAWN = 'ShadingModel: "phong"\n', (('TransparentColor', 1, 1, 1), ('TransparencyFactor', 1))
BOX = 'Vertices: *24 {\na: -5,-5,-5,-5,-5,5,-5,5,-5,-5,5,5,5,-5,-5,5,-5,5,5,5,-5,5,5,5\n}\nPolygonVertexIndex: *24 {\na: 0,1,3,-3,4,6,7,-6,0,4,5,-2,2,3,7,-7,0,2,6,-5,1,5,7,-4\n}\n'
HIDDEN = 'Properties70: {\nP: "Visibility", "Visibility", "", "A",0\n}\n'


def flat(*rgba, size=(2, 2)):return tga(np.full((*size, 4), rgba, np.uint8))


def values(rows):
    """Properties70 of (name, numbers ...) rows."""
    return 'Properties70: {\n'+''.join(f'P: "{n}", "{"Color" if len(v) == 3 else "int" if isinstance(v[0], int) and "|" in n else "Number"}", "", "A",{",".join(map(str, v))}\n' for n, *v in rows)+'}\n'


def changed(rows=None, model=PHONG, maps={}, objects='', links=(), edit=()):
    """figure() with its material's properties and textures (property -> file name), more objects and connections, and
    (old, new) replacements."""
    text = figure().decode(); links = list(links)
    if rows is not None:text = text.replace('Properties70: {\nP: "DiffuseColor", "Color", "", "A",0.5,0.25,0.125\n}\n', model+values(rows))
    for i, (prop, name) in enumerate(maps.items(), 900):objects += f'Texture: {i}, "Texture::{i}", "" {{\nFileName: "{name}"\nRelativeFilename: "{name}"\n}}\n'; links.append((i, 3, prop))
    for old, new in edit:
        if old not in text:raise ValueError(old)
        text = text.replace(old, new, 1)
    def rows_of(links):return ''.join(f'C: "O{"P" if of else "O"}",{a},{b}'+''.join(f', "{p}"' for p in of)+'\n' for a, b, *of in links)
    head, tail = text.split('}\nConnections: {\n'); return (head+objects+'}\nConnections: {\n'+tail[:-2]+rows_of(links)+'}\n').encode()


def box(node, parent, inside='', extra=''):
    """(objects, links) of a box without a skin, its node under `parent`."""
    objects = f'Model: {node}, "Model::box{node}", "Mesh" {{\n{inside}}}\nGeometry: {node+1}, "Geometry::", "Mesh" {{\n{BOX}{extra}}}\n'
    return objects, [(node, parent), (node+1, node)]


class Fbx(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.folder = Path(folder.name)

    def read(self, data, **pictures):
        for name, picture in pictures.items():(self.folder/(name+'.tga')).write_bytes(picture)
        path = self.folder/'model.fbx'; path.write_bytes(data); return formats.read(path)

    def suit(self, *args, pictures={}, **kwargs):return self.read(changed(*args, **kwargs), **pictures).materials[0]

    def test_an_opacity_map_cuts_the_colour_out(self):
        pictures = dict(cloth=flat(*CLOTH, 255), veil=flat(64, 64, 64, 255, size=(4, 1)), hair_opacity=flat(64, 64, 64, 255), own=flat(9, 9, 9, 40)); color = {'DiffuseColor': 'cloth.tga'}
        for file, alpha, shape in (('veil', 191, (4, 2)), ('hair_opacity', 64, (2, 2)), ('own', 40, (2, 2))):
            with self.subTest(file):
                m = self.suit(NOT_DRAWN, maps={**color, 'TransparentColor': file+'.tga'}, pictures=pictures); self.assertEqual((m.alpha, m.factor[3], m.color.shape[:2]), ('mask', 1, shape))
                self.assertEqual(np.unique(m.color.reshape(-1, 4), axis=0).tolist(), [[*CLOTH, alpha]])
        m = self.suit((), maps={'TransparentColor': 'own.tga'}); self.assertEqual((m.alpha, m.color[0, 0].tolist()), ('mask', [255, 255, 255, 40]))
        model = self.read(changed((), maps={**color, 'TransparentColor': 'gone.tga'})); m = model.materials[0]; self.assertEqual((m.alpha, m.color[0, 0].tolist(), model.left_out), ('opaque', [*CLOTH, 255], ['missing_texture:gone.tga']))

    def test_maps_that_are_joined_count_as_pictures(self):
        given = dict(pictures=dict(cloth=flat(*CLOTH, 255, size=(64, 1)), veil=flat(9, 9, 9, 255, size=(1, 64))), maps=dict(DiffuseColor='cloth.tga', TransparentColor='veil.tga'))
        self.assertEqual(self.suit(**given).color.shape, (64, 64, 4))
        with mock.patch.object(images, 'MAX_PIXELS', 2048), self.assertRaisesRegex(ValueError, 'images_too_large'):self.suit(**given)

    def test_what_the_file_hides_is_left_out(self):
        """A hidden box, one in a hidden group, and a face that is a hole; not her body when her bones are hidden."""
        parts = [box(30, 100, inside=HIDDEN), box(40, 50), box(60, 100, extra='LayerElementHole: 0 {\nMappingInformationType: "ByPolygon"\nHole: *6 {\na: 0,1,0,0,0,0\n}\n}\n')]
        group = f'Model: 50, "Model::group", "Null" {{\n{HIDDEN}}}\n'; objects, links = ''.join(o for o, _ in parts)+group, [(50, 100), *(row for _, rows in parts for row in rows)]
        bones = [('"Model::mixamorig:Hips", "LimbNode" {\nProperties70: {\n', '"Model::mixamorig:Hips", "LimbNode" {\nProperties70: {\nP: "Visibility", "Visibility", "", "A",0\n')]
        for edit in ((), bones):self.assertEqual([(m.name, len(m.triangles)) for m in self.read(changed(objects=objects, links=links, edit=edit)).meshes], [('Suit', 12*13+12*2), ('box60', 10)])

    def test_a_mirrored_box_is_right_side_out(self):
        for scale in (1, -1):
            objects, links = box(30, 100, inside=f'Properties70: {{\nP: "GeometricScaling", "Vector3D", "Vector", "",{scale},1,1\n}}\n'); mesh = self.read(changed(objects=objects, links=links)).meshes[1]
            p = mesh.positions[mesh.triangles]; out = np.cross(p[:, 1]-p[:, 0], p[:, 2]-p[:, 0]); middle = mesh.positions.mean(0)
            self.assertGreater((out*(p.mean(1)-middle)).sum(1).min(), 0); self.assertGreater((mesh.normals*(mesh.positions-middle)).sum(1).min(), 0)

    def test_too_much_output_is_refused_before_it_is_read(self):
        with mock.patch.object(fbx, 'MAX_OUTPUT', 1000), self.assertRaisesRegex(ValueError, '^unsupported_model:too_large:output$'):self.read(figure())

    def test_a_take_moves_the_bones_it_names(self):
        second, moved = 46186158000, 100
        objects = (f'AnimationStack: 800, "AnimStack::Hop", "" {{\nProperties70: {{\nP: "LocalStart", "KTime", "Time", "",0\nP: "LocalStop", "KTime", "Time", "",{second}\n}}\n}}\nAnimationLayer: 801, "AnimLayer::", "" {{\n}}\n'
                   f'AnimationCurveNode: 802, "AnimCurveNode::T", "" {{\n{values([("d|X", 0.), ("d|Y", 0.), ("d|Z", 0.)])}}}\n'
                   f'AnimationCurve: 803, "AnimCurve::", "" {{\nKeyVer: 4008\nKeyTime: *2 {{\na: 0,{second}\n}}\nKeyValueFloat: *2 {{\na: 0,{moved}\n}}\nKeyAttrFlags: *1 {{\na: 24836\n}}\nKeyAttrDataFloat: *4 {{\na: 0,0,0,0\n}}\nKeyAttrRefCount: *1 {{\na: 2\n}}\n}}\n')
        links = [(801, 800), (802, 801), (802, 100, 'Lcl Translation'), (803, 802, 'd|X')]; edit = [('mixamorig:Spine', 'mixamorig:Neck')]; path = self.folder/'动作.fbx'
        path.write_bytes(changed(objects=objects, links=links, edit=edit)); self.assertEqual([(t['name'], t['frames']) for t in motion.probe(path)['takes']], [('Hop', 31)])
        take = motion.load(path); self.assertEqual((take.takes, len(take.xyz)), (1, 31)); np.testing.assert_allclose(take.xyz[-1, :, 0]-take.xyz[0, :, 0], moved, atol=1e-6)
        still = 'AnimationStack: 790, "AnimStack::Still", "" {\n}\nAnimationLayer: 791, "AnimLayer::", "" {\n}\n'; layer = [(791, 790)]
        path.write_bytes(changed(objects=still+objects, links=layer+links, edit=edit)); self.assertEqual([(t['index'], t['name']) for t in motion.probe(path)['takes']], [(1, 'Hop')])
        path.write_bytes(changed(objects=objects.replace(str(second), str(361*second)), links=links, edit=edit))
        for read in (motion.probe, motion.load):
            with self.subTest(read), self.assertRaisesRegex(ValueError, '^too_long$'):read(path)
        path.write_bytes(changed(objects=still, links=layer, edit=edit))
        with self.assertRaisesRegex(ValueError, '^no_animation$'):motion.probe(path)
        path.write_bytes(changed(edit=edit))
        with self.assertRaisesRegex(ValueError, '^no_animation$'):motion.load(path)


if __name__ == '__main__':
    unittest.main()
