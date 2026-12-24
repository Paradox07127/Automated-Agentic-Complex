"""Where the package of a model is written."""
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest


import test_model_import as box
from agentic_complex_build.model_import import build, skeleton
from character_library import PackagePath


def rig():
    """box.base_rig() with toes, each at the front of its foot."""
    nodes, slots = box.base_rig()
    for side in skeleton.SIDES:
        slots[side+'Toes'] = len(nodes); nodes.append(dict(nodes[-1], index=len(nodes), parent=slots[side+'Foot'], path='c/Root/Bip001_'+side+'Toes', source_id=str(len(nodes)), position=[0., -.08, .1]))
    return nodes, slots


class ModelImportBuild(unittest.TestCase):
    def copy(self, stage, keys, entries=(), **clip):
        """(the Copy, its move_clips to call) of a base in `stage` whose clip `a` has the keys entry `keys`."""
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, box.ModelImport().model()); raw = box.ModelImport().clip([(slots['hips'], 'position', 1, [1., 1.1])])
        held = SimpleNamespace(path=stage, entries=set(entries), read=lambda name: raw)
        entry = {k: dict(file=k+'.json') for k in ('source', 'graph', 'presentation', 'actor_archive')}
        for name, doc in dict(native=dict(characters=[entry]), source={}, graph={}, presentation=dict(animation=dict(palette_contract=dict(file='palette.json'))), palette={}, rig=dict(nodes=nodes),
                              actor_archive=dict(rig=dict(file='rig.json'), clips=[dict(name='a', file='a.json', curve_count=1)]), a=dict(clip, keys=dict(file=keys))).items():
            (stage/(name+'.json')).write_text(json.dumps(doc), encoding='utf-8')
        work = build.Copy(SimpleNamespace(root=PackagePath(held, stage), overlay=stage, native_ref=dict(file='native.json')))
        soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]
        return work, lambda: build.move_clips(work, fit, soles, soles)

    def test_a_bases_reference_never_writes_outside_the_copy(self):
        with tempfile.TemporaryDirectory() as folder:
            stage, outside = Path(folder)/'stage', Path(folder)/'outside'; stage.mkdir(); outside.mkdir(); keys = (outside/'clip.oracle').as_posix()
            # The package reads an absolute name as the entry below its root.
            work, move = self.copy(stage, keys, [keys.lstrip('/')])
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):move()
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):work.write((outside/'doc.json').as_posix(), {})
            self.assertEqual(list(outside.iterdir()), [])

    def test_a_clip_moved_onto_a_model_no_longer_names_the_poses_of_the_base_body(self):
        with tempfile.TemporaryDirectory() as folder:
            stage = Path(folder); _, move = self.copy(stage, 'a.keys', ['a.keys'], oracle=dict(file='a.oracle'), samples=[dict(node_count=3)]); move()
            self.assertNotIn('oracle', json.loads((stage/'a.json').read_text(encoding='utf-8')))


if __name__ == '__main__':
    unittest.main()
