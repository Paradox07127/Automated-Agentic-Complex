"""A user's model as a character: a synthetic VRM through the reader, the part table and the skeleton, and a clip in its proportions."""
import base64
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest import mock
import zlib

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT/'characters'), str(ROOT/'characters/packaging'), str(ROOT/'agent/agentd')]
from agentic_complex_build import keys_v2
from agentic_complex_build.motion_import import gltf
from agentic_complex_build.model_import import build, clips, gltf_scene, images, kit, parts, skeleton, vrm
from agentic_complex_build.model_import.model import Bone, Constraint, Look, Spring

SKIN, CLOTH = (250, 215, 195), (40, 60, 160)
# Slot -> (parent slot, place) of a small T-posed body in VRM 1.0 axes, her left at +X.
BODY = {'hips': (None, (0, .8, 0)), 'spine': ('hips', (0, .9, 0)), 'head': ('spine', (0, 1.2, 0)), 'leftEye': ('head', (.03, 1.26, .06)),
        'rightEye': ('head', (-.03, 1.26, .06))}
for _side, _x in (('left', 1), ('right', -1)):
    BODY.update({_side+'UpperArm': ('spine', (.12*_x, 1.1, 0)), _side+'LowerArm': (_side+'UpperArm', (.32*_x, 1.1, 0)), _side+'Hand': (_side+'LowerArm', (.5*_x, 1.1, 0)),
                 _side+'UpperLeg': ('hips', (.07*_x, .75, 0)), _side+'LowerLeg': (_side+'UpperLeg', (.07*_x, .4, 0)), _side+'Foot': (_side+'LowerLeg', (.07*_x, .06, 0))})


def png(rgb):
    def chunk(kind, data):return struct.pack('>I', len(data))+kind+data+struct.pack('>I', zlib.crc32(kind+data))
    return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR', struct.pack('>IIBBBBB', 2, 2, 8, 2, 0, 0, 0))+chunk(b'IDAT', zlib.compress((b'\0'+bytes(rgb)*2)*2))+chunk(b'IEND', b'')


def write_vrm(path, legacy=False, shared=False, edit=lambda doc: None):
    """BODY with a box a slot: the head's is a skin coloured face with an iris box that a gaze shape key moves, the others cloth.
    shared: both primitives index one vertex buffer; edit: changes the glTF document before it is written."""
    turn = np.array([-1, 1, -1]) if legacy else np.array([1, 1, 1]); names = list(BODY); at = {s: np.array(p, float) for s, (_, p) in BODY.items()}
    blob, views, accessors = bytearray(), [], []
    def accessor(values, component, kind, **extra):
        data = np.asarray(values, {5126: '<f4', 5123: '<u2', 5125: '<u4'}[component]); views.append(dict(buffer=0, byteOffset=len(blob), byteLength=data.nbytes))
        blob.extend(data.tobytes()); blob.extend(bytes(-len(blob) % 4)); accessors.append(dict(bufferView=len(views)-1, componentType=component, count=len(data), type=kind, **extra))
        return len(accessors)-1
    def image(rgb):
        data = png(rgb); views.append(dict(buffer=0, byteOffset=len(blob), byteLength=len(data))); blob.extend(data); blob.extend(bytes(-len(blob) % 4))
        return dict(bufferView=len(views)-1, mimeType='image/png')
    corners = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)], float)
    faces = np.array([[0, 1, 3], [0, 3, 2], [4, 6, 7], [4, 7, 5], [0, 4, 5], [0, 5, 1], [2, 3, 7], [2, 7, 6], [0, 2, 6], [0, 6, 4], [1, 5, 7], [1, 7, 3]])
    def primitive(boxes, material, targets=(), first=0, count=None):
        p = np.concatenate([corners*size+centre for _, centre, size in boxes]); joint = np.repeat([names.index(s) for s, _, _ in boxes], 8); n = len(p)
        attributes = dict(POSITION=accessor(p*turn, 5126, 'VEC3'), NORMAL=accessor(np.tile(corners/3**.5, (len(boxes), 1))*turn, 5126, 'VEC3'), TEXCOORD_0=accessor(np.full((n, 2), .5), 5126, 'VEC2'),
                          JOINTS_0=accessor(np.stack([joint, joint*0, joint*0, joint*0], 1), 5123, 'VEC4'), WEIGHTS_0=accessor(np.tile((1, 0, 0, 0), (n, 1)), 5126, 'VEC4'))
        out = dict(attributes=attributes, indices=accessor(np.concatenate([faces+8*i for i in range(first, first+(count or len(boxes)))]).reshape(-1), 5125, 'SCALAR'), material=material)
        if targets:out['targets'] = [dict(POSITION=accessor(np.concatenate(targets), 5126, 'VEC3'))]
        return out
    head = [('head', at['head']+(0, .06, 0), .08), ('head', at['head']+(.03, .06, .09), .008), ('head', at['head']+(-.03, .06, .09), .008)]
    look = [np.zeros((8, 3)), np.tile((.004, 0, 0), (16, 1))]
    body = [(s, p, (.04, .06, .09) if s.endswith('Foot') else .05) for s, p in at.items() if not s.endswith('Eye') and s != 'head']
    nodes = [dict(name=s, translation=list(map(float, (at[s]-(at[BODY[s][0]] if BODY[s][0] else 0))*turn)), children=[i for i, c in enumerate(names) if BODY[c][0] == s]) for s in names]
    for n in nodes:
        if not n['children']:del n['children']
    inverse = np.tile(np.eye(4), (len(names), 1, 1)); inverse[:, 3, :3] = [-at[s]*turn for s in names]
    meshes = [dict(name='face', primitives=[primitive(head, 0, look)]), dict(name='body', primitives=[primitive(body, 1)])]
    if shared:
        still = [np.zeros((8*len(body), 3))]
        meshes = [dict(name='face', primitives=[primitive(head+body, 0, look+still, 0, len(head))]), dict(name='body', primitives=[primitive(head+body, 1, (), len(head), len(body))])]
    skin = dict(joints=list(range(len(names))), inverseBindMatrices=accessor(inverse.reshape(-1, 16), 5126, 'MAT4')); n = len(nodes)
    nodes += [dict(name='face', mesh=0, skin=0), dict(name='body', mesh=1, skin=0)]; pictures = [image(SKIN), image(CLOTH)]
    toon = {} if legacy else dict(extensions=dict(VRMC_materials_mtoon={}))
    if legacy:
        bones = [dict(bone=s, node=i) for i, s in enumerate(names)]
        extensions = dict(VRM=dict(humanoid=dict(humanBones=bones), meta=dict(title='Box'), materialProperties=[dict(shader='VRM/MToon')]*2,
                                   blendShapeMaster=dict(blendShapeGroups=[dict(presetName='lookleft', binds=[dict(mesh=0, index=0, weight=100)])])))
    else:
        extensions = dict(VRMC_vrm=dict(humanoid=dict(humanBones={s: dict(node=i) for i, s in enumerate(names)}), meta=dict(name='Box'),
                                        expressions=dict(preset=dict(lookLeft=dict(morphTargetBinds=[dict(node=n, index=0, weight=1)])))))
    doc = dict(asset=dict(version='2.0'), nodes=nodes, meshes=meshes, skins=[skin], accessors=accessors, bufferViews=views, buffers=[dict(byteLength=len(blob))], images=pictures,
               textures=[dict(source=0), dict(source=1)], materials=[dict(name=m, pbrMetallicRoughness=dict(baseColorTexture=dict(index=i)), **toon) for i, m in enumerate(('Front', 'Suit'))], extensions=extensions)
    edit(doc); text = json.dumps(doc).encode(); text += b' '*(-len(text) % 4)
    path.write_bytes(struct.pack('<4sII', b'glTF', 2, 28+len(text)+len(blob))+struct.pack('<I4s', len(text), b'JSON')+text+struct.pack('<I4s', len(blob), b'BIN\0')+blob)
    return path


def stowed(doc, data):
    """Append bytes to a document in a buffer of their own; returns the index of their view."""
    doc['buffers'].append(dict(uri='data:application/octet-stream;base64,'+base64.b64encode(data).decode(), byteLength=len(data)))
    doc['bufferViews'].append(dict(buffer=len(doc['buffers'])-1, byteLength=len(data))); return len(doc['bufferViews'])-1


def packed(doc, values, component, kind):
    """Append values to a document in a buffer of their own; returns the index of their accessor."""
    view = stowed(doc, np.asarray(values, {5126: '<f4', 5123: '<u2'}[component]).tobytes())
    doc['accessors'].append(dict(bufferView=view, componentType=component, count=len(values), type=kind)); return len(doc['accessors'])-1


def body_vertices(doc):return doc['accessors'][doc['meshes'][1]['primitives'][0]['attributes']['POSITION']]['count']


def base_rig():
    """(nodes, slots) of a base rig twice BODY's size with its arms hanging, in rig axes (her left at -X), a strand on its head."""
    nodes, slots = [dict(index=0, parent=-1, path='c/Root', source_id='0', position=[0., 0, 0], rotation=[0., 0, 0, 1], scale=[1., 1, 1])], {}
    places = {s: np.array(p, float)*2*(-1, 1, 1) for s, (_, p) in BODY.items()}
    for side, x in (('left', -1), ('right', 1)):
        places[side+'LowerArm'] = places[side+'UpperArm']+(0, -.4, 0); places[side+'Hand'] = places[side+'LowerArm']+(0, -.36, 0)
    for s, (parent, _) in BODY.items():
        slots[s] = len(nodes); origin = places[parent] if parent else np.zeros(3)
        nodes.append(dict(index=len(nodes), parent=slots[parent] if parent else 0, path='c/Root/Bip001_'+s, source_id=str(len(nodes)), position=(places[s]-origin).tolist(), rotation=[0., 0, 0, 1], scale=[1., 1, 1]))
    nodes.append(dict(index=len(nodes), parent=slots['head'], path='c/Root/hair_jnt', source_id=str(len(nodes)), position=[0., .2, 0], rotation=[0., 0, 0, 1], scale=[1., 1, 1]))
    return nodes, slots


class ModelImport(unittest.TestCase):
    def model(self, legacy=False, **options):
        with tempfile.TemporaryDirectory() as folder:return vrm.read(write_vrm(Path(folder)/'box.vrm', legacy, **options))

    def kinds(self, model):return [[parts.KINDS[k] for k in d.kinds] for d in parts.decide(model)]

    def test_both_vrm_versions_read_as_one_model(self):
        new, old = self.model(), self.model(legacy=True)
        for a, b in zip(new.meshes, old.meshes):
            np.testing.assert_allclose(a.positions, b.positions, atol=1e-6); np.testing.assert_allclose(a.gaze, b.gaze, atol=1e-6)
        self.assertTrue(all(m.toon for m in new.materials[:2]+old.materials[:2]))
        self.assertGreater(new.bones[new.humanoid['leftHand']].head[0], 0)
        self.assertEqual(new.materials[0].color.shape, (2, 2, 4)); self.assertEqual(tuple(new.materials[0].color[0, 0]), (*SKIN, 255))

    def test_both_vrm_versions_read_one_spring_and_collider(self):
        def swing(legacy):
            def edit(doc):
                back = 1 if legacy else -1; n = len(doc['nodes']); head = next(i for i, node in enumerate(doc['nodes']) if node['name'] == 'head')
                doc['nodes'][head].setdefault('children', []).append(n); hair = [dict(name=f'hair{i}', translation=[0, -.07, .07*back if not i else 0]) for i in range(3)]
                for i in range(2):hair[i]['children'] = [n+i+1]
                doc['nodes'] += hair[:2] if legacy else hair
                if legacy:
                    del doc['nodes'][n+1]['children']
                    doc['extensions']['VRM']['secondaryAnimation'] = dict(boneGroups=[dict(stiffiness=2, gravityPower=.5, gravityDir=dict(x=0, y=-1, z=0), dragForce=.3, hitRadius=.01, bones=[n], colliderGroups=[0])],
                                                                          colliderGroups=[dict(node=head, colliders=[dict(offset=dict(x=0, y=.1, z=.02), radius=.09)])])
                else:
                    joint = dict(stiffness=2, gravityPower=.5, dragForce=.3, hitRadius=.01)
                    doc['extensions']['VRMC_springBone'] = dict(colliders=[dict(node=head, shape=dict(sphere=dict(offset=[0, .1, .02], radius=.09)))], colliderGroups=[dict(colliders=[0])],
                                                                springs=[dict(joints=[dict(joint, node=n+i) for i in range(3)], colliderGroups=[0])])
            return self.model(legacy, edit=edit)
        for model in (swing(False), swing(True)):
            spring, collider = model.springs[0], model.colliders[0]; places = np.array([model.bones[b].head for b in spring.bones]); head = np.array(BODY['head'][1])
            # VRM 0.x names no tip: it lies 7 cm on.
            np.testing.assert_allclose(places, head+[(0, -.07*k, -.07) for k in (1, 2, 3)], atol=1e-5)
            np.testing.assert_allclose(collider.start, head+(0, .1, .02), atol=1e-5); self.assertEqual((collider.bone, spring.colliders), (model.humanoid['head'], [0]))
            np.testing.assert_allclose(np.c_[spring.stiffness, spring.gravity, spring.drag, spring.radius], np.tile((2, 0, -.5, 0, .3, .01), (3, 1)), atol=1e-6)

    def test_an_expression_names_the_vertices_it_moves(self):
        for model in (self.model(), self.model(legacy=True)):
            (mesh, key, weight), = model.expressions['lookLeft'].binds; at, moves = model.meshes[mesh].morphs[key]
            self.assertEqual((list(at), weight), (list(range(8, 24)), 1)); self.assertAlmostEqual(abs(float(moves[0, 0])), .004, 6)

    def test_a_broken_file_names_what_is_wrong(self):
        with self.assertRaisesRegex(ValueError, 'unsupported_model:image:skin'):images.decode(b'\x89PNG\r\n\x1a\nbroken', 'skin')
        model = self.model(); del model.humanoid['leftFoot']
        with self.assertRaisesRegex(ValueError, 'missing_bone:leftFoot'):vrm.check(model)
        def mesh(**v):return lambda m: vars(m.meshes[1]).update(v)
        def look(m):m.look = Look(True, (90, 10), (90, np.nan), (90, 10), (90, 10))
        def spring(m):m.springs = [Spring('s', [0, 1], np.ones((2, 1)), np.zeros((2, 3)), np.ones(2), np.ones(2), [])]
        body = self.model().meshes[1]; n = len(body.positions); at, move = np.arange(2), np.ones((2, 3))
        for code, edit in (('vertex:body', mesh(uvs=np.zeros((n, 3)))), ('vertex:body', mesh(normals=body.normals[1:])), ('vertex:body', mesh(positions=body.positions[:, :2])), ('vertex:body', mesh(triangles=body.triangles.astype(float))),
                           ('vertex:body', mesh(triangles=body.triangles.reshape(-1))), ('index:body', mesh(material=-1)), ('index:body', mesh(material=9)), ('weights:body', mesh(joints=body.joints[:, :3])), ('morph:body/k', mesh(morphs=dict(k=(at, move[:, :2])))),
                           ('morph:body/k', mesh(morphs=dict(k=(at*1., move)))), ('material:Suit', lambda m: vars(m.materials[1]).update(emission=np.zeros((8, 72), np.uint8))), ('material:Suit', lambda m: vars(m.materials[1]).update(color=np.zeros((4, 4, 4)))),
                           ('material:Suit', lambda m: vars(m.materials[1]).update(factor=np.ones(3))), ('material:Suit', lambda m: vars(m.materials[1]).update(roughness=np.nan)), ('material:Suit', lambda m: vars(m.materials[1]).update(alpha='none')),
                           ('skeleton:humanoid', lambda m: m.humanoid.update(leftFoot=m.humanoid['rightFoot'])), ('skeleton:humanoid', lambda m: m.humanoid.update(jaw=99)), ('expression', lambda m: m.expressions['lookLeft'].binds.append((0, '0', np.inf))),
                           ('expression:look', look), ('constraint', lambda m: m.constraints.append(Constraint(0, 1, np.nan))), ('constraint', lambda m: m.constraints.append(Constraint(0, 1, 1., np.ones(2)))), ('spring:s', spring)):
            model = self.model(); edit(model)
            with self.subTest(code), self.assertRaisesRegex(ValueError, f'^unsupported_model:{code}$'):vrm.check(model)

    def test_pieces_split_by_colour_and_gaze(self):
        model = self.model(); face, body = parts.decide(model); kinds = [parts.KINDS[k] for k in face.kinds]
        self.assertEqual(kinds, ['face']*12+['eyes']*24); self.assertEqual({parts.KINDS[k] for k in body.kinds}, {'cloth'})
        made = {p.kind: p for p in kit.parts(model, [face, body])}
        skin = np.frombuffer(made['face'].textures['_BaseMap'].data, np.uint8)[:3]
        np.testing.assert_allclose(skin, kit.SKIN, atol=2)

    def test_a_face_in_a_shared_vertex_buffer_is_still_a_face(self):
        self.assertEqual(self.kinds(self.model(shared=True)), self.kinds(self.model()))

    def test_a_texture_that_adds_no_light_does_not_glow(self):
        def unlit(doc):doc['materials'][0]['emissiveTexture'] = dict(index=1)
        self.assertEqual(self.kinds(self.model(edit=unlit))[0][0], 'face')

    def test_material_names(self):
        """The body's boxes, which are no skin, under the names a material may have."""
        for name, kind in dict(FaceEyelash='brow', Eyebrow='brow', EyeIris='eyes', EyeWhite='face', Slippers='cloth', Clip='cloth', Face_Lips='face', HairBack='hair').items():
            def rename(doc):doc['materials'][1]['name'] = name
            self.assertEqual(set(self.kinds(self.model(edit=rename))[1]), {kind}, name)

    def test_a_metal_map_sets_where_a_realistic_material_is_metal(self):
        material = self.model().materials[1]; material.toon = False; material.metallic = material.roughness = 1.; a = np.full((4, 4, 3), 90, np.float32)
        material.metal_map = np.zeros((2, 2, 4), np.uint8); material.metal_map[0] = (0, 128, 255, 255); out = kit.surface(material, a)
        self.assertTrue((out[:2, :, 0] == 215).all() and (out[2:, :, 0] == 0).all()); np.testing.assert_allclose(out[0, 0], (215, 255, 255, 127), atol=1)
        # A tall map on a wide picture: each keeps its own detail.
        material.metal_map = np.zeros((4, 1, 4), np.uint8); material.metal_map[::2] = 255; out = kit.surface(material, a[:1]); np.testing.assert_array_equal(out[..., 0], np.repeat([[215], [0], [215], [0]], 4, 1))

    def test_what_gltf_lets_a_file_leave_out(self):
        whole = self.model()
        def bare(doc):
            del doc['meshes'][1]['primitives'][0]['material']; del doc['meshes'][1]['primitives'][0]['attributes']['NORMAL']
        model = self.model(edit=bare); body = model.meshes[1]; self.assertEqual(tuple(model.materials[body.material].factor), (1, 1, 1, 1))
        # Smooth normals of a box point out of its corners.
        self.assertGreater((body.normals*whole.meshes[1].normals).sum(1).min(), .7)
        def unbound(doc):del doc['skins'][0]['inverseBindMatrices']
        self.assertEqual(len(self.model(edit=unbound).meshes), 2)
        def webp(doc):doc['textures'][0] = dict(extensions=dict(EXT_texture_webp=dict(source=0)))
        with self.assertRaisesRegex(ValueError, '^unsupported_model:image_format'):self.model(edit=webp)

    def test_a_loose_vertex_follows_its_first_bone(self):
        with tempfile.TemporaryDirectory() as folder:
            path = write_vrm(Path(folder)/'box.vrm'); data = path.read_bytes(); row = struct.pack('<4f', 1, 0, 0, 0)
            path.write_bytes(data.replace(row, bytes(16), 1)); model = vrm.read(path)
        for mesh in model.meshes:np.testing.assert_allclose(mesh.weights.sum(1), 1)

    def test_what_lies_outside_the_shown_scene_is_not_read(self):
        def hidden(doc):
            doc['meshes'].append(dict(name='prop', primitives=[dict(doc['meshes'][1]['primitives'][0], material=2)]))
            doc['materials'].append(dict(name='Prop', pbrMetallicRoughness=dict(baseColorTexture=dict(index=2)))); doc['textures'].append(dict(source=2))
            doc['images'].append(dict(bufferView=stowed(doc, b'\x89PNG\r\n\x1a\nbroken'), mimeType='image/png'))
            roots = [i for i in range(len(doc['nodes'])) if not any(i in n.get('children', []) for n in doc['nodes'])]
            doc['nodes'].append(dict(name='prop', mesh=2, skin=0)); doc['scenes'] = [dict(nodes=roots)]
        model = self.model(edit=hidden); self.assertEqual(len(model.meshes), 2); self.assertEqual(tuple(model.materials[0].color[0, 0]), (*SKIN, 255))

    def test_what_the_character_cannot_show_goes_in_the_report(self):
        def colour(rgba):
            def edit(doc):doc['meshes'][1]['primitives'][0]['attributes']['COLOR_0'] = packed(doc, np.tile(rgba, (body_vertices(doc), 1)), 5126, 'VEC4')
            return edit
        def normal(**reference):return lambda doc: doc['materials'][1].update(normalTexture=dict(index=1, **reference))
        def wrap(mode):
            def edit(doc):doc['samplers'] = [dict(wrapS=mode)]; doc['textures'][1]['sampler'] = 0
            return edit
        for legacy in (False, True):
            for edit, code in ((colour((1, .2, .2, 1)), 'vertex_color:body'), (normal(texCoord=1), 'texture_coordinates:Suit'),
                               (normal(extensions=dict(KHR_texture_transform=dict(scale=[2, 2]))), 'texture_coordinates:Suit'), (wrap(33071), 'texture_wrap:Suit')):
                with self.subTest(code, legacy=legacy):self.assertIn(code, self.model(legacy, edit=edit).left_out)
            for edit in (colour((1, 1, 1, 1)), normal(texCoord=0), wrap(10497)):
                with self.subTest(legacy=legacy):self.assertEqual(self.model(legacy, edit=edit).left_out, self.model(legacy).left_out)

    def test_a_normal_maps_strength_is_kept(self):
        def normal(scale):return lambda doc: doc['materials'][1].update(normalTexture=dict(index=0, scale=scale))
        np.testing.assert_array_equal(self.model(edit=normal(0)).materials[1].normal[..., :3], np.tile((128, 128, 255), (2, 2, 1)))
        np.testing.assert_array_equal(self.model(edit=normal(1)).materials[1].normal[..., :3], np.tile(SKIN, (2, 2, 1)))
        self.assertEqual(tuple(self.model(edit=normal(0)).materials[0].color[0, 0]), (*SKIN, 255))

    def test_a_strengthened_normal_map_counts_against_the_pictures(self):
        """Both materials' normal map is the skin's picture: one strength makes one copy of it, two make two."""
        def normals(*scales):return lambda doc: [doc['materials'][k].update(normalTexture=dict(index=0, scale=s)) for k, s in enumerate(scales)]
        with mock.patch.object(images, 'HELD', []):model = self.model(edit=normals(1, 1)); pixels = sum(a.size//4 for r in images.HELD if (a := r()) is not None)
        copy = model.materials[0].normal.size//4
        with mock.patch.object(images, 'HELD', []), mock.patch.object(images, 'MAX_PIXELS', pixels+copy):
            same = self.model(edit=normals(.5, .5)); self.assertIs(same.materials[0].normal, same.materials[1].normal)
        with mock.patch.object(images, 'HELD', []), mock.patch.object(images, 'MAX_PIXELS', pixels+copy), self.assertRaisesRegex(ValueError, '^unsupported_model:images_too_large'):self.model(edit=normals(.5, .25))

    def test_a_bright_glow_keeps_its_hue(self):
        def glow(factor, strength):
            return lambda doc: doc['materials'][1].update(emissiveFactor=factor, extensions=dict(KHR_materials_emissive_strength=dict(emissiveStrength=strength)))
        np.testing.assert_allclose(self.model(edit=glow([1, .5, .5], 4)).materials[1].emission_factor, (1, .5, .5))
        np.testing.assert_allclose(self.model(edit=glow([.2, .1, 0], 1)).materials[1].emission_factor, (.2, .1, 0))

    def test_an_expression_that_moves_nothing_goes_in_the_report(self):
        def odd(doc):
            face = next(i for i, n in enumerate(doc['nodes']) if n.get('mesh') == 0)
            doc['extensions']['VRMC_vrm']['expressions']['custom'] = dict(odd=dict(morphTargetBinds=[dict(node=0, index=0), dict(node=face, index=5), dict(node=[face], index=0)]))
        model = self.model(edit=odd); face = len(BODY)
        self.assertEqual(model.left_out, [f'expression_bind:0/0', f'expression_bind:{face}/5', f'expression_bind:[{face}]/0']); self.assertTrue(model.expressions['lookLeft'].binds)

    def test_a_name_that_is_no_text_gets_one(self):
        def unnamed(doc):doc['materials'][1]['name'] = doc['meshes'][1]['name'] = doc['nodes'][0]['name'] = None
        model = self.model(edit=unnamed); self.assertEqual((model.materials[1].name, model.meshes[1].name, model.bones[0].name), ('material1', f'mesh{len(BODY)+1}', '0'))
        self.assertEqual(len(self.kinds(model)), 2)

    def test_a_view_past_its_buffers_end_is_refused(self):
        def past(doc):view = doc['bufferViews'][doc['images'][1]['bufferView']]; view['byteLength'] = doc['buffers'][0]['byteLength']-view['byteOffset']+8
        with self.assertRaisesRegex(ValueError, '^unsupported_model:accessor'):self.model(edit=past)

    def test_an_accessor_read_twice_counts_once(self):
        """Each primitive reads the skin's matrices again; a budget of all the file's accessors holds them once."""
        held = []; self.model(edit=held.append); doc = held[0]
        whole = sum(a['count']*gltf.WIDTHS[a['type']]*8 for a in doc['accessors'])
        with mock.patch.object(gltf_scene, 'MAX_DECODED', whole):self.assertEqual(len(self.model().meshes), 2)

    def test_each_node_that_shows_a_mesh_counts_it_again(self):
        held = []; self.model(edit=held.append); doc = held[0]; q, = doc['meshes'][1]['primitives']
        def cost(*accessors):return sum(doc['accessors'][k]['count']*gltf.WIDTHS[doc['accessors'][k]['type']]*8 for k in accessors)
        whole, body = cost(*range(len(doc['accessors']))), cost(q['indices'], *q['attributes'].values())
        def copies(doc):doc['nodes'] += [dict(name=f'copy{k}', mesh=1, skin=0) for k in range(3)]
        with mock.patch.object(gltf_scene, 'MAX_DECODED', whole+3*body):self.assertEqual(len(self.model(edit=copies).meshes), 5)
        with mock.patch.object(gltf_scene, 'MAX_DECODED', whole+3*body-1), self.assertRaisesRegex(ValueError, '^unsupported_model:accessor'):self.model(edit=copies)

    def test_a_joint_past_the_skin_is_refused_where_it_holds_nothing(self):
        def extra(doc):
            a = doc['meshes'][1]['primitives'][0]['attributes']; n = body_vertices(doc)
            a['JOINTS_1'], a['WEIGHTS_1'] = packed(doc, np.full((n, 4), 99), 5123, 'VEC4'), packed(doc, np.zeros((n, 4)), 5126, 'VEC4')
        with self.assertRaisesRegex(ValueError, '^unsupported_model:joint:body'):self.model(edit=extra)

    def test_a_mirrored_mesh_is_not_inside_out(self):
        def mirror(doc):
            del doc['nodes'][-1]['skin']; doc['nodes'][-1]['scale'] = [-1, 1, 1]
        mesh = self.model(edit=mirror).meshes[1]; p = mesh.positions[mesh.triangles]
        self.assertGreater((np.cross(p[:, 1]-p[:, 0], p[:, 2]-p[:, 0])*mesh.normals[mesh.triangles[:, 0]]).sum(1).min(), 0)

    def test_the_rig_takes_the_models_proportions(self):
        model = self.model(); nodes, slots = base_rig(); fit = skeleton.Fit(nodes, slots, model); rest = skeleton.world(fit.rest)
        self.assertAlmostEqual(fit.scale, .5, delta=.02)
        # Its arm is bound along the T-pose and rests hanging, each bone as long as the model's.
        self.assertAlmostEqual(np.linalg.norm(fit.bind[slots['leftHand']][:3, 3]-fit.bind[slots['leftLowerArm']][:3, 3]), .18, places=6)
        np.testing.assert_allclose(rest[slots['leftHand']][:3, 3]-rest[slots['leftLowerArm']][:3, 3], (0, -.18, 0), atol=1e-6)
        np.testing.assert_allclose(fit.bind[slots['leftHand']][:3, 3], model.bones[model.humanoid['leftHand']].head*(-1, 1, 1)-fit.origin, atol=1e-6)
        # Its feet stand where they stood in the file.
        np.testing.assert_allclose(rest[slots['leftFoot']][1, 3], .06-fit.origin[1], atol=1e-6)
        # Its eyes are where its irises are, not at the eye bones, and stay with the head.
        np.testing.assert_allclose(fit.bind[slots['leftEye']][:3, 3], (-.03, 1.26-fit.origin[1], .09), atol=1e-6)
        self.assertEqual(fit.carriers()[model.humanoid['leftEye']], slots['head'])
        self.assertEqual([n['rotation'] for n in fit.rest], [n['rotation'] for n in nodes])

    def clip(self, curves):
        """EFKEY002 keys at 30 frames a second of (node, attribute, component, a value a frame) curves, a lone value held."""
        rows, body, offset = [], b'EFKEY001', 8
        for node, attribute, component, values in curves:
            v = np.float32(values); t = np.float32(np.arange(len(v))/30); slope = np.diff(v)/np.diff(t); k = np.zeros(len(v), keys_v2.KEY)
            k['t'], k['v'], k['wi'], k['wo'] = t, v, 1/3, 1/3; k['i'][1:], k['o'][:-1] = slope, slope
            rows.append(dict(node=node, attribute=attribute, component=component, count=len(v), stride=28, offset=offset)); body += k.tobytes(); offset += k.nbytes
        return keys_v2.encode(body, dict(frame_rate=30, length=(max(len(c[3]) for c in curves)-1)/30, curves=rows))

    def test_a_model_away_from_its_files_origin_stands_on_the_rigs(self):
        model = self.model(); nodes, slots = base_rig(); stood = skeleton.Fit(nodes, slots, model)
        for bone in model.bones:bone.head = bone.head+(.3, .1, -.4)
        for mesh in model.meshes:mesh.positions = mesh.positions+(.3, .1, -.4)
        moved = skeleton.Fit(nodes, slots, model); np.testing.assert_allclose(moved.bind, stood.bind, atol=1e-9); np.testing.assert_allclose(moved.placed(model.meshes[0])[:, 0].mean(), 0, atol=1e-6)

    def test_a_reached_leg_keeps_the_side_its_knee_is_on(self):
        """A seated leg: the thigh forward, the calf down. Its own ankle as the target moves nothing; a raised one lifts the knee."""
        hip, knee, ankle = (np.array([p]) for p in ((0., .63, -.43), (.02, .55, -.05), (0., .16, -.02))); hinge = np.array([[1., 0, 0]])
        def bent(target):
            thigh, calf = clips.reached(hip, knee, ankle, target, hinge); new = hip+np.einsum('tij,tj->ti', thigh, knee-hip); return new, new+np.einsum('tij,tj->ti', calf, ankle-knee)
        at, end = bent(ankle); np.testing.assert_allclose(at, knee, atol=1e-6); np.testing.assert_allclose(end, ankle, atol=1e-6)
        at, end = bent(ankle+(0, .05, 0)); np.testing.assert_allclose(end, ankle+(0, .05, 0), atol=1e-6); self.assertGreater(at[0, 1], knee[0, 1]); self.assertGreater(at[0, 2], -.1)

    def test_a_bone_of_the_models_own_gets_a_node_after_the_rigs(self):
        model = self.model(); nodes, slots = base_rig(); head = model.humanoid['head']; own = len(model.bones)
        model.bones += [Bone('hair', head, model.bones[head].head+(0, .1, -.1)), Bone('hair/end', own, model.bones[head].head+(0, .1, -.3)), Bone('idle', head, model.bones[head].head)]
        mesh = model.meshes[0]; mesh.joints[0], mesh.weights[0] = own+1, (1, 0, 0, 0); fit = skeleton.Fit(nodes, slots, model)
        # The bone that moves a vertex and the one it hangs from; the one that moves nothing has none.
        self.assertEqual(fit.own, {own: len(nodes), own+1: len(nodes)+1}); self.assertEqual([n['parent'] for n in fit.rest[len(nodes):]], [slots['head'], len(nodes)])
        self.assertEqual([n['path'].count('/') for n in fit.rest[len(nodes):]], [nodes[slots['head']]['path'].count('/')+k for k in (1, 2)])
        self.assertEqual(int(fit.carriers()[own+2]), slots['head']); np.testing.assert_allclose(fit.bind[len(nodes)+1][:3, 3], model.bones[own+1].head*(-1, 1, 1)-fit.origin, atol=1e-6)
        rest = skeleton.world(fit.rest); np.testing.assert_allclose(np.linalg.inv(rest[slots['head']])@rest[len(nodes)+1], np.linalg.inv(fit.bind[slots['head']])@fit.bind[len(nodes)+1], atol=1e-6)

    def test_a_springs_tip_gets_a_node(self):
        model = self.model(); nodes, slots = base_rig(); head = model.humanoid['head']; own = len(model.bones); at = model.bones[head].head
        model.bones += [Bone('a', head, at), Bone('b', own, at-(0, .1, 0)), Bone('idle', head, at), Bone('idler', own+2, at-(0, .1, 0))]
        model.meshes[0].joints[0], model.meshes[0].weights[0] = own, (1, 0, 0, 0)
        model.springs = [Spring(n, b, np.ones(2), np.zeros((2, 3)), np.ones(2), np.zeros(2), []) for n, b in (('hair', [own, own+1]), ('idle', [own+2, own+3]))]
        self.assertEqual(set(skeleton.Fit(nodes, slots, model).own), {own, own+1})

    def test_each_chain_held_by_a_body_bone_gets_a_node_to_turn(self):
        model = self.model(); nodes, slots = base_rig(); head = model.humanoid['head']; own = len(model.bones); at = model.bones[head].head
        model.bones += [Bone(n, head, at+(x, -.1, 0)) for n, x in (('a', .1), ('b', -.1))]
        for k in range(2):model.meshes[0].joints[k], model.meshes[0].weights[k] = own+k, (1, 0, 0, 0)
        model.springs = [Spring(str(k), [head, own+k], np.ones(2), np.zeros((2, 3)), np.ones(2), np.zeros(2), []) for k in range(2)]
        model.meshes[0].joints[2], model.meshes[0].weights[2] = head, (1, 0, 0, 0); fit = skeleton.Fit(nodes, slots, model); holds = [fit.rest[fit.hold[own+k]] for k in range(2)]
        self.assertEqual([h['parent'] for h in holds], [slots['head']]*2); self.assertNotEqual(holds[0]['index'], holds[1]['index'])
        self.assertEqual([fit.rest[fit.own[own+k]]['parent'] for k in range(2)], [h['index'] for h in holds])

    def test_she_stands_on_her_feet_not_on_her_train(self):
        model = self.model(); nodes, slots = base_rig(); scale = skeleton.Fit(nodes, slots, model).scale
        body = model.meshes[1]; hips = np.flatnonzero(body.joints[:, 0] == model.humanoid['hips']); body.positions[hips[0]] -= (0, 2, 0)
        self.assertAlmostEqual(skeleton.Fit(nodes, slots, model).scale, scale, 6)

    def test_a_part_of_too_many_bones_becomes_several(self):
        model = self.model(); chosen = kit.parts(model, parts.decide(model)); mesh = model.meshes[1]; n = len(mesh.positions)
        nodes = np.repeat(np.arange(n)[:, None], 4, 1); bound = {0: (np.zeros_like(model.meshes[0].joints), None), 1: (nodes, None)}
        with mock.patch.object(build, 'BONES', 16):out = build.split(chosen, model, bound)
        mine = [p for p in out if p.kind == 'cloth']; self.assertGreater(len(mine), 1); self.assertEqual(len({p.name for p in out}), len(out))
        self.assertTrue(all(len(np.unique(mesh.triangles[p.pieces[0][1]])) <= 16 for p in mine)); np.testing.assert_array_equal(sum(p.pieces[0][1].astype(int) for p in mine), 1)

    def test_a_map_of_metal_keeps_its_size_on_a_plain_colour(self):
        model = self.model(); m = model.materials[1]; m.color, m.toon, m.metallic, m.roughness = None, False, 1, 1; m.metal_map = np.zeros((32, 32, 4), np.uint8); m.metal_map[:, 16:, 2] = 255
        out = kit.surface(m, kit.base_color(m)); self.assertEqual(out.shape[:2], (32, 32)); np.testing.assert_allclose(out[0, [15, 16], 0], (0, 215))

    def test_the_outline_of_a_sheets_two_sides_grows_both_ways(self):
        model = self.model(); mesh = model.meshes[1]; n = len(mesh.positions); smooth = build.smooth_normals(model)[1]
        mesh.positions, mesh.normals = np.tile(mesh.positions, (2, 1)), np.concatenate([mesh.normals, -mesh.normals])
        both = build.smooth_normals(model)[1]; np.testing.assert_allclose(both[:n], smooth, atol=1e-6); np.testing.assert_allclose(both[n:], -smooth, atol=1e-6)

    def test_a_clip_keeps_its_turns_and_moves_by_the_legs(self):
        nodes, slots = base_rig(); fit = skeleton.Fit(nodes, slots, self.model()); hips, hand, hair = slots['hips'], slots['leftHand'], len(nodes)-1; old = nodes[hips]['position'][1]
        raw = self.clip([(hips, 'position', 1, [old, old-.2, old]), (hand, 'position', 1, [nodes[hand]['position'][1]]), (hand, 'rotation', 2, [0., .5, 0]), (hair, 'rotation', 0, [0., .3, 0])])
        soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]; moved, count = clips.moved(raw, fit, fit.kept(), soles, soles)
        self.assertEqual(count, 3)
        keys = np.frombuffer(keys_v2.decode(moved), keys_v2.KEY, offset=8); new = fit.rest[hips]['position'][1]
        np.testing.assert_allclose(keys['v'][:3], [new, new-.2*fit.scale, new], atol=1e-6); np.testing.assert_allclose(keys['v'][3], fit.rest[hand]['position'][1], atol=1e-6)
        np.testing.assert_array_equal(keys['v'][4:7], np.float32([0, .5, 0]))

    def test_a_longer_foot_keeps_the_clips_height_above_the_ground(self):
        """The base stands on its left toes, heel up 30 degrees; the model's foot is as long at half the size, so the turn alone puts its toes 3 cm under."""
        nodes, slots = base_rig(); fit = skeleton.Fit(nodes, slots, self.model()); foot = slots['leftFoot']; half = np.radians(30)/2
        # The base's ankle is .12 up, over a toe tip that the bent foot keeps on the ground.
        def soles(ankle, length):return [(slots[s+'Foot'], p) for s in skeleton.SIDES for p in ((0, -ankle, -.03), (0, -ankle, length))]
        before, after = soles(.12, .1), soles(.06-fit.origin[1], .1)
        turn = [(slots[s+b], 'rotation', c, [v]*3) for s in skeleton.SIDES for b in clips.LEG for c, v in enumerate((0., 0, 0, 1.)) if (s, b) != ('left', 'Foot')]
        raw = self.clip([*turn, (foot, 'rotation', 0, [0., np.sin(half), 0]), (foot, 'rotation', 3, [1., np.cos(half), 1])])
        moved, _ = clips.moved(raw, fit, fit.kept(), before, after); chain = range(1, len(nodes)); times = np.arange(3)/30
        def low(keys, rig, points):
            pose = clips.posed(clips.sampled(keys, times, rig, chain)[0], rig); return np.min([(pose[i]@[*p, 1])[:, 1] for i, p in points[:2]], 0), pose
        base, _ = low(raw, nodes, before); height, pose = low(moved, fit.rest, after); alone, _ = low(raw, fit.rest, after)
        self.assertLess(alone[1]-fit.scale*base[1], -.02)
        np.testing.assert_allclose(height, fit.scale*base, atol=2e-3)
        # The foot keeps its turn, and the toes on the ground move over it as the base's do.
        still, old = (clips.posed(clips.sampled(raw, times, rig, chain)[0], rig) for rig in (fit.rest, nodes))
        np.testing.assert_allclose(pose[foot][:, :3, :3], still[foot][:, :3, :3], atol=1e-5)
        path, wanted = ((p[foot]@[*points[1][1], 1])[:, [0, 2]] for p, points in ((pose, after), (old, before))); self.assertGreater(np.abs(pose[foot][1, 2, 3]-still[foot][1, 2, 3]), .005)
        np.testing.assert_allclose(path-path[0], fit.scale*(wanted-wanted[0]), atol=1e-3)

    def test_a_clip_whose_legs_come_out_not_finite_is_a_model_the_import_refuses(self):
        nodes, slots = base_rig(); fit = skeleton.Fit(nodes, slots, self.model())
        soles = [(slots[s+'Foot'], p) for s in skeleton.SIDES for p in ((0, -.12, -.03), (0, -.12, .1))]
        # A turn of length nought, which no rotation is.
        raw = self.clip([(slots[s+b], 'rotation', c, [0.]*3) for s in skeleton.SIDES for b in clips.LEG for c in range(4)])
        with np.errstate(invalid='ignore'), self.assertRaisesRegex(ValueError, '^unsupported_model:clip_not_finite$'): clips.moved(raw, fit, fit.kept(), soles, soles)


if __name__ == '__main__':
    unittest.main()
