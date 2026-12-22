"""glTF and FBX files put together here, without VRM's fields, through the format detection and the readers to a Model."""
import base64
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest import mock

import numpy as np

from test_model_import import BODY, CLOTH, SKIN, body_vertices, packed, write_vrm
from agentic_complex_build.model_import import fbx, formats, glb, humanoid, source
from agentic_complex_build.model_import.model import REQUIRED, Bone, Mesh

LIMBS = ('UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot')
# System -> (hips, spine and head; the names of LIMBS, * where the side goes; the sides).
NAMES = {
    'mixamo': ('mixamorig:Hips mixamorig:Spine mixamorig:Head', 'mixamorig:*Arm mixamorig:*ForeArm mixamorig:*Hand mixamorig:*UpLeg mixamorig:*Leg mixamorig:*Foot', 'Left Right'),
    'ready_player_me': ('Hips Spine Head', '*Arm *ForeArm *Hand *UpLeg *Leg *Foot', 'Left Right'),
    'unreal': ('pelvis spine_01 head', 'upperarm_* lowerarm_* hand_* thigh_* calf_* foot_*', 'l r'),
    'biped': ('Bip001~Pelvis Bip001~Spine Bip001~Head', 'Bip001~*~UpperArm Bip001~*~Forearm Bip001~*~Hand Bip001~*~Thigh Bip001~*~Calf Bip001~*~Foot', 'L R'),
    'rocketbox': ('Bip01~Pelvis Bip01~Spine1 Bip01~Head', 'Bip01~*~UpperArm Bip01~*~Forearm Bip01~*~Hand Bip01~*~Thigh Bip01~*~Calf Bip01~*~Foot', 'L R'),
    'vroid': ('J_Bip_C_Hips J_Bip_C_Spine J_Bip_C_Head', 'J_Bip_*_UpperArm J_Bip_*_LowerArm J_Bip_*_Hand J_Bip_*_UpperLeg J_Bip_*_LowerLeg J_Bip_*_Foot', 'L R'),
    'rigify': ('DEF-spine DEF-spine.001 DEF-spine.006', 'DEF-upper_arm.* DEF-forearm.* DEF-hand.* DEF-thigh.* DEF-shin.* DEF-foot.*', 'L R'),
    'character_creator': ('CC_Base_Hip CC_Base_Waist CC_Base_Head', 'CC_Base_*_Upperarm CC_Base_*_Forearm CC_Base_*_Hand CC_Base_*_Thigh CC_Base_*_Calf CC_Base_*_Foot', 'L R'),
    'plain': ('ＨＩＰＳ torso head', '* arm|*_elbow|*Wrist|* leg|*-knee|*ankle', 'left right')}


def named(system):
    """BODY's slot -> the bone's name in the system."""
    centre, limbs, sides = NAMES[system]; limbs = limbs.split('|') if '|' in limbs else limbs.split(); out = dict(zip(('hips', 'spine', 'head'), centre.split()))
    out.update({side+part: n.replace('*', mark) for side, mark in zip(('left', 'right'), sides.split()) for part, n in zip(LIMBS, limbs)}); return {s: n.replace('~', ' ') for s, n in out.items()}


def bare(names, edit=lambda doc: None):
    """An edit of write_vrm's document: no VRM fields, its bones named by names; a bone it does not name gets a number."""
    def change(doc):
        del doc['extensions']; doc['meshes'][0]['extras'] = dict(targetNames=['eyeLookOutLeft'])
        for i, n in enumerate(doc['nodes'][:len(BODY)]):n['name'] = names.get(n['name'], f'b{i}')
        edit(doc)
    return change


def added(doc, values, kind, **extra):
    """The index of a new accessor of a document, its values in a buffer of their own."""
    a = np.asarray(values); code = dict(i1=5120, i2=5122, u2=5123, f4=5126)[a.dtype.str[1:]]
    doc['buffers'].append(dict(uri='data:;base64,'+base64.b64encode(a.tobytes()).decode(), byteLength=a.nbytes)); doc['bufferViews'].append(dict(buffer=len(doc['buffers'])-1, byteLength=a.nbytes))
    doc['accessors'].append(dict(bufferView=len(doc['bufferViews'])-1, componentType=code, count=len(a), type=kind, **extra)); return len(doc['accessors'])-1


def figure(posed=0.):
    """An FBX file in centimetres: a box a bone of BODY, skinned to where BODY has them, the left upper arm's node turned by `posed` degrees, a
    shape key that also names a vertex that is not there."""
    slots = [s for s in BODY if not s.endswith('Eye')]; at = {s: np.array(BODY[s][1])*100 for s in slots}; names = named('mixamo'); objects, links = [], [(1, 0), (2, 1), (3, 1), (4, 2)]
    corners = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)])*5.; quads = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]
    def array(key, values):values = np.asarray(values).ravel(); return f'{key}: *{len(values)} {{\na: '+','.join(map(str, values.tolist()))+'\n}\n'
    def node(i, kind, name, sub, inside=''):objects.append(f'{kind}: {i}, "{kind}::{name}", "{sub}" {{\n{inside}}}\n')
    def place(move, turn=0):return 'Properties70: {\n'+f'P: "Lcl Translation", "Lcl Translation", "", "A",{move[0]},{move[1]},{move[2]}\n'+f'P: "Lcl Rotation", "Lcl Rotation", "", "A",0,0,{turn}\n'+'}\n'
    faces = [[*(8*k+i for i in q[:3]), -(8*k+q[3])-1] for k in range(len(slots)) for q in quads]
    node(1, 'Model', 'Suit', 'Mesh'); node(2, 'Geometry', '', 'Mesh', array('Vertices', np.concatenate([corners+at[s] for s in slots]))+array('PolygonVertexIndex', faces))
    node(3, 'Material', 'Suit', '', 'Properties70: {\nP: "DiffuseColor", "Color", "", "A",0.5,0.25,0.125\n}\n'); node(4, 'Deformer', '', 'Skin'); head = 8*slots.index('head')
    node(5, 'Deformer', '', 'BlendShape'); node(6, 'Deformer', 'blendShape1.eyeBlink_L', 'BlendShapeChannel', array('FullWeights', [100.]))
    node(7, 'Geometry', 'eyeBlink_L', 'Shape', array('Indexes', [head+1, 8*len(slots)+5])+array('Vertices', [[0., -1, 0], [0., 9, 0]])); links += [(5, 2), (6, 5), (7, 6)]
    for k, s in enumerate(slots):
        parent = BODY[s][0]; bound = np.eye(4); bound[3, :3] = at[s]; back = np.eye(4); back[3, :3] = -at[s]
        node(100+k, 'Model', names[s], 'LimbNode', place(at[s]-(at[parent] if parent else 0), posed if s == 'leftUpperArm' else 0))
        node(200+k, 'Deformer', '', 'Cluster', array('Indexes', range(8*k, 8*k+8))+array('Weights', [1.]*8)+array('Transform', back)+array('TransformLink', bound))
        links += [(100+k, 100+slots.index(parent) if parent else 0), (200+k, 4), (100+k, 200+k)]
    axes = ''.join(f'P: "{n}", "int", "Integer", "",{v}\n' for n, v in (('UpAxis', 1), ('UpAxisSign', 1), ('FrontAxis', 2), ('FrontAxisSign', 1), ('CoordAxis', 0), ('CoordAxisSign', 1)))
    return ('; FBX 7.4.0 project file\nFBXHeaderExtension: {\nFBXVersion: 7400\n}\nGlobalSettings: {\nProperties70: {\n'+axes+'P: "UnitScaleFactor", "double", "Number", "",1\n}\n}\nObjects: {\n'
            + ''.join(objects)+'}\nConnections: {\n'+''.join(f'C: "OO",{a},{b}\n' for a, b in links)+'}\n').encode()


class Formats(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.folder = Path(folder.name)

    def read(self, data, name='model.fbx'):path = self.folder/name; path.write_bytes(data); return formats.read(path)

    def glb(self, names, legacy=False, edit=lambda doc: None):return formats.read(write_vrm(self.folder/'box.glb', legacy, edit=bare(names, edit)))

    def vrm(self, edit, legacy=False):return formats.read(write_vrm(self.folder/'box.vrm', legacy, edit=edit))

    def stands(self, model, slots=tuple(s for s in BODY if not s.endswith('Eye'))):
        """She is BODY, facing +Z, her left at +X, right side out."""
        for s in slots:np.testing.assert_allclose(model.bones[model.humanoid[s]].head, BODY[s][1], atol=1e-5, err_msg=s)
        for m in model.meshes:
            p = m.positions[m.triangles]; self.assertGreater((np.cross(p[:, 1]-p[:, 0], p[:, 2]-p[:, 0])*m.normals[m.triangles[:, 0]]).sum(1).min(), 0)

    def test_the_bones_of_each_system(self):
        for system in NAMES:
            with self.subTest(system):
                names = named(system); model = self.glb(names); self.stands(model); bones = model.bones; own = np.array([b.name in names.values() for b in bones])
                self.assertEqual(humanoid.body(bones, own, np.ones(len(bones)))[::2], (system, [])); self.assertEqual({s: bones[model.humanoid[s]].name for s in names}, names)

    def test_a_skeleton_without_names_is_told_by_its_shape(self):
        for legacy in (False, True):self.stands(self.glb({}, legacy))

    def test_a_figure_that_faces_away_is_turned(self):
        """write_vrm's legacy figure faces -Z, but for the moves of its shape key."""
        there, back = self.glb(named('unreal')), self.glb(named('unreal'), True); self.stands(back)
        for a, b in zip(there.meshes, back.meshes):np.testing.assert_allclose(a.positions, b.positions, atol=1e-6); np.testing.assert_allclose(a.normals, b.normals, atol=1e-6)
        (moved, moves), (_, turned) = (f.meshes[0].morphs['eyeLookOutLeft'] for f in (there, back)); self.assertEqual(moved.tolist(), list(range(8, 24))); np.testing.assert_allclose(turned, -moves, atol=1e-6)

    def test_a_pose_of_a_motion_in_the_nodes_does_not_count(self):
        def pose(doc):next(n for n in doc['nodes'] if n['name'] == 'upperarm_l')['rotation'] = [0, 0, .5, .75**.5]
        self.stands(self.glb(named('unreal'), edit=pose)); straight, posed = self.read(figure()), self.read(figure(40)); self.stands(straight); self.stands(posed)
        np.testing.assert_allclose(posed.meshes[0].positions, straight.meshes[0].positions, atol=1e-5)

    def test_a_prop_on_a_joint_keeps_its_turn_and_size(self):
        """The left hand is bound turned a quarter about Z and doubled, and holds a box of its own without a skin."""
        def prop(doc):
            hand = names.index('leftHand'); doc['nodes'][hand].update(rotation=[0, 0, .5**.5, .5**.5], scale=[2, 2, 2]); inverse = np.tile(np.eye(4), (len(names), 1, 1))
            inverse[:, :3, 3] = [-np.array(BODY[s][1]) for s in names]; bound = np.eye(4); bound[:3, :3] = 2*np.array([[0, -1, 0], [1, 0, 0], [0, 0, 1]]); bound[:3, 3] = BODY['leftHand'][1]; inverse[hand] = np.linalg.inv(bound)
            doc['skins'][0]['inverseBindMatrices'] = added(doc, inverse.transpose(0, 2, 1).reshape(-1, 16).astype('f4'), 'MAT4')
            box = np.array([[x, y, z] for x in (-.02, .02) for y in (-.01, .01) for z in (-.01, .01)], 'f4')
            doc['meshes'].append(dict(name='prop', primitives=[dict(attributes=dict(POSITION=added(doc, box, 'VEC3')), indices=added(doc, np.uint16([0, 1, 3, 4, 5, 7, 2, 6, 0]), 'SCALAR'))]))
            doc['nodes'][hand]['mesh'] = len(doc['meshes'])-1
        names = list(BODY); model = self.glb(named('unreal'), edit=prop); self.stands(model); mesh, = (m for m in model.meshes if m.name == 'prop')
        np.testing.assert_allclose(np.ptp(mesh.positions, axis=0), (.04, .08, .04), atol=1e-6); np.testing.assert_allclose(mesh.positions.mean(0), BODY['leftHand'][1], atol=1e-6)
        for a, b in zip(self.glb(named('unreal')).meshes, (m for m in model.meshes if m is not mesh)):np.testing.assert_allclose(a.positions, b.positions, atol=1e-6)

    def test_a_hidden_prop_far_away_does_not_count_to_her_height(self):
        def hidden(doc):
            doc['meshes'].append(dict(name='prop', primitives=[dict(attributes=dict(POSITION=added(doc, np.float32([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), 'VEC3')))]))
            doc['nodes'].append(dict(name='prop', mesh=len(doc['meshes'])-1, translation=[0, -10, 0], scale=[0, 0, 0])); doc['nodes'][0]['children'].append(len(doc['nodes'])-1)
        model = self.glb(named('unreal'), edit=hidden); self.assertEqual(model.left_out, [])
        for s in ('hips', 'head', 'leftFoot'):np.testing.assert_allclose(model.bones[model.humanoid[s]].head, BODY[s][1], atol=1e-5, err_msg=s)

    def test_what_the_scene_cannot_show_goes_in_the_report(self):
        def colour(doc):doc['meshes'][1]['primitives'][0]['attributes']['COLOR_0'] = packed(doc, np.tile((1, .2, .2, 1), (body_vertices(doc), 1)), 5126, 'VEC4')
        def wrap(doc):doc['samplers'] = [dict(wrapS=33071)]; doc['textures'][1]['sampler'] = 0
        for edit, code in ((colour, 'vertex_color:body'), (wrap, 'texture_wrap:Suit')):
            with self.subTest(code):self.assertIn(code, self.glb(named('unreal'), edit=edit).left_out)
        self.assertEqual(self.glb(named('unreal')).left_out, [])

    def test_an_fbx_file(self):
        model = self.read(figure()); mesh, = model.meshes; self.assertEqual((len(mesh.triangles), len(mesh.positions)), (12*13+12*2, 24*15)); self.assertAlmostEqual(np.ptp(mesh.positions[:, 1]), 1.24, 5)
        material = model.materials[mesh.material]; self.assertEqual((material.name, material.color), ('Suit', None)); np.testing.assert_allclose(material.factor, (.5, .25, .125, 1))
        (_, key, _), = model.expressions['blinkLeft'].binds; at, moves = mesh.morphs[key]; np.testing.assert_allclose(moves, np.tile((0, -.01, 0), (3, 1)), atol=1e-6)
        np.testing.assert_allclose(mesh.positions[at], np.tile(np.array(BODY['head'][1])+(-.05, -.05, .05), (3, 1)), atol=1e-5)

    def test_a_broken_fbx_file_is_refused(self):
        whole = figure(); head = b'Kaydara FBX Binary  \0\x1a\0'
        for data in (whole[:len(whole)//2], head+struct.pack('<I', 7400)+bytes(range(256))*8, head):
            with self.assertRaisesRegex(ValueError, '^unsupported_model:'):self.read(data)

    def test_what_is_no_model_says_what_it_is(self):
        def unskinned(doc):del doc['skins']; [n.pop('skin', None) for n in doc['nodes']]
        def motion(doc):del doc['meshes']; [n.pop('mesh', None) for n in doc['nodes']]; doc['animations'] = [dict(channels=[], samplers=[])]
        for edit, code in ((unskinned, 'no_skeleton'), (motion, 'motion')):
            with self.assertRaisesRegex(ValueError, f'^unsupported_model:{code}$'):self.glb(named('unreal'), edit=edit)
        for data, name, code in ((b'HIERARCHY\nROOT Hips', 'a.bvh', 'motion'), (b'Vocaloid Motion Data 0002', 'a.glb', 'motion'), (b'BLENDER-v405', 'a.blend', 'format'),
                                 (b'{"asset": {}, "extensions": 1}', 'a.gltf', 'glb'), (b'{"asset": {}, "extensions": ["VRM"]}', 'a.gltf', 'glb')):
            with self.assertRaisesRegex(ValueError, f'^unsupported_model:{code}'):self.read(data, name)

    def test_a_gltf_file_takes_its_other_files(self):
        """Its suffix says nothing; one of its pictures is there, under the path of its author's disk, the other is not."""
        data = write_vrm(self.folder/'box.glb', edit=bare(named('unreal'))).read_bytes(); size, = struct.unpack_from('<I', data, 12); doc, blob = json.loads(data[20:20+size]), data[28+size:]
        def cut(row):v = doc['bufferViews'][row.pop('bufferView')]; return blob[v['byteOffset']:v['byteOffset']+v['byteLength']]
        first, _ = map(cut, doc['images']); doc['images'][0]['uri'], doc['images'][1]['uri'] = 'C:\\work\\Front%201.png', 'gone.png'; doc['buffers'][0]['uri'] = 'my%20data.bin'
        (self.folder/'Front 1.png').write_bytes(first); (self.folder/'my data.bin').write_bytes(blob); model = self.read(json.dumps(doc).encode(), 'box.gltf'); self.stands(model)
        self.assertEqual(model.materials[0].color[0, 0, :3].tolist(), list(SKIN)); self.assertIsNone(model.materials[1].color); self.assertEqual(model.left_out, ['missing_texture:gone.png'])

    def test_a_vrm_document_takes_its_pictures_as_a_gltf_file_does(self):
        """One picture is written in the document, the other is not there."""
        data = write_vrm(self.folder/'box.glb').read_bytes(); size, = struct.unpack_from('<I', data, 12); doc, blob = json.loads(data[20:20+size]), data[28+size:]
        def cut(row):v = doc['bufferViews'][row.pop('bufferView')]; return blob[v['byteOffset']:v['byteOffset']+v['byteLength']]
        first, _ = map(cut, doc['images']); doc['images'][0]['uri'], doc['images'][1]['uri'] = 'data:image/png;base64,'+base64.b64encode(first).decode(), 'gone.png'; doc['buffers'][0]['uri'] = 'box.bin'
        (self.folder/'box.bin').write_bytes(blob); model = self.read(json.dumps(doc).encode(), 'box.gltf'); self.assertEqual(model.info.name, 'Box')
        self.assertEqual(model.materials[0].color[0, 0, :3].tolist(), list(SKIN)); self.assertIsNone(model.materials[1].color); self.assertEqual(model.left_out, ['missing_texture:gone.png'])

    def test_a_member_must_be_a_model_of_the_files(self):
        """Another file beside it, or no name, names none."""
        write_vrm(self.folder/'box.glb'); write_vrm(self.folder/'two.glb'); (self.folder/'notes.glb.txt').write_bytes(b'{}'); files = source.open(self.folder)
        for member in ('notes.glb.txt', ''):
            with self.assertRaisesRegex(ValueError, '^unsupported_model:missing_file'+(':'+member if member else '')+'$'):formats.taken(files, member)
        self.assertEqual(formats.taken(files, 'TWO.glb').info.name, 'Box')

    def test_a_picture_named_by_another_disk_is_the_one_of_its_model(self):
        """Two models hold a face.png each; a picture of a name only one file has is found wherever it lies, of a name two files have outside the model's folder in neither."""
        def files(*names):return source.Source([(n, lambda n=n: io.BytesIO(n.encode())) for n in names])
        two = files('a/box.gltf', 'a/tex/face.png', 'b/tex/face.png', 'b/two.gltf', 'c/my face.png')
        for member, uri, found in (('a/box.gltf', 'C:\\work\\face.png', b'a/tex/face.png'), ('b/two.gltf', 'C:\\work\\face.png', b'b/tex/face.png'), ('a/box.gltf', 'C:\\work\\my%20face.png', b'c/my face.png')):
            self.assertEqual(glb.picture(two, {}, member, uri), found, member)
        self.assertIsNone(glb.picture(files('box.gltf', 'a/face.png', 'b/face.png'), {}, 'box.gltf', 'C:\\work\\face.png'))

    def test_a_vrm_file_under_another_name_is_read_as_one(self):
        """Whatever its exporter calls itself."""
        def generator(doc):doc['asset']['generator'] = 'FBXHeaderExtension'
        self.assertEqual(formats.read(write_vrm(self.folder/'box.glb', edit=generator)).info.name, 'Box')

    def test_a_vrm_file_takes_a_buffer_beside_it(self):
        """The buffer stands in the document twice, its bytes are held once."""
        data = write_vrm(self.folder/'box.glb').read_bytes(); size, = struct.unpack_from('<I', data, 12); doc = json.loads(data[20:20+size]); (self.folder/'my data.bin').write_bytes(data[28+size:])
        doc['buffers'] = [dict(doc['buffers'][0], uri=uri) for uri in ('my%20data.bin', './My data.bin')]; model = self.read(json.dumps(doc).encode(), 'box.gltf'); self.assertEqual((model.info.name, len(model.meshes)), ('Box', 2))
        first, second = glb.document(source.open(self.folder/'box.gltf'), 'box.gltf')['buffers']; self.assertIs(first.obj, second.obj)

    def test_a_skin_without_inverse_binds_keeps_its_joints(self):
        def unbound(doc):del doc['skins'][0]['inverseBindMatrices']
        self.stands(self.glb(named('unreal'), edit=unbound))

    def test_what_a_file_requires(self):
        """Quantized geometry is read, its lowest number as -1; a file that needs an extension the import does not know is refused."""
        def small(doc):
            doc['extensionsRequired'] = ['KHR_mesh_quantization']; a = doc['meshes'][0]['primitives'][0]['attributes']; n = doc['accessors'][a['POSITION']]['count']
            a['TEXCOORD_0'] = added(doc, np.tile(np.int16([-32768, 32767]), (n, 1)), 'VEC2', normalized=True)
        def basis(doc):doc['extensionsRequired'] = ['KHR_texture_basisu']
        for read in (lambda edit: self.glb(named('unreal'), edit=edit), self.vrm):
            np.testing.assert_array_equal(np.unique(read(small).meshes[0].uvs, axis=0), [[-1, 1]])
            with self.assertRaisesRegex(ValueError, '^unsupported_model:extension:KHR_texture_basisu$'):read(basis)

    def test_numbers_that_name_nothing_are_refused(self):
        def first(doc):return doc['meshes'][0]['primitives'][0]
        def offset(doc):doc['accessors'][first(doc)['attributes']['NORMAL']]['byteOffset'] = -4
        def material(doc):first(doc)['material'] = -1
        def picture(doc):doc['textures'][0]['source'] = -1
        def sparse(doc):
            rows, moves = added(doc, np.zeros(400, 'u2'), 'SCALAR'), added(doc, np.zeros((400, 3), 'f4'), 'VEC3')
            doc['accessors'][first(doc)['targets'][0]['POSITION']]['sparse'] = dict(count=400, indices=dict(bufferView=doc['accessors'][rows]['bufferView'], componentType=5123), values=dict(bufferView=doc['accessors'][moves]['bufferView']))
        def shape(doc):first(doc)['attributes']['TEXCOORD_0'] = added(doc, np.zeros((24, 3), 'f4'), 'VEC3')
        def joints(doc):first(doc)['attributes']['JOINTS_0'] = added(doc, np.full((24, 4), 2.5, 'f4'), 'VEC4')
        def corners(doc):first(doc)['indices'] = added(doc, np.float32([0, 1, 2.5]), 'SCALAR')
        def twist(doc):doc['nodes'][3]['extensions'] = dict(VRMC_node_constraint=dict(constraint=dict(rotation=dict(source=-1))))
        def spring(doc):doc['extensions']['VRMC_springBone'] = dict(colliderGroups=[dict(colliders=[])], springs=[dict(joints=[dict(node=0), dict(node=1)], colliderGroups=[-1])])
        def collider(doc):doc['extensions']['VRM']['secondaryAnimation'] = dict(colliderGroups=[dict(node=-1, colliders=[dict(offset={}, radius=.1)])])
        for edit in (offset, material, picture, sparse, shape, joints, corners, twist, spring, collider):
            with self.subTest(edit.__name__), self.assertRaisesRegex(ValueError, '^unsupported_model:(accessor|index|joint)'):self.vrm(edit, edit is collider)

    def test_only_the_default_scene_is_read(self):
        def scenes(doc):
            face = len(BODY); extra = len(doc['nodes']); doc['nodes'].append(dict(name='spare', translation=[5, 0, 0])); doc['skins'].append(dict(joints=[extra])); doc['nodes'][face]['skin'] = 1
            doc['scenes'] = [dict(nodes=[face, extra]), dict(nodes=[0, face+1])]; doc['scene'] = 1; doc['extensions'].get('VRMC_vrm', {}).pop('expressions', None) if 'extensions' in doc else None
        for model in (self.vrm(scenes), self.glb(named('unreal'), edit=scenes)):self.assertEqual([m.name for m in model.meshes], ['body'])

    def test_a_shape_key_that_is_on_by_default_shows_at_rest(self):
        plain = self.vrm(lambda doc: None).meshes[0]
        def on(doc):doc['meshes'][0]['weights'] = [1]; doc['nodes'][len(BODY)]['weights'] = [.25]
        mesh = self.vrm(on).meshes[0]; at, moves = mesh.morphs['0']; np.testing.assert_allclose((mesh.positions-plain.positions)[at], np.tile((.001, 0, 0), (16, 1)), atol=1e-6)
        np.testing.assert_allclose((mesh.positions[at]+moves)-plain.positions[at], np.tile((.004, 0, 0), (16, 1)), atol=1e-6)

    def test_normals_of_a_stretched_mesh_stand_on_it(self):
        plain = self.vrm(lambda doc: None).meshes[1].normals*(.5, 1, 1)
        def stretch(doc):del doc['nodes'][-1]['skin']; doc['nodes'][-1]['scale'] = [2, 1, 1]
        np.testing.assert_allclose(self.vrm(stretch).meshes[1].normals, plain/np.linalg.norm(plain, axis=1, keepdims=True), atol=1e-6)

    def test_the_colour_map_says_where_the_maps_lie(self):
        uv = np.random.default_rng(1).random((24, 2), 'f4')
        def turned(doc):
            doc['meshes'][0]['primitives'][0]['attributes']['TEXCOORD_1'] = added(doc, uv, 'VEC2')
            doc['materials'][0]['pbrMetallicRoughness']['baseColorTexture']['extensions'] = dict(KHR_texture_transform=dict(texCoord=1, rotation=np.pi/2, scale=[2, 1], offset=[.1, .2]))
        np.testing.assert_allclose(self.vrm(turned).meshes[0].uvs, np.c_[.1+uv[:, 1], .2-2*uv[:, 0]], atol=1e-6)

    def test_a_shape_told_from_a_flat_or_helped_skeleton(self):
        """All bones in one plane, one hand lower and further out than the other; the arms and the head hanging from a helper that spreads the spine's turn."""
        for helped in (False, True):
            slots = [s for s in BODY if not s.endswith('Eye')]; bones = [Bone(f'b{i}', slots.index(BODY[s][0]) if BODY[s][0] else -1, np.array(BODY[s][1], float)) for i, s in enumerate(slots)]
            bones[slots.index('leftHand')].head += (.025, 0, 0)
            if helped:
                bones.append(Bone('spine_twist', slots.index('spine'), np.array([0., 1, 0])))
                for b in bones[:-1]:
                    if b.parent == slots.index('spine'):b.parent = len(bones)-1
            _, found, missing = humanoid.body(bones, np.ones(len(bones), bool), np.ones(len(bones))); self.assertEqual((missing, {s: found[s] for s in REQUIRED}), ([], {s: slots.index(s) for s in REQUIRED}), helped)

    def test_the_names_take_what_the_shape_finds_that_they_lack(self):
        """The names find all but the head; the shape finds the head but not the left arm, or a head that hangs from no spine."""
        slots = [s for s in BODY if not s.endswith('Eye')]; names = named('unreal'); names.pop('head')
        bones = [Bone(names.get(s, f'b{i}'), slots.index(BODY[s][0]) if BODY[s][0] else -1, np.array(BODY[s][1], float)) for i, s in enumerate(slots)]; bones.append(Bone('b', 0, np.array([0., 1.2, .1])))
        for head, missing in ((slots.index('head'), []), (len(bones)-1, ['head'])):
            shape = {s: i for i, s in enumerate(slots) if s not in ('leftUpperArm', 'leftLowerArm', 'leftHand')}; shape['head'] = head
            with mock.patch.object(humanoid, 'guessed', return_value=shape):_, found, lacking = humanoid.body(bones, np.ones(len(bones), bool), np.ones(len(bones)))
            self.assertEqual(lacking, missing)
            if not missing:self.assertEqual({s: found[s] for s in REQUIRED}, {s: slots.index(s) for s in REQUIRED})

    def test_bones_one_system_has_no_name_for_come_from_another(self):
        """Unreal's names have no eyes; a name two other systems read two ways is left out."""
        slots = [s for s in BODY if not s.endswith('Eye')]; names = named('unreal')
        bones = [Bone(names.get(s, f'b{i}'), slots.index(BODY[s][0]) if BODY[s][0] else -1, np.array(BODY[s][1], float)) for i, s in enumerate(slots)]; head = slots.index('head')
        bones += [Bone('eye_l', head, np.array([.03, 1.26, .06])), Bone('eye_r', head, np.array([-.03, 1.26, .06])), Bone('thumb_01_l', slots.index('leftHand'), np.array([.52, 1.1, .02]))]
        for other in (False, True):
            if other:bones.append(Bone('J_Bip_L_FaceEye', head, np.array([.03, 1.26, .07])))
            system, found, missing = humanoid.body(bones, np.ones(len(bones), bool), np.ones(len(bones)))
            self.assertEqual((system, missing, found.get('leftEye'), found['rightEye'], found['leftThumbMetacarpal']), ('unreal', [], None if other else len(slots), len(slots)+1, len(slots)+2))
            self.assertEqual({s: found[s] for s in REQUIRED}, {s: slots.index(s) for s in REQUIRED})

    def test_a_shape_key_that_moves_nothing_gives_way(self):
        """An empty aa and blink stand beside JawOpen and the two blinks of one side each."""
        def moving(*at):return np.array(at), np.tile((0, -.004, 0), (len(at), 1))
        still = np.empty(0, int), np.empty((0, 3)); morphs = dict(aa=still, JawOpen=moving(0), blink=still, eyeBlinkLeft=moving(1), eyeBlinkRight=moving(2))
        made = humanoid.expressions([Mesh('face', 0, np.eye(3), np.eye(3), np.zeros((3, 2)), np.zeros((3, 4), int), np.tile((1., 0, 0, 0), (3, 1)), np.array([[0, 1, 2]]), morphs)])
        self.assertEqual(({k: [n for _, n, _ in e.binds] for k, e in made.items()}), dict(aa=['JawOpen'], blinkLeft=['eyeBlinkLeft'], blinkRight=['eyeBlinkRight'], blink=['eyeBlinkLeft', 'eyeBlinkRight']))

    def test_the_two_blinks_close_a_vertex_they_share_twice(self):
        """A mood that moves the vertex both blinks move by 4 mm by 2.4 mm does less than they do together; one that moves it 4 mm closes the eyes."""
        for happy, blocks in ((.0024, False), (.004, True)):
            morphs = dict(eyeBlinkLeft=(np.array([0]), np.array([[0, -.004, 0]])), eyeBlinkRight=(np.array([0]), np.array([[0, -.004, 0]])), happy=(np.array([0]), np.array([[0, -happy, 0]])))
            made = humanoid.expressions([Mesh('face', 0, np.eye(3), np.eye(3), np.zeros((3, 2)), np.zeros((3, 4), int), np.tile((1., 0, 0, 0), (3, 1)), np.array([[0, 1, 2]]), morphs)])
            self.assertEqual(made['happy'].blocks_blink, blocks, happy)

    def test_odd_things_a_vrm_file_may_say(self):
        """Only the words of its licence are kept; a twist axis has length 1 on a stretched node; a spring root named twice swings once."""
        def modern(doc):
            doc['meshes'][0]['extras'] = ['a']; doc['nodes'][3]['scale'] = [1, 3, 1]; doc['nodes'][3]['extensions'] = dict(VRMC_node_constraint=dict(constraint=dict(roll=dict(source=2, rollAxis='Y'))))
            doc['extensions']['VRMC_vrm']['meta'].update(licenseUrl='https://a', avatarPermission=' everyone ', modification='', creditNotation=1, extra=dict(file='gone.png'))
        model = self.vrm(modern); self.assertEqual(model.info.license, dict(licenseUrl='https://a', avatarPermission='everyone')); np.testing.assert_allclose(model.constraints[0].axis, (0, 1, 0), atol=1e-9)
        def legacy(doc):doc['extensions']['VRM']['secondaryAnimation'] = dict(boneGroups=[dict(bones=[3, 3]), dict(bones=[3])])
        self.assertEqual(len(self.vrm(legacy, True).springs), 1)
        def noted(doc):doc['meshes'][0]['extras'] = ['a']
        self.assertEqual(list(self.glb(named('unreal'), edit=noted).meshes[0].morphs), ['face/0'])
        def twice(doc):q = doc['meshes'][0]['primitives'][0]; q['targets'] *= 3; doc['meshes'][0]['extras'] = dict(targetNames=['smile', 'smile/2', 'smile'])
        self.assertEqual(list(self.glb(named('unreal'), edit=twice).meshes[0].morphs), ['smile', 'smile/2', 'smile/2/2'])


if __name__ == '__main__':
    unittest.main()
