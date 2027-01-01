"""A whole character from a synthetic VRM and nothing else, read as the application reads it."""
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np

import test_model_import as box
from agentic_complex_build import import_vmd, mocap_retarget
from agentic_complex_build.model_import import formats, own_build
from agentic_complex_build.model_import.model import Switch
from api import character
from character_library import Package
from motion import catalog
from motion.chooser import Pack

CARD = dict(name='Box', identity='', personality='', relationship='', knowledge=dict(knows='', does_not_know=''), tone_rules=[], catchphrases=[], do_dont=[], examples=[], post_history_instructions='')


class OwnBuildTest(unittest.TestCase):
    def built(self, edit=lambda doc: None, switches=()):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); root = Path(folder.name)
        model = formats.read(box.write_vrm(root/'box.vrm', edit=edit)); model.switches = [*switches]; own_build.write(model, 'box', 'Box', CARD, root/'box.acchar'); return Package(root/'box.acchar')

    def test_a_model_makes_a_whole_character(self):
        package = self.built(); pack = Pack(package.root); pools = {(p['kind'], p['key']): list(p['clips']) for p in pack.pools()}; read = lambda name: json.loads((package.root/name).read_text(encoding='utf-8'))
        self.assertEqual((pack.missing, pack.excluded, pack.seat_use), (set(), set(), None)); self.assertEqual(pools['event', 'user.greet'], ['wave'])
        self.assertEqual({a['id'] for a, _ in catalog.playable(package.root)}, {'wave', *own_build.TALKS}); self.assertNotIn('base', package.document['origin'])
        # Without the three parts of a walk joined by hand the player makes its own; without a whole turn's yaw it slides around.
        walk, = read('interaction/directional-locomotion.json')['profiles']; self.assertEqual([len(walk[k]['travel']) for k in ('start', 'stop')], [round(walk[k]['length']*walk[k]['rate_hz'])+1 for k in ('start', 'stop')])
        clips = read('interaction/motion-metadata.json')['clips']; turns = {n: round(clips[n]['root_motion']['yaw'][-1], -1) for n in own_build.TURNS.values()}
        self.assertEqual(turns, dict(turn_left_90=-90, turn_left_180=-180, turn_right_90=90, turn_right_180=180))
        self.assertTrue(package.voice_enabled)
        # The players read these by name; without the depth the Windows one cannot show her, without a second colour no stage is drawn behind her dance.
        frame = read('graph/frame-graph.json'); self.assertLessEqual({'hdr', 'depth', 'camera-depth', 'motion', 'atlas-raw'}, {t['id'] for t in frame['targets']})
        self.assertEqual([c['target'] for p in frame['passes'] if p['id'] == 'pre-gbuffer' for c in p['colors']][1:], ['motion'])

    def test_dances_mocap_and_the_expression_list_find_her_face(self):
        def expressive(doc):
            preset = doc['extensions']['VRMC_vrm']['expressions']['preset']; preset.update({name: preset['lookLeft'] for name in ('aa', 'blinkLeft', 'blinkRight', 'happy')})
        package = self.built(expressive); shown = np.linspace(0, 1, 31); bake = lambda *names: import_vmd.face_clip(package, 'dance', [dict.fromkeys(names, shown)], dict(a='a', blink='blink', smile='face_happy', left='look_left'))
        # A dance without a face is no failure either.
        self.assertIsNone(bake()); self.assertEqual(bake('a', 'blink', 'smile', 'left')['mapped'], ['a', 'blink', 'left', 'smile'])
        with tempfile.TemporaryDirectory() as cache:live = mocap_retarget.MocapRetarget(package, Path(cache))
        for seen in (dict(gaze_x=-1.), dict(blink_l=1.), dict(vowel_a=1.), dict(happy=1.)):self.assertTrue(live._controls(seen), seen)
        self.assertEqual([e['name'] for e in character._expressions(package)], ['happym'])

    def test_a_model_all_of_glass_still_has_a_shadow_to_bind(self):
        def glass(doc):
            for material in doc['materials']:material.update(alphaMode='BLEND'); material['pbrMetallicRoughness']['baseColorFactor'] = [1, 1, 1, .5]
        package = self.built(glass); frame, source = (json.loads((package.root/n).read_text(encoding='utf-8')) for n in ('graph/frame-graph.json', 'source/manifest.json'))
        self.assertTrue(next(p['geometry'] for p in frame['passes'] if p['id'] == 'character-atlas'))
        # Nor a stream for the outline that glass has none of.
        self.assertEqual([a['file'] for d in source['draws'] for a in d['attributes'] if 'outward' in a['file']], [])

    def test_the_file_s_switches_show_and_hide_its_parts(self):
        package = self.built(switches=[Switch('coat off', [], [1]), Switch('mask', [0], [])]); read = lambda name: json.loads((package.root/name).read_text(encoding='utf-8'))
        table = read('interaction/mod-settings.json')['appearances']['default']; coat, mask = (s['id'] for s in table['settings']); self.assertEqual([s['default'] for s in table['settings']], [0, 0])
        blocks = {(d['mesh'], d['indices']['file'], d['index_count']) for d in read('source/manifest.json')['draws']}
        # The renderer turns the whole table down for a segment that is no draw's.
        self.assertLessEqual({(s['mesh'], s['indices'], s['count']) for s in table['segments']}, blocks)
        self.assertEqual({json.dumps(s['visible_when']) for s in table['segments']}, {json.dumps({coat: [0]}), json.dumps({mask: [1]})})

    def test_a_model_without_expressions_talks_with_a_closed_mouth(self):
        def bare(doc):
            del doc['extensions']['VRMC_vrm']['expressions']
            for mesh in doc['meshes']:
                for p in mesh['primitives']:p.pop('targets', None)
        package = self.built(bare); self.assertEqual(Pack(package.root).missing, set())
        self.assertEqual([p['weights'] for p in json.loads((package.root/'animation/original-face-controls.json').read_text(encoding='utf-8'))['poses'] if p['name'] in ['vowel_'+v for v in 'aiueo']], [[]]*5)


if __name__ == '__main__':unittest.main()
