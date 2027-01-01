"""A user's model as a character: a synthetic VRM through the reader, the part table and the skeleton, and a clip in its proportions."""
import dataclasses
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
from agentic_complex_build.model_import import clips, formats, gltf_scene, kit, parts, skeleton

SKIN, CLOTH = (250, 215, 195), (40, 60, 160)
# Slot -> (parent slot, place) of a small T-posed body in VRM 1.0 axes, her left at +X.
BODY = {'hips': (None, (0, .8, 0)), 'spine': ('hips', (0, .9, 0)), 'head': ('spine', (0, 1.2, 0)), 'leftEye': ('head', (.03, 1.26, .06)),
        'rightEye': ('head', (-.03, 1.26, .06))}
for _side, _x in (('left', 1), ('right', -1)):
    BODY.update({_side+'UpperArm': ('spine', (.12*_x, 1.1, 0)), _side+'LowerArm': (_side+'UpperArm', (.32*_x, 1.1, 0)), _side+'Hand': (_side+'LowerArm', (.5*_x, 1.1, 0)),
                 _side+'UpperLeg': ('hips', (.07*_x, .75, 0)), _side+'LowerLeg': (_side+'UpperLeg', (.07*_x, .4, 0)), _side+'Foot': (_side+'LowerLeg', (.07*_x, .06, 0))})


def png(left, right=None):
    """Two texels by two of one colour, or of one a column; with an alpha where they have one."""
    def chunk(kind, data):return struct.pack('>I', len(data))+kind+data+struct.pack('>I', zlib.crc32(kind+data))
    return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR', struct.pack('>IIBBBBB', 2, 2, 8, 6 if len(left) == 4 else 2, 0, 0, 0))+chunk(b'IDAT', zlib.compress((b'\0'+bytes(left)+bytes(right or left))*2))+chunk(b'IEND', b'')


def write_vrm(path, legacy=False, edit=lambda doc: None):
    """BODY with a box a slot: the head's is a skin coloured face with an iris box that a gaze shape key moves, the others cloth.
    edit: changes the glTF document before it is written."""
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
    def primitive(boxes, material, targets=()):
        p = np.concatenate([corners*size+centre for _, centre, size in boxes]); joint = np.repeat([names.index(s) for s, _, _ in boxes], 8); n = len(p)
        attributes = dict(POSITION=accessor(p*turn, 5126, 'VEC3'), NORMAL=accessor(np.tile(corners/3**.5, (len(boxes), 1))*turn, 5126, 'VEC3'), TEXCOORD_0=accessor(np.full((n, 2), .5), 5126, 'VEC2'),
                          JOINTS_0=accessor(np.stack([joint, joint*0, joint*0, joint*0], 1), 5123, 'VEC4'), WEIGHTS_0=accessor(np.tile((1, 0, 0, 0), (n, 1)), 5126, 'VEC4'))
        out = dict(attributes=attributes, indices=accessor(np.concatenate([faces+8*i for i in range(len(boxes))]).reshape(-1), 5125, 'SCALAR'), material=material)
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


class CopiedTest(unittest.TestCase):
    def test_a_picture_painted_over_in_one_place_or_thinner_is_no_copy(self):
        base = np.full((64, 64, 4), 200., np.float32); picture = lambda edit: (lambda a: (edit(a), a.round().astype(np.uint8))[1])(base.repeat(4, 0).repeat(4, 1))
        shows = lambda edit, clear=False: kit.copied(mock.Mock(color=picture(edit), factor=np.ones(4)), base, clear)
        def logo(a):a[:48, :48, :3] = 0
        def thin(a):a[..., 3] = 90
        def touched(a):a[..., :3] += 6
        self.assertTrue(shows(touched)); self.assertFalse(shows(logo)); self.assertTrue(shows(thin)); self.assertFalse(shows(thin, True))


def painted(model, decisions, **more):
    """kit's Parts with their textures."""
    made, told = kit.parts(model, decisions); kit.paint(model, told, **more); return made


def base_rig():
    """(nodes, slots) of a base rig twice BODY's size with its arms hanging, in rig axes (her left at -X), a strand on its head."""
    nodes, slots = [dict(index=0, parent=-1, path='c/Root', source_id='0', position=[0., 0, 0], rotation=[0., 0, 0, 1], scale=[1., 1, 1])], {}
    places = {s: np.array(p, float)*2*(-1, 1, 1) for s, (_, p) in BODY.items()}
    for side in ('left', 'right'):
        places[side+'LowerArm'] = places[side+'UpperArm']+(0, -.4, 0); places[side+'Hand'] = places[side+'LowerArm']+(0, -.36, 0)
    for s, (parent, _) in BODY.items():
        slots[s] = len(nodes); origin = places[parent] if parent else np.zeros(3)
        nodes.append(dict(index=len(nodes), parent=slots[parent] if parent else 0, path='c/Root/Bip001_'+s, source_id=str(len(nodes)), position=(places[s]-origin).tolist(), rotation=[0., 0, 0, 1], scale=[1., 1, 1]))
    nodes.append(dict(index=len(nodes), parent=slots['head'], path='c/Root/hair_jnt', source_id=str(len(nodes)), position=[0., .2, 0], rotation=[0., 0, 0, 1], scale=[1., 1, 1]))
    return nodes, slots


def moved(raw, fit, base_soles, soles):
    """The keys of one clip in fit's proportions, and the number of curves."""
    return next(clips.moved_batch([(None, raw, (0, 0))], fit, fit.kept(), base_soles, soles))[1:]


def sampled(raw, times, nodes):
    """node -> its local (n, 4, 4) matrices at times, of every node but the first."""
    header, table, data, values, _ = keys_v2.unpacked(raw); index = np.arange(-1, len(nodes)-1); use = table['node'] > 0
    rest = np.array([n['position']+n['rotation']+n['scale'] for n in nodes[1:]], float)
    return clips.matrices(clips.poses_at(header, table[use], data, values[use], times, (0, 0), rest, index, use.sum()), range(1, len(nodes)))


class ModelImport(unittest.TestCase):
    def model(self, legacy=False, **options):
        with tempfile.TemporaryDirectory() as folder:return formats.read(write_vrm(Path(folder)/'box.vrm', legacy, **options))

    def test_a_thumbnail_is_a_picture_or_none(self):
        def vertices(doc):doc['images'].append(dict(doc['images'][0], bufferView=0)); doc['textures'].append(dict(source=len(doc['images'])-1)); self.named(doc, len(doc['images'])-1)
        for legacy in (False, True):
            with self.subTest(legacy):
                self.assertEqual(self.model(legacy, edit=lambda doc: self.named(doc, 0)).info.thumbnail, png(SKIN)); self.assertIsNone(self.model(legacy, edit=vertices).info.thumbnail)

    def named(self, doc, image):
        """Names the image as the document's thumbnail."""
        x = doc['extensions']
        if 'VRM' in x:x['VRM']['meta']['texture'] = next(i for i, t in enumerate(doc['textures']) if t['source'] == image)
        else:x['VRMC_vrm']['meta']['thumbnailImage'] = image

    def test_both_vrm_versions_read_as_one_model(self):
        new, old = self.model(), self.model(legacy=True)
        for a, b in zip(new.meshes, old.meshes):
            np.testing.assert_allclose(a.positions, b.positions, atol=1e-6); np.testing.assert_allclose(a.gaze, b.gaze, atol=1e-6)
        self.assertTrue(all(m.toon for m in new.materials[:2]+old.materials[:2]))
        self.assertGreater(new.bones[new.humanoid['leftHand']].head[0], 0)
        self.assertEqual(new.materials[0].color.shape, (2, 2, 4)); self.assertEqual(tuple(new.materials[0].color[0, 0]), (*SKIN, 255))

    def test_both_vrm_versions_read_one_spring_and_collider(self):
        def swing(legacy, named=(0, 1, 2), tip={}):
            def edit(doc):
                back = 1 if legacy else -1; n = len(doc['nodes']); head = next(i for i, node in enumerate(doc['nodes']) if node['name'] == 'head')
                doc['nodes'][head].setdefault('children', []).append(n); hair = [dict(name=f'hair{i}', translation=[0, -.07, .07*back if not i else 0]) for i in range(3)]
                for i in range(2):hair[i]['children'] = [n+i+1]
                doc['nodes'] += hair[:2] if legacy else hair
                if legacy:
                    del doc['nodes'][n+1]['children']
                    doc['extensions']['VRM']['firstPerson'] = dict(lookAtTypeName='Bone', lookAtHorizontalInner=dict(xRange=90, yRange=8))
                    doc['extensions']['VRM']['secondaryAnimation'] = dict(boneGroups=[dict(stiffiness=2, gravityPower=.5, gravityDir=dict(x=0, y=-1, z=0), dragForce=.3, hitRadius=.01, bones=[n], colliderGroups=[0])],
                                                                          colliderGroups=[dict(node=head, colliders=[dict(offset=dict(x=0, y=.1, z=.02), radius=.09)])])
                else:
                    joint = dict(stiffness=2, gravityPower=.5, dragForce=.3, hitRadius=.01)
                    doc['extensions']['VRMC_springBone'] = dict(colliders=[dict(node=head, shape=dict(sphere=dict(offset=[0, .1, .02], radius=.09)))], colliderGroups=[dict(colliders=[0])],
                                                                springs=[dict(joints=[dict(joint, node=n+i, **(tip if i == 2 else {})) for i in named], colliderGroups=[0])])
            return self.model(legacy, edit=edit)
        self.assertEqual(swing(True).look.inner, (90, 8))
        for model in (swing(False), swing(True)):
            spring, collider = model.springs[0], model.colliders[0]; places = np.array([model.bones[b].head for b in spring.bones]); head = np.array(BODY['head'][1])
            # VRM 0.x names no tip: it lies 7 cm on.
            np.testing.assert_allclose(places, head+[(0, -.07*k, -.07) for k in (1, 2, 3)], atol=1e-5)
            np.testing.assert_allclose(collider.start, head+(0, .1, .02), atol=1e-5); self.assertEqual((collider.bone, spring.colliders), (model.humanoid['head'], [0]))
            np.testing.assert_allclose(np.c_[spring.stiffness, spring.gravity, spring.drag, spring.radius], np.tile((2, 0, -.5, 0, .3, .01), (3, 1)), atol=1e-6)
        # A bone the file leaves out moves as the joint above it: the tip's own numbers move nothing.
        np.testing.assert_allclose(swing(False, (0, 2), dict(stiffness=42)).springs[0].stiffness, (2, 2, 42))

    def test_what_a_vrm_file_asks_for_and_does_not_get_is_told(self):
        def aims(doc):doc['nodes'][0].setdefault('extensions', {})['VRMC_node_constraint'] = dict(constraint=dict(aim=dict(source=1)))
        model = self.model(edit=aims); self.assertEqual(([l.split(':')[0] for l in model.left_out], model.switches), (['aim_constraint'], []))

    def test_what_is_broken_beside_her_body_is_left_out(self):
        """Exporters leave numbers of nodes that are gone, and null for what they have nothing to say of."""
        head, arm, gone = list(BODY).index('head'), list(BODY).index('leftUpperArm'), 999; ball = dict(offset=dict(x=0, y=0, z=0), radius=.1); sphere = dict(shape=dict(sphere=dict(radius=.1)))
        def swings(**k):return lambda doc: doc['extensions'].update(VRMC_springBone=k) if 'VRMC_vrm' in doc['extensions'] else doc['extensions']['VRM'].update(secondaryAnimation=k)
        def modern(**k):return lambda doc: doc['extensions']['VRMC_vrm'].update(k)
        def legacy(**k):return lambda doc: doc['extensions']['VRM'].update(k)
        whole = [dict(node=arm), dict(node=arm+1)]
        for old, told, springs, edit in ((False, ['collider'], 1, swings(colliders=[dict(node=gone, **sphere), dict(node=head, **sphere)], colliderGroups=[dict(colliders=[0, 1])], springs=[dict(joints=whole, colliderGroups=[0, 7])])),
                                         (False, ['a'], 1, swings(springs=[dict(name='a', joints=whole[::-1]), dict(joints=whole)])), (False, ['a'], 0, swings(springs=[dict(name='a', joints=[whole[0], dict(node=gone)])])),
                                         (False, ['neck'], 0, lambda doc: doc['extensions']['VRMC_vrm']['humanoid']['humanBones'].update(neck=dict(node=gone))),
                                         (False, ['head'], 0, lambda doc: doc['nodes'][head].update(extensions=dict(VRMC_node_constraint=dict(constraint=dict(rotation=dict(source=gone)))))),
                                         (False, [], 0, modern(lookAt=None, meta=None, firstPerson=None)), (False, [], 0, lambda doc: doc['extensions']['VRMC_vrm']['expressions'].update(custom=None)),
                                         (True, ['collider'], 1, swings(colliderGroups=[dict(node=-1, colliders=[ball]), dict(node=head, colliders=[ball])], boneGroups=[dict(bones=[arm], colliderGroups=[1, 9])])),
                                         (True, ['a'], 1, swings(boneGroups=[dict(comment='a', bones=[gone, arm], gravityDir=None)])), (True, ['neck'], 0, lambda doc: doc['extensions']['VRM']['humanoid']['humanBones'].append(dict(bone='neck', node=-1))),
                                         (True, [], 0, legacy(materialProperties=None, firstPerson=None, meta=None)), (False, ['gaze'], 0, modern(lookAt=dict(rangeMapVerticalUp=dict(outputScale='wide')))), (False, [], 0, modern(meta=dict(modification=[]))),
                                         (True, ['a'], 1, swings(boneGroups=[dict(comment='a', bones=[arm], gravityPower='much'), dict(bones=[arm+1], colliderGroups=[0.])])), (True, [], 0, lambda doc: doc['nodes'][arm].update(rotation=[0, 0, 0, 0]))):
            with self.subTest(old=old, told=told):
                model = self.model(old, edit=edit); self.assertEqual((model.left_out, len(model.springs)), (['damaged:'+t for t in told], springs)); self.assertEqual(len(model.meshes), 2)
                self.assertTrue(all(len(model.colliders) == 1 and s.colliders == [0] for s in model.springs if model.colliders))
        with self.assertRaisesRegex(ValueError, 'missing_bone:head'):self.model(edit=lambda doc: doc['extensions']['VRMC_vrm']['humanoid']['humanBones']['head'].update(node=gone))

    def test_a_row_that_names_nothing_costs_only_what_it_belongs_to(self):
        head, gone = list(BODY).index('head'), 999
        def face(doc):return doc['meshes'][0]['primitives'][0]
        def short(doc):n = len(doc['accessors']); doc['accessors'].append(dict(doc['accessors'][face(doc)['attributes']['NORMAL']], count=3)); face(doc)['attributes']['NORMAL'] = n
        def image(doc):doc['images'][0].update(bufferView=gone)
        def physics(**k):return lambda doc: doc['extensions'].update(VRMC_springBone=k)
        def bound(**k):return lambda doc: doc['extensions']['VRMC_vrm']['expressions']['preset'].update(blink=dict(morphTargetBinds=[k]))
        def turns(**k):return lambda doc: doc['nodes'][head].setdefault('extensions', {}).update(VRMC_node_constraint=dict(constraint=k))
        def beyond(doc):view = doc['bufferViews'][doc['images'][0]['bufferView']]; view['byteLength'] = 10**9
        def painted(**k):return lambda doc: doc['materials'][0].update(k)
        def empty(doc):n = len(doc['accessors']); doc['accessors'].append(dict(doc['accessors'][face(doc)['indices']], count=0)); doc['meshes'][0]['primitives'].append(dict(face(doc), indices=n))
        for told, edit in (('damaged:', lambda doc: face(doc)['targets'][0].update(POSITION=gone)), ('damaged:', short), ('damaged:', image), ('damaged:', beyond), ('damaged:', painted(normalTexture=3)), ('damaged:', painted(normalTexture=dict(index=0.))), (None, painted(previewTexture='front.png')), ('damaged:', painted(alphaCutoff='0.5')), ('damaged:collider', physics(colliders=[dict(node=2)], colliderGroups=[{}], springs=[{}])),
                           ('damaged:blink', bound(index=0)), ('damaged:blink', bound(node=0, index=0, weight='much')), ('damaged:head', turns(rotation=dict(source=head))), ('damaged:head', turns(roll=dict(source=1, rollAxis='W'))), (None, empty),
                           (None, lambda doc: doc.update(scene=0, scenes=[dict(nodes=[*range(len(doc['nodes']))]), dict(nodes=[gone])])), ('damaged:', lambda doc: doc['materials'][0]['pbrMetallicRoughness'].update(baseColorFactor=[1, 1, 1]))):
            with self.subTest(told, line=edit.__code__.co_firstlineno, name=edit.__name__):
                model = self.model(edit=edit); self.assertEqual(any(told and l.startswith(told) for l in model.left_out), told is not None, model.left_out); self.assertEqual(len(model.meshes), 2)
        # Two slots on one bone: the one she cannot do without keeps it, and the other is told.
        model = self.model(edit=lambda doc: doc['extensions']['VRMC_vrm']['humanoid']['humanBones'].update(jaw=dict(node=head))); self.assertEqual((model.humanoid.get('jaw'), model.left_out.count('damaged:jaw')), (None, 1))
        # Of two she can do without, the first keeps it.
        def chests(doc):doc['extensions']['VRMC_vrm']['humanoid']['humanBones'].update({s: dict(node=len(doc['nodes'])) for s in ('chest', 'upperChest')}); doc['nodes'].append(dict(name='chest'))
        model = self.model(edit=chests); self.assertEqual((model.bones[model.humanoid['chest']].name, model.humanoid.get('upperChest'), model.left_out), ('chest', None, ['damaged:upperChest']))
        # One bone for both eyes is neither's: as the left one's it would carry both irises and leave the right eye without a gaze.
        model = self.model(edit=lambda doc: (b := doc['extensions']['VRMC_vrm']['humanoid']['humanBones']).update(rightEye=b['leftEye']))
        self.assertEqual(({s for s in model.humanoid if s.endswith('Eye')}, model.left_out), (set(), ['damaged:leftEye', 'damaged:rightEye']))
        # A slot no format has takes no bone from one that is known.
        eye = list(BODY).index('leftEye')
        for old, edit in ((False, lambda doc: doc['extensions']['VRMC_vrm']['humanoid'].update(humanBones={'exporterEye': dict(node=eye), **doc['extensions']['VRMC_vrm']['humanoid']['humanBones']})),
                          (True, lambda doc: doc['extensions']['VRM']['humanoid']['humanBones'].insert(0, dict(bone='exporterEye', node=eye)))):
            with self.subTest(old=old):model = self.model(old, edit=edit); self.assertEqual((model.humanoid, model.left_out), (self.model(old).humanoid, []))
        # A bind that names nothing leaves the others of its expression.
        def half(doc):binds = doc['extensions']['VRMC_vrm']['expressions']['preset']['lookLeft']['morphTargetBinds']; binds.insert(0, dict(index=0))
        self.assertEqual(self.model(edit=half).expressions['lookLeft'].binds, self.model().expressions['lookLeft'].binds)
        # A picture that would say where it glows, but cannot be read, lets nothing glow.
        def glows(doc):doc['materials'][0].update(emissiveTexture=dict(index=0), emissiveFactor=[1, 1, 1])
        with mock.patch.object(gltf_scene.images, 'decode', side_effect=ValueError('unsupported_model:image')):self.assertFalse(self.model(edit=glows).materials[0].emission_factor.any())
        # More pictures than fit are no broken ones.
        with mock.patch.object(gltf_scene.images, 'MAX_PIXELS', 1), self.assertRaisesRegex(ValueError, 'images_too_large'):self.model()
        # A weight past what the format allows is the most it allows.
        self.assertEqual({b[2] for b in self.model(edit=lambda doc: doc['extensions']['VRMC_vrm']['expressions']['preset']['lookLeft']['morphTargetBinds'][0].update(weight=1e200)).expressions['lookLeft'].binds}, {1.})
        self.assertEqual(self.model(edit=lambda doc: doc['extensions']['VRMC_vrm']['meta'].update(name='a\ud800')).info.name, 'a\ufffd')
        self.assertEqual(self.model(edit=lambda doc: doc['extensions']['VRMC_vrm']['meta'].update(authors=['a\ud800'])).info.author, 'a\ufffd')
        for name, may in (('CC_BY', True), ('CC_BY_ND', False), ('CC-BY-ND-4.0', False)):self.assertIs(self.model(True, edit=lambda doc: doc['extensions']['VRM'].update(meta=dict(licenseName=name))).info.may_change, may)

    def test_what_meshes_hold_is_bounded_where_they_share_their_data(self):
        face = self.model().meshes[0]; one = sum(a.nbytes for a in (face.positions, face.normals, face.uvs, face.joints, face.weights, face.triangles))
        def again(doc):doc['meshes'][0]['primitives'] *= 40
        def unread(doc):
            # A second look at a mesh with a colour nobody can read is no error either.
            doc['accessors'].append(dict(componentType=5126, count=24, type='ODD')); doc['meshes'][0]['primitives'][0]['attributes']['COLOR_0'] = len(doc['accessors'])-1; doc['nodes'].append(dict(mesh=0, skin=0))
        with mock.patch.object(gltf_scene.gltf, 'MAX_DECODED', 20*one):
            self.model()
            with self.assertRaisesRegex(ValueError, 'too_large'):self.model(edit=again)
        self.assertEqual(len(self.model(edit=unread).meshes), 3)

    def test_a_strip_of_no_triangles_leaves_the_rest_of_the_model(self):
        def nothing(doc):
            # An accessor without a buffer view holds zeros.
            doc['accessors'].append(dict(componentType=5125, count=3, type='SCALAR')); rows = doc['meshes'][1]['primitives']; rows.insert(0, dict(rows[0], mode=5, indices=len(doc['accessors'])-1))
        self.assertEqual([m.name for m in self.model(edit=nothing).meshes], ['face', 'body'])

    def test_a_strip_is_the_triangles_it_stands_for(self):
        whole = self.model().meshes[0]
        def strip(doc):
            q = doc['meshes'][0]['primitives'][0]; q['mode'] = 5; doc['accessors'][q['indices']]['count'] = 5
        # The third comes back to a corner it has: such a one only leads on to the next strip.
        mesh = self.model(edit=strip).meshes[0]; first = whole.positions[whole.triangles[:2].ravel()[:5]]; self.assertEqual(len(mesh.triangles), 2)
        np.testing.assert_allclose(mesh.positions[mesh.triangles], first[[[0, 1, 2], [3, 2, 1]]])

    def test_a_finger_without_a_length_is_left_out(self):
        model = self.model(); model.humanoid['leftMiddleProximal'] = len(model.bones); hand = model.bones[model.humanoid['leftHand']]; model.bones.append(type(hand)('finger', model.humanoid['leftHand'], hand.head.copy()))
        nodes, slots = base_rig(); slots['leftMiddleProximal'] = slots['leftHand']; skeleton.Fit(nodes, slots, model); self.assertEqual((model.left_out, 'leftMiddleProximal' in model.humanoid), (['damaged:leftMiddleProximal'], False))

    def test_numbers_that_are_none_on_a_vertex_do_not_spoil_the_model(self):
        for name in ('NORMAL', 'TEXCOORD_0'):
            at = []
            def find(doc):at.append(doc['bufferViews'][doc['accessors'][doc['meshes'][1]['primitives'][0]['attributes'][name]]['bufferView']]['byteOffset'])
            with tempfile.TemporaryDirectory() as folder:
                path = write_vrm(Path(folder)/'box.vrm', edit=find); data = bytearray(path.read_bytes()); struct.pack_into('<f', data, 28+struct.unpack_from('<I', data, 12)[0]+at[0], float('nan')); path.write_bytes(data)
                mesh = formats.read(path).meshes[1]; np.testing.assert_allclose(np.linalg.norm(mesh.normals, axis=1), 1); self.assertTrue(np.isfinite(mesh.uvs).all())

    def test_pieces_split_by_colour_and_gaze(self):
        model = self.model(); face, body = parts.decide(model); kinds = [parts.KINDS[k] for k in face.kinds]
        self.assertEqual(kinds, ['face']*12+['eyes']*24); self.assertEqual({parts.KINDS[k] for k in body.kinds}, {'cloth'})
        made = {p.kind: p for p in painted(model, [face, body])}
        skin = np.frombuffer(made['face'].textures['_BaseMap'].data, np.uint8)[:3]
        np.testing.assert_allclose(skin, kit.SKIN, atol=2)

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

    def test_a_forearm_with_twist_bones_turns_by_the_games(self):
        model = self.model(); nodes, slots = base_rig(); fore, hand = slots['leftLowerArm'], slots['leftHand']; twists = [len(nodes), len(nodes)+1]
        for k, parent in enumerate((fore, twists[0])):
            nodes.append(dict(nodes[-1], index=len(nodes), parent=parent, path=nodes[parent]['path']+'/Bip001_L_ForeTwist%d' % k, source_id='twist%d' % k, position=[0., -.18*k, 0]))
        Bone = type(model.bones[0]); elbow, wrist = (model.bones[model.humanoid['left'+s]].head for s in ('LowerArm', 'Hand')); own = len(model.bones)
        model.bones += [Bone('左手捩', model.humanoid['leftLowerArm'], (elbow+wrist)/2), Bone('cuff', own, elbow*.1+wrist*.9), Bone('左手捩1', model.humanoid['leftLowerArm'], elbow*.9+wrist*.1)]
        held = [(0, own, 0), (.25, own, 0), (.5, own, 0), (.9, own, .5), (.9, own+1, 0)]; other = model.humanoid['leftHand']
        mesh = dataclasses.replace(model.meshes[0], positions=np.array([elbow+(wrist-elbow)*t for t, _, _ in held]), joints=np.array([[b, other, 0, 0] for _, b, _ in held]),
                                   weights=np.array([[1-w, w, 0, 0] for _, _, w in held]), gaze=np.zeros(len(held)), triangles=np.empty((0, 3), int)); model.meshes.append(mesh)
        fit = skeleton.Fit(nodes, slots, model); found = [{int(n): round(float(w), 6) for n, w in zip(*row) if w > 1e-6} for row in zip(*fit.bound(mesh))]
        self.assertEqual(found, [{fore: 1}, {fore: .5, twists[0]: .5}, {twists[0]: 1}, {twists[0]: .1, twists[1]: .4, hand: .5}, {fit.own[own+1]: 1}])
        # Beside a chain cut finer than the base's too, whichever comes first of the forearm and a twist bone by the elbow.
        fit.blends = {own+1: (fore, .25)}; limb = model.humanoid['leftLowerArm']
        for pair in ([own+2, limb], [limb, own+2]):
            on, weights = fit.bound(dataclasses.replace(mesh, joints=np.tile([*pair, other, other], (len(held), 1)), weights=np.tile((.5, .5, 0, 0), (len(held), 1)))); self.assertEqual({int(n): round(float(w), 6) for n, w in zip(on[1], weights[1]) if w > 1e-6}, {fore: .75, twists[0]: .25})
        fit.blends = {}
        # What hangs from a twist bone goes with the game's nearest.
        self.assertEqual((fit.rest[fit.own[own+1]]['parent'], own in fit.own), (twists[1], False))
        # Curves that turn the skin the other way round than the hand are left out, or a sleeve winds up.
        def kept(turn, skin):
            wave = np.sin(np.linspace(0, np.pi, 31)); curves = [(n, 'rotation', c, f(np.radians(a)*wave/2)) for n, a in ((hand, turn), *((t, skin) for t in twists)) for c, f in ((1, np.sin), (3, np.cos))]
            raw, _ = moved(self.clip(curves), fit, [], []); return set(keys_v2.unpacked(raw)[1]['node'].tolist())
        self.assertEqual((kept(120, 40), kept(120, -65)), ({hand, *twists}, {hand}))

    def clip(self, curves):
        """EFKEY002 keys at 30 frames a second of (node, attribute, component, a value a frame) curves, a lone value held."""
        rows, body, offset = [], b'EFKEY001', 8
        for node, attribute, component, values in curves:
            v = np.float32(values); t = np.float32(np.arange(len(v))/30); slope = np.diff(v)/np.diff(t); k = np.zeros(len(v), keys_v2.KEY)
            k['t'], k['v'], k['wi'], k['wo'] = t, v, 1/3, 1/3; k['i'][1:], k['o'][:-1] = slope, slope
            rows.append(dict(node=node, attribute=attribute, component=component, count=len(v), stride=28, offset=offset)); body += k.tobytes(); offset += k.nbytes
        return keys_v2.encode(body, dict(frame_rate=30, length=(max(len(c[3]) for c in curves)-1)/30, curves=rows))

    def test_a_clip_keeps_its_turns_and_moves_by_the_legs(self):
        nodes, slots = base_rig(); fit = skeleton.Fit(nodes, slots, self.model()); hips, hand, hair = slots['hips'], slots['leftHand'], len(nodes)-1; old = nodes[hips]['position'][1]
        raw = self.clip([(hips, 'position', 1, [old, old-.2, old]), (hand, 'position', 1, [nodes[hand]['position'][1]]), (hand, 'rotation', 2, [0., .5, 0]), (hair, 'rotation', 0, [0., .3, 0])])
        soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]; keys, count = moved(raw, fit, soles, soles)
        self.assertEqual(count, 3)
        keys = np.frombuffer(keys_v2.decode(keys), keys_v2.KEY, offset=8); new = fit.rest[hips]['position'][1]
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
        new, _ = moved(raw, fit, before, after); times = np.arange(3)/30
        def low(keys, rig, points):
            pose = clips.posed(sampled(keys, times, rig), rig); return np.min([(pose[i]@[*p, 1])[:, 1] for i, p in points[:2]], 0), pose
        base, _ = low(raw, nodes, before); height, pose = low(new, fit.rest, after); alone, _ = low(raw, fit.rest, after)
        self.assertLess(alone[1]-fit.scale*base[1], -.02)
        np.testing.assert_allclose(height, fit.scale*base, atol=2e-3)
        # The foot keeps its turn, and the toes on the ground move over it as the base's do.
        still, old = (clips.posed(sampled(raw, times, rig), rig) for rig in (fit.rest, nodes))
        np.testing.assert_allclose(pose[foot][:, :3, :3], still[foot][:, :3, :3], atol=1e-5)
        path, wanted = ((p[foot]@[*points[1][1], 1])[:, [0, 2]] for p, points in ((pose, after), (old, before))); self.assertGreater(np.abs(pose[foot][1, 2, 3]-still[foot][1, 2, 3]), .005)
        np.testing.assert_allclose(path-path[0], fit.scale*(wanted-wanted[0]), atol=1e-3)


if __name__ == '__main__':
    unittest.main()
