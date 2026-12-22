"""glTF and FBX files put together here, without VRM's fields, through the format detection and the readers to a Model."""
import json
from pathlib import Path
import struct
import tempfile
import unittest

import numpy as np

from test_model_import import BODY, CLOTH, SKIN, write_vrm
from agentic_complex_build.model_import import fbx, formats, humanoid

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
        for data, name, code in ((b'HIERARCHY\nROOT Hips', 'a.bvh', 'motion'), (b'Vocaloid Motion Data 0002', 'a.glb', 'motion'), (b'BLENDER-v405', 'a.blend', 'format')):
            with self.assertRaisesRegex(ValueError, f'^unsupported_model:{code}'):self.read(data, name)

    def test_a_gltf_file_takes_its_other_files(self):
        """Its suffix says nothing; one of its pictures is there, under the path of its author's disk, the other is not."""
        data = write_vrm(self.folder/'box.glb', edit=bare(named('unreal'))).read_bytes(); size, = struct.unpack_from('<I', data, 12); doc, blob = json.loads(data[20:20+size]), data[28+size:]
        def cut(row):v = doc['bufferViews'][row.pop('bufferView')]; return blob[v['byteOffset']:v['byteOffset']+v['byteLength']]
        first, _ = map(cut, doc['images']); doc['images'][0]['uri'], doc['images'][1]['uri'] = 'C:\\work\\Front%201.png', 'gone.png'; doc['buffers'][0]['uri'] = 'my%20data.bin'
        (self.folder/'Front 1.png').write_bytes(first); (self.folder/'my data.bin').write_bytes(blob); model = self.read(json.dumps(doc).encode(), 'box.gltf'); self.stands(model)
        self.assertEqual(model.materials[0].color[0, 0, :3].tolist(), list(SKIN)); self.assertIsNone(model.materials[1].color); self.assertEqual(model.left_out, ['missing_texture:gone.png'])

    def test_a_vrm_file_under_another_name_is_read_as_one(self):
        self.assertEqual(formats.read(write_vrm(self.folder/'box.glb')).info.name, 'Box')


if __name__ == '__main__':
    unittest.main()
