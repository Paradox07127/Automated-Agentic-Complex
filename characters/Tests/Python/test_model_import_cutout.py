"""Materials of a user's model that are see-through or glow, and her skin's colour on every part."""
from types import SimpleNamespace
import unittest

import numpy as np

import test_model_import as vrm_box
from agentic_complex_build.model_import import cutout, kit, parts, pmx


def picture(alpha, rgb=(40, 60, 160)):
    out = np.full((*np.shape(alpha), 4), 255, np.uint8); out[..., :3] = rgb; out[..., 3] = alpha; return out


class ModelCutout(unittest.TestCase):
    def model(self):return vrm_box.ModelImport().model()

    def named(self, model, name, alpha, pixels):
        """The kinds of the body, its material so named."""
        m = model.materials[1]; m.name, m.alpha, m.color = name, alpha, pixels
        return {parts.KINDS[k] for k in parts.decide(model)[1].kinds}

    def test_a_materials_name_comes_before_how_it_is_seen_through(self):
        clear = picture(np.tile((0, 255), (4, 2)))
        for name, alpha, kind in (('FaceEyelash', 'blend', 'overlay'), ('FaceEyelash', 'mask', 'brow'), ('Face_Blush', 'blend', 'overlay'), ('EyeHighlight', 'blend', 'overlay'), ('EyeIris', 'blend', 'eyes'),
                                  ('EyeWhite', 'mask', 'face'), ('HairBack', 'blend', 'hair'), ('Glasses', 'blend', 'glass'), ('Glasses', 'mask', 'cloth'), ('Glasses', 'opaque', 'cloth'), ('Veil', 'blend', 'glass'),
                                  ('目影', 'blend', 'overlay'), ('发影', 'blend', 'overlay'), ('EyeWhiteShadow', 'blend', 'overlay'), ('尾', 'blend', 'hair')):
            self.assertEqual(self.named(self.model(), name, alpha, clear), {kind}, (name, alpha))
        # Hair is cut out by its alpha, which would leave nothing of a tail that is thin all over.
        self.assertEqual(self.named(self.model(), 'Tail', 'blend', picture(np.full((4, 4), 102))), {'glass'})

    def test_names_in_japanese_and_chinese(self):
        """The body's boxes, blue, under the names of MikuMikuDance models."""
        solid = picture(np.full((4, 4), 255))
        for name, kind in (('髪', 'hair'), ('目', 'eyes'), ('白目', 'face'), ('眉毛', 'brow'), ('手足', 'skin'), ('皮肤', 'skin'), ('口内', 'face'), ('トップス', 'cloth'), ('裙子', 'cloth'),
                           ('发', 'hair'), ('鬓', 'hair'), ('双马尾', 'hair'), ('发饰', 'cloth'), ('目白', 'face')):
            self.assertEqual(self.named(self.model(), name, 'opaque', solid), {kind}, name)
        # Clothes in the colour of skin.
        for name in ('左袖', '腿环', '高领', 'Cloth1', 'Metal_Gold', 'Necklace'):self.assertEqual(self.named(self.model(), name, 'opaque', picture(np.full((4, 4), 255), vrm_box.SKIN)), {'cloth'}, name)
        # A body as pale as her face.
        model = self.model(); model.materials[0].color = picture(np.full((4, 4), 255), (243, 221, 219)); self.assertEqual(self.named(model, 'Body', 'opaque', picture(np.full((4, 4), 255), (245, 229, 226))), {'skin'})

    def test_the_palest_piece_of_a_body_is_no_cloth(self):
        """Most of the material is plainly skin; an arm of it is as pale as her face."""
        model = self.model(); face, body = model.materials[:2]; face.color = picture(np.full((4, 4), 255), (254, 233, 224)); body.name = 'Body2'; body.color = picture(np.full((4, 4), 255), vrm_box.SKIN); body.color[2, 2, :3] = 254, 238, 232
        at = np.arange(len(model.meshes[1].uvs)); model.meshes[1].uvs = np.repeat(np.where(at < 8, .6, .1)[:, None], 2, 1); self.assertEqual({parts.KINDS[k] for k in parts.decide(model)[1].kinds}, {'skin'})
        # So it is on her head, before her face in the file.
        head = model.meshes[1]; head.joints[:] = model.humanoid['head']; head.weights[:] = 1, 0, 0, 0; model.meshes.reverse(); self.assertEqual({parts.KINDS[k] for k in parts.decide(model)[0].kinds}, {'skin'})
        # A white collar on it stays cloth.
        model = self.model(); model.materials[0].color, model.materials[1] = face.color, body; body.color[2, 2, :3] = 250, 250, 252; model.meshes[1].uvs = np.repeat(np.where(at < 8, .6, .1)[:, None], 2, 1)
        self.assertEqual({parts.KINDS[k] for k in parts.decide(model)[1].kinds}, {'skin', 'cloth'})

    def test_what_shows_of_a_surface_tells_a_layer_from_one_with_holes(self):
        """Rows of alpha on a square: soft strokes with much empty about them, lace, strands with soft tips, and plain cloth."""
        square = np.array([[0, 0], [1, 0], [0, 1], [1, 1]], float), np.array([[0, 1, 2], [2, 1, 3]])
        for name, rows, kind in (('strokes', [0]*32+[90]*7+[255], 'blend'), ('lace', [0]*20+[90]*2+[255]*18, 'mask'), ('strands', [90]*6+[255]*34, 'mask'), ('cloth', [255]*40, 'opaque')):
            self.assertEqual(pmx.seen_through(SimpleNamespace(color=picture(np.tile(np.array(rows)[:, None], (1, 40)))), *square), kind, name)

    def test_a_see_through_part_keeps_its_own_colours(self):
        """A blue veil, of which a corner is solid red."""
        a = np.full((4, 4), 76); a[0, 0] = 255; m = self.model().materials[1]; m.alpha, m.color = 'blend', picture(a); m.color[0, 0, :3] = 255, 0, 0
        for kind, share in (('glass', 1), ('overlay', .9)):
            raw = np.frombuffer(kit.textures(m, kind, None, 1., 255.)['_BaseMap'].data, np.uint8)[:64].reshape(4, 4, 4)[::-1]; np.testing.assert_allclose(raw[1, 1], (*np.multiply((40, 60, 160), share), 76), atol=1)

    def test_plain_cloths_lent_other_masks_keep_their_own(self):
        m = self.model().materials[1]; m.color, made, masks = None, {}, [np.full((8, 8), a, np.float32) for a in (40, 200)]
        raw = [kit.textures(m, 'cloth', None, 1., 255., made=made, toned=True, lent=True, mask=a)['_BaseMap'].data[3] for a in masks]; self.assertEqual(raw, [40, 200])

    def test_a_see_through_part_shines_as_its_file_says(self):
        """Ink and gauze that a file makes dull reflect nothing, or the lent gauze's sheen would colour them; a lens, and what a file says nothing of, do."""
        m = self.model().materials[1]; m.alpha, m.color = 'blend', picture(np.full((4, 4), 76))
        for shine, gloss, coat in ((0., [0, 0, 255, kit.DARK], 0), (.55, [0, 255, 255, 235], 255), (None, [0, 255, 255, 235], 255)):
            m.shine = shine; made = kit.textures(m, 'glass', None, 1., 255.)
            self.assertEqual([np.frombuffer(made[slot].data, np.uint8)[:4].tolist() for slot in ('_MetallicGlossMap', '_ClearCoatMask')], [gloss, [coat]*4], shine)

    def test_a_see_through_part_gives_no_light_where_it_is_clear(self):
        """The empty part of a card would show as a white patch on what is behind her."""
        a = np.full((4, 4), 76); a[0] = 0; m = self.model().materials[1]; m.alpha, m.color = 'blend', picture(a)
        for shine, gloss, coat in ((None, [0, 255, 255, 235], 255), (0., [0, 0, 255, kit.DARK], 0)):
            m.shine = shine; made = kit.textures(m, 'glass', None, 1., 255.)
            for slot, clear, seen in (('_BaseMap', [0]*4, [40, 60, 160, 76]), ('_MetallicGlossMap', [255, 0, 255, kit.DARK], gloss), ('_ClearCoatMask', [0]*4, [coat]*4)):
                raw = np.frombuffer(made[slot].data, np.uint8)[:made[slot].mips[0]['size']].reshape(made[slot].height, -1, 4)[::-1]
                np.testing.assert_allclose((raw[0, 0], raw[-1, -1]), (clear, seen), atol=1, err_msg=f'{slot} {shine}')

    def test_only_lamps_glow(self):
        def kinds(light, glow, small=False, skin=False):
            model = self.model(); m = model.materials[1]; m.emission, m.emission_factor = light, np.array(glow, float); body = model.meshes[1]
            if skin:m.color = picture(np.full((4, 4), 255), vrm_box.SKIN)
            if small:body.positions = body.positions.mean(0)+.03*(body.positions-body.positions.mean(0))
            return {parts.KINDS[k] for k in parts.decide(model)[1].kinds}
        spot = np.zeros((4, 4, 4), np.uint8); spot[2, 2] = 255
        self.assertEqual(kinds(None, (1, 1, 1)), {'cloth'}); self.assertEqual(kinds(None, (0, 1, .2), small=True), {'emit'})
        self.assertEqual(kinds(None, (1, 1, 1), small=True, skin=True), {'skin'}); self.assertEqual(kinds(picture(np.full((4, 4), 255), vrm_box.SKIN), (1, 1, 1), skin=True), {'skin'})
        model = self.model(); m = model.materials[1]; m.emission, m.emission_factor = spot, np.ones(3); at = np.arange(len(model.meshes[1].uvs))
        # One box of the eleven lies on the lit texel.
        model.meshes[1].uvs = np.repeat(np.where(at < 8, .6, .1)[:, None], 2, 1); self.assertEqual({parts.KINDS[k] for k in parts.decide(model)[1].kinds}, {'emit'})

    def test_a_pale_face_and_body_keep_one_skin(self):
        for face, body in (((245, 221, 219), (245, 218, 214)), ((254, 229, 227), (253, 227, 225)), ((250, 233, 220), (249, 230, 216))):
            model = self.model()
            for m, rgb in zip(model.materials, (face, body)):m.color = picture(np.full((4, 4), 255), rgb)
            made = {p.kind: np.frombuffer(p.textures['_BaseMap'].data, np.uint8)[:3].astype(int) for p in vrm_box.painted(model, parts.decide(model))}
            self.assertLess(abs(made['face']-made['skin']*kit.SKIN/kit.BODY-(np.array(face)-body)).max(), 4, face); np.testing.assert_allclose(made['face'], kit.SKIN, atol=3)

    def test_every_draw_of_hair_with_holes_is_cut(self):
        """The game's hair takes a mask that does not cut it: what it left lay black between the strands."""
        state = dict(stencil=dict(stencilOp=dict(comp=8)), fields=dict(stencilReadMask=255., stencilRef=0., zTest=3.)); stages = 'ForwardLit', 'PreGBuffer', 'CharacterOutline'
        draws = [dict(mesh='a:new/hair', indices=dict(file='drawn'), material='hair', pass_name=stage, queue=2450, resources=[dict(names=['_HairBrowMask'])], native_state=state) for stage in stages]
        work = SimpleNamespace(source=dict(draws=draws), graph=dict(passes=[dict(id='frame', draws=[0, 1, 2])], sampler_overrides={}, frame_inputs=dict(visible_draws=[0, 1, 2], state_overrides=[], overrides=[])), put=lambda raw, entry, like=None: dict(file=entry))
        color = picture(np.tile((0, 255), (8, 4))); cutout.write(work, SimpleNamespace(materials=[SimpleNamespace(name='hair', alpha='blend', color=color, factor=np.ones(4), cutoff=.5)]), [(kit.Part('h', 'hair', 0), 'a:new/hair', 'drawn')])
        self.assertEqual(['cutout' in d for d in work.source['draws']], [True]*3)

    def test_the_package_lists_no_draw_that_its_frame_leaves_out(self):
        """The host refuses a mesh with a draw in the manifest that no pass has. The base's brow has a second material, its face's."""
        def draw(mesh, block, material, stage, queue=2000):return dict(mesh=mesh, indices=dict(file=block), material=material, pass_name=stage, queue=queue, resources=[])
        both = [(m, stage) for m in ('face', 'brow') for stage in ('ForwardLit', 'PreGBuffer', 'CharacterOutline')]
        draws = [draw('brow', m, m, stage) for m, stage in both]+[draw('new/brow', 'drawn', m, stage) for m, stage in both]
        draws += [draw('new/overlay', 'blush', 'overlay', stage, 3000) for stage in ('ForwardLit', 'CharacterOutline')]+[draw('new/face', 'head', 'face', 'ForwardLit')]
        graph = dict(passes=[dict(id='frame', draws=list(range(len(draws)))), dict(id='shadow', geometry=[draw('new/brow', 'drawn', m, 'ShadowCaster') for m in ('face', 'brow')])], sampler_overrides={},
                     frame_inputs=dict(visible_draws=list(range(len(draws))), state_overrides=[dict(draw_index=len(draws)-1)], overrides=[]))
        work = SimpleNamespace(source=dict(draws=draws), graph=graph); model = SimpleNamespace(materials=[SimpleNamespace(alpha='opaque')])
        cutout.write(work, model, [(kit.Part('b', 'brow', 0), 'new/brow', 'drawn'), (kit.Part('o', 'overlay', 0), 'new/overlay', 'blush')])
        left = work.source['draws']; self.assertEqual(sorted(graph['passes'][0]['draws']), list(range(len(left))))
        self.assertEqual([(d['mesh'], d['material'], d['pass_name']) for d in left if d['mesh'] != 'brow'],
                         [('new/brow', 'brow', stage) for _, stage in both[3:]]+[('new/overlay', 'overlay', 'ForwardLit'), ('new/face', 'face', 'ForwardLit')])
        self.assertEqual([g['material'] for g in graph['passes'][1]['geometry']], ['brow']); self.assertEqual([left[o['draw_index']]['mesh'] for o in graph['frame_inputs']['state_overrides']], ['new/face'])

    def test_a_base_with_only_solid_cloth_draws_what_is_see_through(self):
        """Its own program does, once told that the surface is not solid: drawn after what is solid, nearer than it, mixed with what is behind."""
        def draw(mesh, material, stage, queue=2000):
            state = dict(fields=dict(zTest=3., culling=0.), blend=dict(rtBlend0=dict.fromkeys(('srcBlend', 'srcBlendAlpha'), 1.) | dict.fromkeys(('destBlend', 'destBlendAlpha'), 0.)))
            return dict(mesh=mesh, indices=dict(file='drawn'), material=material, pass_name=stage, queue=queue, native_state=state, resources=[dict(names=['UnityPerMaterial'], file='block')])
        cloth = 'S_actor_box_cloth_01'; stages = 'ForwardLit', 'PreGBuffer', 'CharacterOutline'; base = [draw(cloth, 'M_cloth', stage) for stage in stages]
        self.assertEqual([kit.borrowed(dict(draws=base)).get(k) for k in ('glass', 'overlay', 'emit')], [(cloth, True)]*2+[None])
        gauze = kit.borrowed(dict(draws=base+[draw('S_actor_box_cloth_02', 'M_gauze', 'ForwardLit', 3000)])); self.assertEqual((gauze['glass'], gauze['cloth']), (('S_actor_box_cloth_02', True), (cloth, True)))
        for kind, casts in (('glass', 1), ('overlay', 0)):
            draws = [draw('S_actor_box_face_01', 'M_face', 'ForwardLit'), *(draw('a:new/'+cloth, 'M_cloth', stage) for stage in stages)]; files = dict(block=np.zeros(84, np.float32).tobytes())
            target = dict(phase='forward', colors=['hdr', 'motion'], depth='depth')
            graph = dict(passes=[dict(target, draws=[0, 1, 3], reads=['shadow', 'white'], texture_bindings={'draw:1:image': 'shadow', 'draw:0:image': 'white'}, sampler_overrides={}), dict(target, draws=[], reads=['white']),
                                 dict(target, colors=['hdr'], draws=[], reads=[]), dict(id='shadow', geometry=[draw('a:new/'+cloth, 'M_cloth', 'ShadowCaster')])],
                         sampler_overrides={}, frame_inputs=dict(visible_draws=[0, 1], state_overrides=[dict(draw_index=n, native_state=draws[n]['native_state']) for n in (0, 1)], overrides=[dict(draw_index=1, resource=dict(names=['UnityPerMaterial'], file='block'))]))
            def put(raw, entry, like=None):files[entry] = raw; return dict(file=entry)
            work = SimpleNamespace(source=dict(draws=draws), graph=graph, put=put, read_blob=lambda r: files[r['file']])
            cutout.write(work, SimpleNamespace(materials=[SimpleNamespace(alpha='blend')]), [(kit.Part('g', kind, 0), 'a:new/'+cloth, 'drawn')])
            face, layer = work.source['draws']; solid, clear, shadows, casters = graph['passes']; frame = graph['frame_inputs']
            self.assertEqual((layer['pass_name'], solid['draws'], clear['draws'], shadows['draws'], len(casters['geometry'])), ('ForwardLit', [0], [1], [], casts), kind)
            self.assertEqual((solid['texture_bindings'], clear['texture_bindings'], sorted(clear['reads'])), ({'draw:0:image': 'white'}, {'draw:1:image': 'shadow'}, ['shadow', 'white']))
            # A frame's own state and constants win over the draw's.
            for r in (layer['resources'][0], frame['overrides'][0]['resource']):self.assertEqual(np.flatnonzero(np.frombuffer(files[r['file']], np.float32)).tolist(), [cutout.PREMULTIPLIED//4, cutout.SEE_THROUGH_SURFACE//4])
            late = frame['state_overrides'][1]['native_state']; self.assertEqual((late['fields']['zTest'], late['blend']['rtBlend0']), (cutout.NEARER, dict(srcBlend=1., srcBlendAlpha=1., destBlend=10., destBlendAlpha=10.)))
            self.assertEqual((face['native_state']['fields']['zTest'], frame['state_overrides'][0]['native_state']['fields']['zTest'], files['block'].count(b'\0')), (3., 3., 336))

if __name__ == '__main__':
    unittest.main()
