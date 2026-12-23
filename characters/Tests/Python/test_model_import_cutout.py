"""Materials of a user's model that are see-through or glow, and her skin's colour on every part."""
import unittest

import numpy as np

import test_model_import as vrm_box
from agentic_complex_build.model_import import kit, parts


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
                                  ('EyeWhite', 'mask', 'face'), ('HairBack', 'blend', 'hair'), ('Glasses', 'blend', 'glass'), ('Glasses', 'mask', 'cloth'), ('Glasses', 'opaque', 'cloth'), ('Veil', 'blend', 'glass')):
            self.assertEqual(self.named(self.model(), name, alpha, clear), {kind}, (name, alpha))

    def test_names_in_japanese_and_chinese(self):
        """The body's boxes, blue, under the names of MikuMikuDance models."""
        solid = picture(np.full((4, 4), 255))
        for name, kind in (('髪', 'hair'), ('目', 'eyes'), ('白目', 'face'), ('眉毛', 'brow'), ('手足', 'skin'), ('皮肤', 'skin'), ('口内', 'face'), ('トップス', 'cloth'), ('裙子', 'cloth')):
            self.assertEqual(self.named(self.model(), name, 'opaque', solid), {kind}, name)

    def test_a_see_through_part_keeps_its_own_colours(self):
        """A blue veil, of which a corner is solid red."""
        a = np.full((4, 4), 76); a[0, 0] = 255; m = self.model().materials[1]; m.alpha, m.color = 'blend', picture(a); m.color[0, 0, :3] = 255, 0, 0
        for kind, share in (('glass', 1), ('overlay', .9)):
            raw = np.frombuffer(kit.textures(m, kind, None, 1., 255.)['_BaseMap'].data, np.uint8)[:64].reshape(4, 4, 4)[::-1]; np.testing.assert_allclose(raw[1, 1], (*np.multiply((40, 60, 160), share), 76), atol=1)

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


if __name__ == '__main__':
    unittest.main()
