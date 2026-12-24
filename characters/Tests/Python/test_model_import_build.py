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
    def test_a_bases_reference_never_writes_outside_the_copy(self):
        nodes, slots = rig(); fit = skeleton.Fit(nodes, slots, box.ModelImport().model()); raw = box.ModelImport().clip([(slots['hips'], 'position', 1, [1., 1.1])])
        with tempfile.TemporaryDirectory() as folder:
            stage, outside = Path(folder)/'stage', Path(folder)/'outside'; outside.mkdir(); keys = (outside/'clip.oracle').as_posix()
            # The package reads an absolute name as the entry below its root.
            stage.mkdir(); held = SimpleNamespace(path=stage, entries={keys.lstrip('/')}, read=lambda name: raw)
            entry = {k: dict(file=k+'.json') for k in ('source', 'graph', 'presentation', 'actor_archive')}
            for name, doc in dict(native=dict(characters=[entry]), source={}, graph={}, presentation=dict(animation=dict(palette_contract=dict(file='palette.json'))), palette={}, rig=dict(nodes=nodes),
                                  actor_archive=dict(rig=dict(file='rig.json'), clips=[dict(name='a', file='a.json', curve_count=1)]), a=dict(keys=dict(file=keys))).items():
                (stage/(name+'.json')).write_text(json.dumps(doc), encoding='utf-8')
            work = build.Copy(SimpleNamespace(root=PackagePath(held, stage), overlay=stage, native_ref=dict(file='native.json')))
            soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):build.move_clips(work, fit, soles, soles)
            with self.assertRaisesRegex(ValueError, '^unsupported_base:entry_name:'):work.write((outside/'doc.json').as_posix(), {})
            self.assertEqual(list(outside.iterdir()), [])

    def test_a_stop_measured_on_the_base_is_measured_again_on_the_model(self):
        stop = dict(clip='halt', length=1., contacts=[]); measured = dict(rate_hz=60, travel=[0., .1])
        walk = dict(id='walk', travel=[0., 1.], rate_hz=30)
        self.assertEqual(build.unmeasured(dict(walk, steps=[0., .5], stop=dict(stop, **measured), stops=[dict(stop, foot='L', **measured)])), dict(walk, stop=stop, stops=[dict(stop, foot='L')]))
        given = dict(walk, stop=dict(stop, **measured))
        self.assertEqual(build.unmeasured(given), given, 'the travel the game gives stays')


if __name__ == '__main__':
    unittest.main()
