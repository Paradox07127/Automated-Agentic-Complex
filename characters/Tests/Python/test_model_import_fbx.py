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

PHONG, NOT_DRAWN = 'ShadingModel: "phong"\n', (('TransparentColor', 1, 1, 1), ('TransparencyFactor', 1))
BOX = 'Vertices: *24 {\na: -5,-5,-5,-5,-5,5,-5,5,-5,-5,5,5,5,-5,-5,5,-5,5,5,5,-5,5,5,5\n}\nPolygonVertexIndex: *24 {\na: 0,1,3,-3,4,6,7,-6,0,4,5,-2,2,3,7,-7,0,2,6,-5,1,5,7,-4\n}\n'
HIDDEN = 'Properties70: {\nP: "Visibility", "Visibility", "", "A",0\n}\n'


def flat(*rgba, size=(2, 2)):return tga(np.full((*size, 4), rgba, np.uint8))


def values(rows):
    """Properties70 of (name, numbers ...) rows."""
    return 'Properties70: {\n'+''.join(f'P: "{n}", "{"Color" if len(v) == 3 else "int" if isinstance(v[0], int) and "|" in n else "Number"}", "", "A",{",".join(map(str, v))}\n' for n, *v in rows)+'}\n'


def changed(rows=None, model=PHONG, maps={}, objects='', links=(), first=(), edit=()):
    """figure() with its material's properties and textures (property -> file name), more objects and connections (`first`: before its own), and
    (old, new) replacements."""
    text = figure().decode(); links = list(links)
    if rows is not None:text = text.replace('Properties70: {\nP: "DiffuseColor", "Color", "", "A",0.5,0.25,0.125\n}\n', model+values(rows))
    for i, (prop, name) in enumerate(maps.items(), 900):objects += f'Texture: {i}, "Texture::{i}", "" {{\nFileName: "{name}"\nRelativeFilename: "{name}"\n}}\n'; links.append((i, 3, prop))
    for old, new in edit:
        if old not in text:raise ValueError(old)
        text = text.replace(old, new, 1)
    def rows_of(links):return ''.join(f'C: "O{"P" if of else "O"}",{a},{b}'+''.join(f', "{p}"' for p in of)+'\n' for a, b, *of in links)
    head, tail = text.split('}\nConnections: {\n'); return (head+objects+'}\nConnections: {\n'+rows_of(first)+tail[:-2]+rows_of(links)+'}\n').encode()


def box(node, parent, material=None, inside='', extra=''):
    """(objects, links) of a box without a skin, its node under `parent`."""
    objects = f'Model: {node}, "Model::box{node}", "Mesh" {{\n{inside}}}\nGeometry: {node+1}, "Geometry::", "Mesh" {{\n{BOX}{extra}}}\n'
    return objects, [(node, parent), (node+1, node), *([] if material is None else [(material, node)])]


class Fbx(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.folder = Path(folder.name)

    def read(self, data, **pictures):
        for name, picture in pictures.items():(self.folder/(name+'.tga')).write_bytes(picture)
        path = self.folder/'model.fbx'; path.write_bytes(data); return formats.read(path)

    def suit(self, *args, pictures={}, **kwargs):return self.read(changed(*args, **kwargs), **pictures).materials[0]

    def test_the_opacity_a_file_states(self):
        for rows, opacity in (((('TransparentColor', 1, 1, 1), ('TransparencyFactor', .25)), .75), ((('TransparentColor', 1, 1, 1),), 1), ((('TransparencyFactor', 1),), 1),
                              ((('TransparentColor', 0, 0, 0), ('TransparencyFactor', 1), ('Opacity', 1)), 1), ((*NOT_DRAWN, ('Opacity', .5)), .5)):
            with self.subTest(rows):m = self.suit(rows); self.assertEqual((round(m.factor[3], 6), m.alpha), (opacity, 'opaque' if opacity == 1 else 'blend'))
        # Her only material: a file that states 0 for all of them means none of them.
        self.assertEqual(len(self.read(changed(NOT_DRAWN)).meshes), 1)
        objects, links = box(30, 100, 70); objects += 'Material: 70, "Material::Gone", "" {\n'+PHONG+values(NOT_DRAWN)+'}\n'; self.assertEqual([m.name for m in self.read(changed(objects=objects, links=links)).meshes], ['Suit'])

    def test_an_opacity_map_cuts_the_colour_out(self):
        pictures = dict(cloth=flat(*CLOTH, 255), veil=flat(64, 64, 64, 255, size=(4, 1)), hair_opacity=flat(64, 64, 64, 255), own=flat(9, 9, 9, 40)); color = {'DiffuseColor': 'cloth.tga'}
        for file, alpha, shape in (('veil', 191, (4, 2)), ('hair_opacity', 64, (2, 2)), ('own', 40, (2, 2))):
            with self.subTest(file):
                m = self.suit(NOT_DRAWN, maps={**color, 'TransparentColor': file+'.tga'}, pictures=pictures); self.assertEqual((m.alpha, m.factor[3], m.color.shape[:2]), ('mask', 1, shape))
                self.assertEqual(np.unique(m.color.reshape(-1, 4), axis=0).tolist(), [[*CLOTH, alpha]])
        m = self.suit((), maps={'TransparentColor': 'own.tga'}); self.assertEqual((m.alpha, m.color[0, 0].tolist()), ('mask', [255, 255, 255, 40]))
        model = self.read(changed((), maps={**color, 'TransparentColor': 'gone.tga'})); m = model.materials[0]; self.assertEqual((m.alpha, m.color[0, 0].tolist(), model.left_out), ('opaque', [*CLOTH, 255], ['missing_texture:gone.tga']))

    def test_a_tint_multiplies_a_texture_and_an_exporter_s_grey_does_not(self):
        pictures = dict(cloth=flat(*CLOTH, 255))
        for own, want in (((.8,)*3, (1,)*3), ((0,)*3, (1,)*3), ((.5, .25, .125),)*2):
            with self.subTest(own):
                m = self.suit((('DiffuseColor', *own), ('EmissiveColor', *own)), maps={'DiffuseColor': 'cloth.tga', 'EmissiveColor': 'cloth.tga'}, pictures=pictures)
                self.assertIsNotNone(m.emission); np.testing.assert_allclose((m.factor[:3], m.emission_factor), (want, want))

    def test_a_texture_that_is_switched_off_is_not_used(self):
        for on in (1, 0):
            rows = ('3dsMax|ClassIDa', 0x3d6b1cec), ('3dsMax|ClassIDb', 0xdeadc001-2**32), ('3dsMax|Parameters|base_color_map_on', on)
            m = self.suit(rows, 'ShadingModel: "unknown"\n', {'3dsMax|Parameters|base_color_map': 'cloth.tga'}, pictures=dict(cloth=flat(*CLOTH, 255))); self.assertEqual(m.color is None, not on)

    def test_what_the_file_hides_is_left_out(self):
        """A hidden box, one in a hidden group, and a face that is a hole; not her body when her bones are hidden."""
        parts = [box(30, 100, inside=HIDDEN), box(40, 50), box(60, 100, extra='LayerElementHole: 0 {\nMappingInformationType: "ByPolygon"\nHole: *6 {\na: 0,1,0,0,0,0\n}\n}\n')]
        group = f'Model: 50, "Model::group", "Null" {{\n{HIDDEN}}}\n'; objects, links = ''.join(o for o, _ in parts)+group, [(50, 100), *(row for _, rows in parts for row in rows)]
        bones = [('"Model::mixamorig:Hips", "LimbNode" {\nProperties70: {\n', '"Model::mixamorig:Hips", "LimbNode" {\nProperties70: {\nP: "Visibility", "Visibility", "", "A",0\n')]
        for edit in ((), bones):self.assertEqual([(m.name, len(m.triangles)) for m in self.read(changed(objects=objects, links=links, edit=edit)).meshes], [('Suit', 12*13+12*2), ('box60', 10)])

    def test_the_default_strength_of_a_shape_key(self):
        channel = 'Deformer: 6, "Deformer::blendShape1.eyeBlink_L", "BlendShapeChannel" {\n'
        def weights(percent):return fbx.document(changed(edit=[(channel, channel+f'DeformPercent: {percent}\n'), ('a: 100.0\n', 'a: 50.0\n')]))['json']['meshes'][0]['weights']
        self.assertEqual((weights(0), weights(25)), ([0], [.5]))

    def test_an_empty_skin_before_the_real_one(self):
        for inside, more in (('', ''), ('', 'Deformer: 9, "SubDeformer::", "Cluster" {\n}\n')):
            links = [(8, 2)]+([(9, 8), (100, 9)] if more else []); model = self.read(changed(objects='Deformer: 8, "Deformer::", "Skin" {\n}\n'+more, first=links)); mesh = model.meshes[0]
            head = mesh.positions[(mesh.joints[:, 0] == model.humanoid['head']) & (mesh.weights[:, 0] == 1)]; np.testing.assert_allclose((head.min(0), head.max(0)), ((-.05, 1.15, -.05), (.05, 1.25, .05)), atol=1e-5)

    def test_a_mirrored_box_is_right_side_out(self):
        for scale in (1, -1):
            objects, links = box(30, 100, inside=f'Properties70: {{\nP: "GeometricScaling", "Vector3D", "Vector", "",{scale},1,1\n}}\n'); mesh = self.read(changed(objects=objects, links=links)).meshes[1]
            p = mesh.positions[mesh.triangles]; out = np.cross(p[:, 1]-p[:, 0], p[:, 2]-p[:, 0]); middle = mesh.positions.mean(0)
            self.assertGreater((out*(p.mean(1)-middle)).sum(1).min(), 0); self.assertGreater((mesh.normals*(mesh.positions-middle)).sum(1).min(), 0)

    def test_metal_and_roughness_maps(self):
        """Two materials share them: read once, joined at the larger size."""
        for name, picture in dict(metal=flat(200, 0, 0, 255, size=(4, 2)), rough=flat(90, 0, 0, 255, size=(2, 8))).items():(self.folder/(name+'.tga')).write_bytes(picture)
        objects, links = box(30, 100, 70); objects += 'Material: 70, "Material::Other", "" {\n'+PHONG+'}\n'; links += [(900, 70, 'ReflectionFactor'), (901, 70, 'ShininessExponent')]
        with mock.patch.object(images, 'decode', wraps=images.decode) as decode:model = self.read(changed((), maps={'ReflectionFactor': 'metal.tga', 'ShininessExponent': 'rough.tga'}, objects=objects, links=links))
        a, b = (m.metal_map for m in model.materials[:2]); self.assertIs(a, b); self.assertEqual(decode.call_count, 2); self.assertEqual((a.shape, a[0, 0].tolist()), ((4, 8, 4), [255, 90, 200, 255]))

    def test_a_prop_of_no_size_and_a_place_out_of_range(self):
        """Exporters hide a prop by a size of nothing; a place past the largest number is not read as 0."""
        def place(key, *v):return box(30, 100, inside=f'Properties70: {{\nP: "{key}", "{key}", "", "A",{",".join(map(str, v))}\n}}\n')
        objects, links = place('Lcl Scaling', 0, 0, 0); self.assertEqual(self.read(changed(objects=objects, links=links)).meshes[0].name, 'Suit')
        objects, links = place('Lcl Translation', '1e999', 0, 0)
        with self.assertRaisesRegex(ValueError, '^unsupported_model:fbx:transform$'):self.read(changed(objects=objects, links=links))

    def test_a_blender_shape_key_s_own_weights(self):
        """Blender writes a weight for each vertex a shape key moves; one vertex named twice moves by both."""
        head = 8*2; blender = ('FBXVersion: 7400\n', 'FBXVersion: 7400\nCreator: "Blender (stable FBX IO) - 3.6.0 - 4.37.7"\n')
        edit = [blender, ('FullWeights: *1 {\na: 100.0\n}', 'FullWeights: *2 {\na: 50,100\n}'), (f'a: {head+1},{8*15+5}\n', f'a: {head+1},{head+1}\n'), ('a: 0.0,-1.0,0.0,0.0,9.0,0.0\n', 'a: 0.0,-1.0,0.0,0.0,-1.0,0.0\n')]
        at, moves = self.read(changed(edit=edit)).meshes[0].morphs['blendShape1.eyeBlink_L']; self.assertEqual(len(at), 3); np.testing.assert_allclose(moves, [[0, -.015, 0]]*3, atol=1e-6)

    def test_an_in_between_shape_is_told(self):
        shape = 'Geometry: 8, "Geometry::half", "Shape" {\nIndexes: *1 {\na: 17\n}\nVertices: *3 {\na: 0,-1,0\n}\n}\n'
        model = self.read(changed(objects=shape, links=[(8, 6)], edit=[('FullWeights: *1 {\na: 100.0\n}', 'FullWeights: *2 {\na: 50,100\n}')]))
        self.assertEqual(model.left_out, ['in_between:blendShape1.eyeBlink_L'])
        self.assertEqual(self.read(changed()).left_out, [])

    def test_a_texture_s_own_uv_set_and_its_transform(self):
        def uv(name, value):return f'LayerElementUV: {name[0]} {{\nName: "{name}"\nMappingInformationType: "ByPolygonVertex"\nReferenceInformationType: "Direct"\nUV: *48 {{\na: {",".join([value]*24)}\n}}\n}}\n'
        for own, scale, want in (('second', 2, (.125, .75)), ('second', 1, (.25, .5)), ('default', 2, (0, 1))):
            with self.subTest(own=own, scale=scale):
                texture = f'Texture: 900, "Texture::900", "" {{\nFileName: "cloth.tga"\nRelativeFilename: "cloth.tga"\nProperties70: {{\nP: "UVSet", "KString", "", "", "{own}"\nP: "Scaling", "Vector", "", "A",{scale},{scale},1\n}}\n}}\n'
                objects, links = box(30, 100, 70, extra=uv('first', '0,0')+uv('second', '0.25,0.5')); objects += 'Material: 70, "Material::Other", "" {\n'+PHONG+'}\n'+texture
                mesh = self.read(changed(objects=objects, links=[*links, (900, 70, 'DiffuseColor')]), cloth=flat(*CLOTH, 255)).meshes[1]; np.testing.assert_allclose(mesh.uvs, [want]*len(mesh.uvs), atol=1e-6)

    def test_the_textures_of_a_hidden_part_are_not_read(self):
        objects, links = box(30, 100, 70, inside=HIDDEN); objects += 'Material: 70, "Material::Spare", "" {\n'+PHONG+'}\nTexture: 900, "Texture::900", "" {\nFileName: "spare.tga"\n}\n'
        model = self.read(changed(objects=objects, links=[*links, (900, 70, 'DiffuseColor')])); self.assertEqual((model.left_out, 'Spare' in [m.name for m in model.materials]), ([], False))

    def test_the_layers_of_a_texture_past_the_first_are_told(self):
        textures = ''.join(f'Texture: {i}, "Texture::{i}", "" {{\nFileName: "{n}.tga"\nRelativeFilename: "{n}.tga"\n}}\n' for i, n in ((900, 'cloth'), (901, 'decal')))
        model = self.read(changed((), objects='LayeredTexture: 950, "LayeredTexture::", "" {\n}\n'+textures, links=[(900, 950), (901, 950), (950, 3, 'DiffuseColor')]), cloth=flat(*CLOTH, 255), decal=flat(9, 9, 9, 255))
        self.assertEqual((model.materials[0].color[0, 0].tolist(), model.left_out), ([*CLOTH, 255], ['texture_layer:decal.tga']))

    def test_a_glossiness_map_is_turned_to_roughness(self):
        for inverse, green in ((1, 195), (0, 60)):
            rows = ('3dsMax|ClassIDa', 0x3d6b1cec), ('3dsMax|ClassIDb', 0xdeadc001-2**32), ('3dsMax|Parameters|roughness_inv', inverse), ('3dsMax|Parameters|roughness_map_on', 1)
            m = self.suit(rows, 'ShadingModel: "unknown"\n', {'3dsMax|Parameters|roughness_map': 'gloss.tga'}, pictures=dict(gloss=flat(60, 60, 60, 255))); self.assertEqual(m.metal_map[0, 0, 1], green)

    def test_only_a_file_s_own_name_tells_what_its_map_is(self):
        self.assertIsNone(self.suit((), maps={'ReflectionFactor': 'metalwork/plate.tga'}, pictures=dict(plate=flat(200, 0, 0, 255))).metal_map)

    def test_an_empty_skin_leaves_a_part_on_its_own_node(self):
        objects, links = box(30, 100); own = self.read(changed(objects=objects, links=links)).meshes[1]
        mesh = self.read(changed(objects=objects+'Deformer: 8, "Deformer::", "Skin" {\n}\nDeformer: 9, "SubDeformer::", "Cluster" {\n}\n', links=[*links, (8, 31), (9, 8), (101, 9)])).meshes[1]
        self.assertEqual(mesh.joints.tolist(), own.joints.tolist()); np.testing.assert_allclose(mesh.positions, own.positions, atol=1e-6)

    def test_the_maps_made_from_pictures_count_against_their_budget(self):
        maps = {'DiffuseColor': 'cloth.tga', 'ReflectionFactor': 'metal.tga', 'ShininessExponent': 'rough.tga', 'TransparentColor': 'veil.tga'}
        pictures = dict(cloth=flat(*CLOTH, 255), metal=flat(200, 0, 0, 255, size=(4, 2)), rough=flat(90, 0, 0, 255, size=(2, 8)), veil=flat(64, 64, 64, 255, size=(4, 1)))
        self.assertEqual(self.suit(NOT_DRAWN, maps=maps, pictures=pictures).metal_map.shape, (4, 8, 4))
        with mock.patch.object(images, 'MAX_PIXELS', 30), self.assertRaisesRegex(ValueError, '^unsupported_model:images_too_large:veil.tga$'):self.suit(NOT_DRAWN, maps=maps, pictures=pictures)

    def test_too_much_output_is_refused_before_it_is_read(self):
        with mock.patch.object(fbx, 'MAX_OUTPUT', 1000), self.assertRaisesRegex(ValueError, '^unsupported_model:too_large:output$'):self.read(figure())


if __name__ == '__main__':
    unittest.main()
