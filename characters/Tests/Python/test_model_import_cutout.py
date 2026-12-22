"""Materials of a user's model that are cut out, lie over others or glow, and her skin's colour on every part."""
import dataclasses
from pathlib import Path
import struct
import types
import unittest
from unittest import mock

import numpy as np

import test_model_import as vrm_box
from agentic_complex_build import texture_mips
from agentic_complex_build.model_import import build, cutout, images, kit, parts, skeleton
import vulkan_outfit


def picture(alpha, rgb=(40, 60, 160)):
    out = np.full((*np.shape(alpha), 4), 255, np.uint8); out[..., :3] = rgb; out[..., 3] = alpha; return out


def draw(mesh, block, name, queue=2000, equal=False, slots=('_BaseMap',), threshold=0., material='cloth'):
    """A draw of the game's; its outlines leave out what the hair's stencil bit covers."""
    outline = name == 'CharacterOutline'; stencil = dict(stencilOp=dict(comp=6. if outline else 8., fail=0., zFail=0.) | {'pass': 0.})
    return dict(mesh=mesh, material=material, indices=dict(file=block), pass_name=name, queue=queue,
                native_state=dict(fields=dict(zTest=3 if equal else 4, stencilReadMask=16. if outline else 255., stencilRef=16. if outline else 0.), stencil=stencil),
                resources=[dict(names=[s], file=block+s, texture=dict(name=s)) for s in slots]+[dict(names=['UnityPerMaterial'], file=struct.pack('<10f', *[0]*9, threshold))])


def package(draws, shadows=()):
    """A package copy of these draws, all in one pass; a constant block's file is its bytes."""
    stored = {}
    def put(raw, name, like=None):stored[key := f'{name}#{len(stored)}'] = raw; return dict(file=key)
    return types.SimpleNamespace(source=dict(draws=draws), graph=dict(passes=[dict(draws=list(range(len(draws)))), dict(geometry=list(shadows))],
                                                                         frame_inputs=dict(state_overrides=[dict(draw_index=i, native_state=d['native_state']) for i, d in enumerate(draws)])), put=put, stored=stored,
                                 read_blob=lambda r: r['file'] if isinstance(r['file'], bytes) else stored[r['file']])


class ModelCutout(unittest.TestCase):
    def model(self, **options):return vrm_box.ModelImport().model(**options)

    def named(self, model, name, alpha, pixels):
        """The kinds of the body, its material so named."""
        m = model.materials[1]; m.name, m.alpha, m.color = name, alpha, pixels
        return {parts.KINDS[k] for k in parts.decide(model)[1].kinds}

    def test_a_materials_name_comes_before_how_it_is_seen_through(self):
        clear = picture(np.tile((0, 255), (4, 2)))
        for name, alpha, kind in (('FaceEyelash', 'blend', 'overlay'), ('FaceEyelash', 'mask', 'brow'), ('Face_Blush', 'blend', 'overlay'), ('EyeHighlight', 'blend', 'overlay'), ('EyeIris', 'blend', 'eyes'),
                                  ('EyeWhite', 'mask', 'face'), ('HairBack', 'blend', 'hair'), ('Glasses', 'blend', 'glass'), ('Glasses', 'mask', 'cloth'), ('Glasses', 'opaque', 'cloth'), ('Veil', 'blend', 'glass')):
            self.assertEqual(self.named(self.model(), name, alpha, clear), {kind}, (name, alpha))

    def test_a_name_counts_by_its_whole_words(self):
        solid = picture(np.full((4, 4), 255))
        for name, kind in (('Chair', 'cloth'), ('Brown_Leather', 'cloth'), ('Splash', 'cloth'), ('Eyelet', 'cloth'), ('HAIR_01', 'hair'), ('fronthair.002', 'hair'), ('Eyelashes', 'brow'), ('eyeL', 'eyes'), ('口袋', 'cloth'), ('眼镜', 'cloth')):
            self.assertEqual(self.named(self.model(), name, 'opaque', solid), {kind}, name)

    def test_a_realistic_materials_name_tells_skin(self):
        for name, head, kind in (('Body_skin', False, 'skin'), ('BodySkin.001', False, 'skin'), ('Face', True, 'face'), ('FaceSkin', True, 'face'), ('Surface', True, 'cloth'), ('Skin_Jacket_cloth', False, 'skin'), ('Jacket', False, 'cloth')):
            model = self.model(); model.materials[1].toon = False
            if head:model.meshes[1].joints[:] = model.humanoid['head']
            self.assertEqual(self.named(model, name, 'opaque', picture(np.full((4, 4), 255))), {kind}, name)

    def test_names_in_japanese_and_chinese(self):
        """The body's boxes, blue, under the names of MikuMikuDance models."""
        solid = picture(np.full((4, 4), 255))
        for name, kind in (('髪', 'hair'), ('目', 'eyes'), ('白目', 'face'), ('眉毛', 'brow'), ('手足', 'skin'), ('皮肤', 'skin'), ('口内', 'face'), ('トップス', 'cloth'), ('裙子', 'cloth')):
            self.assertEqual(self.named(self.model(), name, 'opaque', solid), {kind}, name)

    def test_a_nameless_see_through_layer_on_the_face_is_no_glass(self):
        model = self.model(); face, body = model.meshes[0], model.meshes[1]; front = face.positions[:8]; model.materials[1].alpha = 'blend'; body.joints[:] = model.humanoid['head']
        body.positions = np.resize(front, body.positions.shape)+(0, 0, .001); body.morphs = {}
        self.assertEqual({parts.KINDS[k] for k in parts.decide(model)[1].kinds}, {'overlay'})
        # A lens stands off the face.
        body.positions = body.positions+(0, 0, .03); self.assertEqual({parts.KINDS[k] for k in parts.decide(model)[1].kinds}, {'glass'})

    def test_a_mask_that_cuts_nothing_is_drawn_solid(self):
        model = self.model(); m = model.materials[1]; m.alpha, m.cutoff = 'mask', .5; m.color = picture(np.full((4, 4), 128)); self.assertIsNone(cutout.alpha(m))
        self.assertIn('cloth', {p.kind for p in kit.parts(model, parts.decide(model))})
        m.color[0, 0, 3] = 127; self.assertIsNotNone(cutout.alpha(m)); self.assertIn('cut', {p.kind for p in kit.parts(model, parts.decide(model))})

    def test_a_plain_colour_under_the_cutoff_is_not_drawn(self):
        model = self.model(); m = model.materials[1]; m.color, m.alpha, m.cutoff = None, 'mask', .5; m.factor = np.array([.2, .3, .6, .6])
        self.assertEqual({p.kind for p in kit.parts(model, parts.decide(model)) if p.material == 1}, {'cloth'})
        m.factor[3] = .3; self.assertEqual([d.mesh for d in parts.decide(model)], [0])
        model.meshes = [model.meshes[1]]
        with self.assertRaisesRegex(ValueError, '^unsupported_model:no_mesh$'):parts.decide(model)

    def test_a_plain_see_through_colour_cuts_what_cannot_be_see_through(self):
        def made(name, clear):
            model = self.model(); m = model.materials[1]; m.name, m.alpha, m.color, m.factor = name, 'blend', None, np.array([.5, .4, .3, clear])
            return {p.kind: p.textures for p in kit.parts(model, parts.decide(model)) if p.material == 1}
        # Wholly clear, it is not drawn.
        self.assertEqual(made('HairBack', 0.), {}); self.assertEqual(made('Veil', 0.), {})
        def mask(clear):return np.frombuffer(made('HairBack', clear)['hair']['_HairBrowMask'].data, np.uint8)[:64]
        self.assertLess(mask(.3).max(), cutout.HALF); self.assertGreaterEqual(mask(.6).min(), cutout.HALF); self.assertEqual(set(made('Veil', .3)), {'glass'})

    def test_a_masked_draw_tests_the_stencil_of_each_side_it_tests(self):
        native = draw('m', '0', 'CharacterOutline')['native_state']; unequal = native['stencil']['stencilOp']; always = dict(unequal, comp=8.)
        def sides(front, back):return dict(native, stencilMode='separate', stencil=dict(stencilOp=always, stencilOpFront=front, stencilOpBack=back))
        for back in (unequal, always):
            made = cutout.testable(sides(unequal, back)); self.assertEqual(made['fields']['stencilRef'], 0)
            self.assertEqual([made['stencil'][k]['comp'] for k in ('stencilOp', 'stencilOpFront', 'stencilOpBack')], [8, 3, 3 if back is unequal else 8])
        plain = sides(always, dict(unequal, comp=3.)); self.assertEqual(cutout.testable(plain), plain)
        # One reference cannot serve a side that tests for unequal and one that tests the stencil as it is.
        for state in (sides(unequal, dict(unequal, comp=3.)), dict(native, stencilMode='other')):
            with self.assertRaisesRegex(ValueError, '^unsupported_model:stencil$'):cutout.testable(state)

    def test_a_head_mesh_that_no_expression_moves_is_no_expression_mesh(self):
        for at, kind in ((np.arange(0), 'cloth'), (np.arange(3), 'face')):
            model = self.model(); model.materials[1].toon = False; body = model.meshes[1]; body.joints[:] = model.humanoid['head']; body.morphs = {'0': (at, np.full((len(at), 3), .01))}
            self.assertEqual(self.named(model, 'Surface', 'opaque', picture(np.full((4, 4), 255), vrm_box.SKIN)), {kind}, len(at))

    def test_a_see_through_part_keeps_its_own_colours(self):
        """A blue veil, of which a corner is solid red."""
        a = np.full((4, 4), 76); a[0, 0] = 255; m = self.model().materials[1]; m.alpha, m.color = 'blend', picture(a); m.color[0, 0, :3] = 255, 0, 0
        for kind, share in (('glass', 1), ('overlay', .9)):
            raw = np.frombuffer(kit.textures(m, kind, None, 1., 255.)['_BaseMap'].data, np.uint8)[:64].reshape(4, 4, 4)[::-1]; np.testing.assert_allclose(raw[1, 1], (*np.multiply((40, 60, 160), share), 76), atol=1)

    def test_a_colour_and_its_factor_multiply_as_light(self):
        m = self.model().materials[1]; m.color = picture(np.full((4, 4), 255), (20, 128, 255)); m.factor = np.array([.1, .5, .5, 1]); m.emission, m.emission_factor = m.color, m.factor[:3]
        for made in (parts.base_color(m), parts.shone(m)):np.testing.assert_allclose(made[0, 0], 255*parts.srgb(parts.linear(np.array([20, 128, 255])/255)*m.factor[:3]), atol=.01)

    def test_the_games_threshold_cuts_what_the_models_cut(self):
        a = np.arange(256)
        for cutoff in (.05, .333, .5, .9, 1.):
            m = self.model().materials[1]; m.alpha, m.cutoff, m.color = 'mask', cutoff, picture(a[None]); mine = cutout.alpha(m)[0]
            np.testing.assert_array_equal(mine >= cutout.HALF, a/255 >= cutoff); self.assertTrue((np.diff(mine.astype(int)) >= 0).all())
            for threshold in (.177, .4, .5):
                least = cutout.threshold(package([]), draw('m', 'b', 'PreGBuffer', threshold=threshold)); np.testing.assert_array_equal(cutout.moved(mine, cutout.HALF, least)/255 >= np.float32(threshold), a/255 >= cutoff)

        self.assertEqual(cutout.threshold(package([]), draw('m', 'b', 'PreGBuffer', threshold=1.)), 255)

    def test_thin_lines_stay_whole_from_afar(self):
        kept = np.zeros((64, 64), bool); kept[:, 20:22] = True; kept[:, 40:60] = True; kept[:, 49:51] = False
        # Every fourth texel is what the nearest-texel mask shows at a quarter of its size.
        wide = cutout.thickened(kept); self.assertTrue(all(wide[:, k::4][:, :8].any(1).all() for k in range(4))); self.assertFalse(wide[:, 49:51].any())
        blob = kit.texture(np.repeat(np.where(kept, 255., 0)[..., None], 4, -1), False, 3)
        for mip in blob.mips[1:4]:
            level = np.frombuffer(blob.data[mip['offset']:mip['offset']+mip['size']], np.uint8).reshape(mip['height'], mip['width'], 4); self.assertGreaterEqual((level[..., 3] >= cutout.HALF).mean(), kept.mean()-.04, mip)

    def test_a_smaller_level_keeps_as_much_as_the_first(self):
        def last(alpha):return np.frombuffer(kit.texture(picture(alpha), True, 3).data, np.uint8)[-4:][3]
        self.assertEqual(last(np.full((2, 2), 100)), 100)
        # One bright texel among nine dark ones: a level is as near to it as rounding lets it be.
        level = np.array([[[200.], [90], [89.9], [89.8]]]); self.assertEqual([int((np.rint(cutout.covered(level, 0, share)) >= cutout.HALF).sum()) for share in (0, .1, .25, .8, 1)], [1, 0, 1, 4, 1])

    def test_a_brow_leaves_out_the_other_piece_of_the_mesh_it_borrows(self):
        rows = [draw(mesh, block, p, material=m) for mesh, blocks in (('m', '01'), ('outfit:model/m', 'xx')) for block, m in zip(blocks, ('M_face', 'M_brow')) for p in ('PreGBuffer', 'ForwardLit')]
        work = self.write('brow', rows, (None,), rows[4::2], 'x'); self.assertEqual(work.graph['passes'][0]['draws'], [0, 1, 2, 3, 6, 7]); self.assertEqual([g['material'] for g in work.graph['passes'][1]['geometry']], ['M_brow'])

    def write(self, kind, draws, masks, shadows=(), block=None):
        """cutout.write over parts of one kind that share a mesh, part k drawn from index file str(k)."""
        model = self.model(); base = model.materials[1]; work = package(draws, shadows); model.materials = []
        for k, mask in enumerate(masks):model.materials.append(parts.replace(base, alpha='opaque' if mask is None else 'mask', color=picture(np.zeros((4, 4)) if mask is None else mask)))
        if kind == 'cut':
            for d in draws:
                for r in d['resources']:
                    if r['names'] != ['_BaseMap']:continue
                    raw, lies = images.stored([picture(np.zeros((4, 4)) if (m := masks[int(d['indices']['file'])]) is None else m)[::-1]], True, True); work.stored[r['file']] = raw; r['texture'] = dict(r['texture'], **lies)
        cutout.write(work, model, [(kit.Part(kind+str(k), kind, k), 'outfit:model/m', block or str(k)) for k in range(len(masks))]); return work

    def test_each_part_of_a_shared_mesh_gets_its_own_mask(self):
        left, right = (np.where(np.arange(8)[None] < 4, a, 255-a)*np.ones((8, 1), int) for a in (0, 255)); mesh = 'outfit:model/m'
        def draws(clipped, slots=()):return [d for k in range(3) for d in (draw(mesh, str(k), 'PreGBuffer', cutout.CLIPPED if clipped else 2000, slots=('_BaseMap', *slots), threshold=.5),
                                                                          draw(mesh, str(k), 'ForwardLit', equal=True), draw(mesh, str(k), 'CharacterOutline', slots=('_BaseMap', *slots)), draw('other', str(k), 'ForwardLit'))]
        def cut(work):return [(d['indices']['file'], d['pass_name']) for d in work.source['draws'] if 'cutout' in d]
        work = self.write('skin', draws(False), (left, right, None)); passes = ('PreGBuffer', 'ForwardLit', 'CharacterOutline')
        self.assertEqual(cut(work), [(k, p) for k in '01' for p in passes])
        for d, frame in zip(work.source['draws'], work.graph['frame_inputs']['state_overrides']):
            if 'cutout' not in d:continue
            # Beside a mask the renderers test the stencil only for equal, greater or always.
            for state in (d['native_state'], frame['native_state']):
                test = state['stencil']['stencilOp']['comp'], state['fields']['stencilRef'], state['fields']['stencilReadMask']; self.assertEqual(test, (3, 0, 16) if d['pass_name'] == 'CharacterOutline' else (8, 0, 255))
            c = d['cutout']; mask = np.frombuffer(work.stored[c['file']], np.uint8).reshape(8, 8, 4)[..., c['channel']]/255 >= c['threshold']; np.testing.assert_array_equal(mask, (left, right)[int(d['indices']['file'])] > 0)
        # Cloth that clips itself leaves its outline to cut; hair cuts both by its own mask.
        self.assertEqual(cut(self.write('cut', draws(True), (left, None, None))), [('0', 'CharacterOutline')])
        # Its colour is stored compressed, its alpha about the game's own threshold.
        hole = np.where(np.arange(96)[None] < 50, 100, 156)*np.ones((96, 1), int); work = self.write('cut', [draw(mesh, '0', 'PreGBuffer', cutout.CLIPPED, threshold=.177), draw(mesh, '0', 'CharacterOutline')], (hole,))
        for d in work.source['draws']:
            (r, _), kept = d['resources'], hole[::-1] >= cutout.HALF; self.assertEqual(r['texture']['rd_format_name'], 'BC7_SRGB_BLOCK'); raw = work.stored[r['file']]
            blocks = np.array([texture_mips.bc7_decode(raw[k:k+16]) for k in range(0, len(raw), 16)], np.uint8).reshape(24, 24, 4, 4, 4).transpose(0, 2, 1, 3, 4).reshape(96, 96, 4); np.testing.assert_array_equal(blocks[..., 3]/255 >= .177, kept)
        self.assertEqual(cut(self.write('hair', draws(False, ('_HairBrowMask',)), (left, None, None))), [])

    def test_the_windows_table_tests_the_stencil_as_the_masked_draw_does(self):
        native = draw('m', '0', 'CharacterOutline')['native_state']; state = dict(front_func=6, back_func=6, stencil_ref=16, stencil_read_mask=16); states = [dict(state, front_func=8), state]
        self.assertEqual([vulkan_outfit.tested(states, k, cutout.testable(native)) for k in (1, 1, 0)], [2, 2, 0]); self.assertEqual(states[2:], [dict(state, front_func=3, back_func=3, stencil_ref=0)])
        self.assertEqual(vulkan_outfit.tested(states, 1, native), 1)
        # The state the frame gives a draw counts, not the one its manifest holds.
        source = vulkan_outfit.E['DrawKind']['source']; states = [dict(state)]; table = types.SimpleNamespace(header=None, text=str, texture=lambda r: 0, t=dict(
            draws=[dict(kind=source, source_draw=0, mesh='m', depth_stencil_state=0)], passes=[dict(name='p', first_draw=0, draw_count=1)], depth_stencil_states=states))
        plain = draw('m', '0', 'ForwardLit')['native_state']; graph = dict(passes=[dict(id='p', draws=[0])], frame_inputs=dict(state_overrides=[dict(draw_index=0, native_state=cutout.testable(native))]))
        with mock.patch.multiple(vulkan_outfit, Table=lambda *a: table, actors=lambda *a: None, write_table=lambda header, t: t):
            made = vulkan_outfit.extend(b'', dict(draws=[dict(mesh='m', native_state=plain, cutout={})]), graph, None, None, None, None, None)
        self.assertEqual(states[made['draws'][0]['depth_stencil_state']], dict(state, front_func=3, back_func=3, stencil_ref=0))

    def test_the_back_of_a_sheet_has_no_outline(self):
        """Both sides are drawn at one depth, so the back's outline would lie over the front."""
        model = self.model(); model.materials[1].two_sided = True; body = model.meshes[1]; nodes, slots = vrm_box.base_rig(); fit = skeleton.Fit(nodes, slots, model)
        part = kit.Part('body', 'cloth', 1); part.pieces.append((1, np.ones(len(body.triangles), bool), np.arange(len(body.triangles)) < 2)); bound = {1: (fit.carriers()[body.joints], body.weights)}
        mesh, _, front = build.part_mesh(part, model, fit, bound, False, build.smooth_normals(model)); indices = np.array(mesh.submeshes[0], '<u2'); self.assertEqual((front, len(indices)), (len(body.triangles), 3*len(body.triangles)+6))
        work = package([dict(draw('outfit:model/m', 'i', n), index_count=len(indices), index_component_bytes=2) for n in ('ForwardLit', 'CharacterOutline')]); work.stored['i'] = indices.tobytes()
        build.outline(work, [(part, 'outfit:model/m', 'i')], [front]); lit, line = work.source['draws']
        self.assertEqual((lit['index_count'], lit['indices']['file'], line['index_count']), (len(indices), 'i', 3*front)); self.assertEqual(work.read_blob(line['indices']), indices[:3*front].tobytes())

    def test_see_through_layers_lie_in_order_and_draw_only_their_colour(self):
        model = self.model(); body = model.meshes[1]; start = body.positions.copy(); first = parts.replace(model.materials[1], name='Blush', alpha='blend', order=5); model.materials[1] = first
        model.materials.append(parts.replace(first, order=2)); model.meshes.append(parts.replace(body, material=len(model.materials)-1)); made = kit.parts(model, parts.decide(model))
        self.assertEqual([p.material for p in made if p.kind == 'overlay'], [len(model.materials)-1, 1]); self.assertEqual([p.kind for p in made[:2]], ['overlay']*2)
        np.testing.assert_allclose(((model.meshes[2].positions-start)*body.normals).sum(1), cutout.LIFT, atol=1e-9); np.testing.assert_allclose(((body.positions-start)*body.normals).sum(1), 2*cutout.LIFT, atol=1e-9)
        mesh = 'outfit:model/m'; work = self.write('overlay', [draw(mesh, '0', p) for p in ('PreGBuffer', 'ForwardLit', 'CharacterOutline')]+[draw(mesh, '1', 'CharacterOutline')], (np.zeros((4, 4)),), [draw(mesh, k, '') for k in '01'])
        self.assertEqual(work.graph['passes'][0]['draws'], [1, 3]); self.assertEqual([g['indices']['file'] for g in work.graph['passes'][1]['geometry']], ['1'])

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
            made = {p.kind: np.frombuffer(p.textures['_BaseMap'].data, np.uint8)[:3].astype(int) for p in kit.parts(model, parts.decide(model))}
            self.assertLess(abs(made['face']-made['skin']*kit.SKIN/kit.BODY-(np.array(face)-body)).max(), 4, face); np.testing.assert_allclose(made['face'], kit.SKIN, atol=3)

    def test_a_body_named_skin_is_as_pale_as_her_face_and_white_painted_on_it_is_cloth(self):
        model = self.model(); model.materials[0].name, model.materials[1].name = 'Face', 'Body_Skin'
        for m in model.materials[:2]:m.color = picture(np.full((4, 4), 255), (255, 240, 235))
        made = {p.kind: np.frombuffer(p.textures['_BaseMap'].data, np.uint8)[:3].astype(int) for p in kit.parts(model, parts.decide(model))}
        np.testing.assert_allclose(made['face'], made['skin']*kit.SKIN/kit.BODY, atol=4)
        # So is one named for the face that is not on it, wherever it lies in the file.
        model.materials[1].name = 'Face_Skin'; model.meshes.reverse(); self.assertEqual({parts.KINDS[k] for k in parts.decide(model)[0].kinds}, {'skin'}); model.meshes.reverse()
        self.assertEqual(self.named(model, 'Body_Skin', 'opaque', picture(np.full((4, 4), 255), (252, 252, 250))), {'cloth'})

    def test_a_pale_layer_on_her_face_is_not_her_skins_paleness(self):
        model = self.model(); model.materials[0].name, model.materials[0].color = 'Face', picture(np.full((4, 4), 255), (250, 215, 195)); blush = dataclasses.replace(model.materials[0], name='Face_Blush', alpha='blend', color=picture(np.full((4, 4), 128), (255, 247, 244)))
        model.materials.append(blush); model.meshes.append(dataclasses.replace(model.meshes[0], material=len(model.materials)-1))
        self.assertEqual(self.named(model, 'Body_Skin', 'opaque', picture(np.full((4, 4), 255), (255, 247, 244))), {'cloth'})

    def test_a_highlight_alone_about_her_eyes_does_not_hide_her_skin(self):
        model = self.model(); model.materials[0].name, model.materials[1].name = 'Face', 'Body_Skin'
        for m, rgb in zip(model.materials, ((255, 252, 246), (243, 204, 185))):m.color = picture(np.full((4, 4), 255), rgb)
        np.testing.assert_allclose(kit.levels(model, model.materials, parts.decide(model))[0], (243, 204, 185), atol=1)

    def test_her_skin_is_measured_about_her_eyes_its_highlights_too(self):
        # Texels: her skin, a highlight on it, the fur of her tail, which is as large as the rest.
        colors = np.array([(255, 228, 211), (255, 246, 238), (190, 150, 120)], np.uint8); corners = np.array([[0, 0, 0], [.02, 0, 0], [0, .02, 0]])
        def mesh(at, texels):
            n = len(at); return types.SimpleNamespace(material=0, positions=np.concatenate([corners+p for p in at]), triangles=np.arange(3*n).reshape(-1, 3), uvs=np.repeat([[(x+.5)/3, .5] for x in texels], 3, 0))
        face = mesh([(.02*k, 1.5, 0) for k in range(-2, 2)]+[(0, .5+.02*k, -.3) for k in range(8)], [0, 0, 0, 1]+[2]*8); eyes = mesh([(-.03, 1.5, 0), (.03, 1.5, 0)], [1, 1])
        model = types.SimpleNamespace(meshes=[face, eyes]); material = types.SimpleNamespace(color=np.dstack([colors[None], np.full((1, 3), 255, np.uint8)]), factor=np.ones(4), cutoff=.5, alpha='opaque')
        rows = [types.SimpleNamespace(mesh=i, kinds=np.full(len(m.triangles), parts.KINDS.index(kind))) for i, (m, kind) in enumerate(((face, 'face'), (eyes, 'eyes')))]
        skin, pale, _ = kit.levels(model, [material], rows); np.testing.assert_allclose(skin, colors[0], atol=1)
        self.assertEqual(parts.skin_likeness(colors[1].astype(float), pale), 1)


if __name__ == '__main__':
    unittest.main()
