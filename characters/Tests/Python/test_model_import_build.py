"""Where the package of a model is written."""
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np

import test_model_import as box
from agentic_complex_build import keys_v2
from agentic_complex_build.model_import import build, kit, skeleton, switches
from agentic_complex_build.model_import.model import Switch
from character_library import PackagePath


def rig():
    """box.base_rig() with toes, each at the front of its foot."""
    nodes, slots = box.base_rig()
    for side in skeleton.SIDES:
        slots[side+'Toes'] = len(nodes); nodes.append(dict(nodes[-1], index=len(nodes), parent=slots[side+'Foot'], path='c/Root/Bip001_'+side+'Toes', source_id=str(len(nodes)), position=[0., -.08, .1]))
    return nodes, slots


RAW = box.ModelImport().clip([(rig()[1]['hips'], 'position', 1, [1., 1.1])])


class ModelImportBuild(unittest.TestCase):
    def copy(self, stage, keys, entries=(), raw=RAW, **clip):
        """(the Copy, its move_clips to call) of a base in `stage` whose clip `a` has the keys entry `keys` with the bytes `raw`."""
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, box.ModelImport().model())
        held = SimpleNamespace(path=stage, entries=set(entries), read=lambda name: raw)
        entry = {k: dict(file=k+'.json') for k in ('source', 'graph', 'presentation', 'actor_archive')}
        for name, doc in dict(native=entry, source={}, graph={}, presentation=dict(animation=dict(palette_contract=dict(file='palette.json'))), palette={}, rig=dict(nodes=nodes),
                              actor_archive=dict(rig=dict(file='rig.json'), clips=[dict(name='a', file='a.json', curve_count=1)]), a=dict(clip, keys=dict(file=keys))).items():
            (stage/(name+'.json')).write_text(json.dumps(doc), encoding='utf-8')
        work = build.Copy(SimpleNamespace(root=PackagePath(held, stage), overlay=stage, native_ref=dict(file='native.json')))
        soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]
        return work, lambda: build.move_clips(work, fit, soles, soles)

    def test_a_bases_reference_never_writes_outside_the_copy(self):
        with tempfile.TemporaryDirectory() as folder:
            stage, outside = Path(folder)/'stage', Path(folder)/'outside'; stage.mkdir(); outside.mkdir(); keys = (outside/'clip.keys').as_posix()
            # The package reads an absolute name as the entry below its root.
            work, move = self.copy(stage, keys, [keys.lstrip('/')])
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):move()
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):work.write((outside/'doc.json').as_posix(), {})
            self.assertEqual(list(outside.iterdir()), [])


    def test_a_switch_draws_what_it_hides_while_off_and_what_it_shows_while_on(self):
        model = box.ModelImport().model(); model.switches = [Switch('脱外套', [], [1]), Switch('照れ', [0], [])]; settings, conditions = switches.read(model)
        self.assertEqual([(s['name'], [v.get('hidden', False) for v in s['values']]) for s in settings], [('外套', [False, True]), ('照れ', [True, False])])
        self.assertEqual(conditions, {1: {settings[0]['id']: [0]}, 0: {settings[1]['id']: [1]}})

    def test_gold_cloth_that_the_file_leaves_dull_is_no_metal(self):
        material = box.ModelImport().model().materials[1]; gold = np.full((2, 2, 3), (200, 150, 90), np.float32)
        for shine, metal, smooth in ((None, 215, kit.METAL), (.05, 0, kit.PALE), (.45, 0, kit.METAL)):
            material.shine = shine; self.assertEqual(kit.surface(material, gold)[0, 0, [0, 3]].tolist(), [metal, smooth])


if __name__ == '__main__':
    unittest.main()
