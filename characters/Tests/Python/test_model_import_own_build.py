"""A whole character from a synthetic VRM and nothing else, read as the application reads it."""
import json
from pathlib import Path
import tempfile
import unittest

import test_model_import as box
from agentic_complex_build.model_import import formats, own_build, own_face
from character_library import Package
from motion import catalog
from motion.chooser import Pack

CARD = dict(name='Box', identity='', personality='', relationship='', knowledge=dict(knows='', does_not_know=''), tone_rules=[], catchphrases=[], do_dont=[], examples=[], post_history_instructions='')


class OwnBuildTest(unittest.TestCase):
    def built(self, edit=lambda doc: None):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); root = Path(folder.name)
        own_build.write(formats.read(box.write_vrm(root/'box.vrm', edit=edit)), 'box', 'Box', CARD, root/'box.acchar'); return Package(root/'box.acchar')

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

    def test_a_model_without_expressions_talks_with_a_closed_mouth(self):
        def bare(doc):
            del doc['extensions']['VRMC_vrm']['expressions']
            for mesh in doc['meshes']:
                for p in mesh['primitives']:p.pop('targets', None)
        package = self.built(bare); self.assertEqual(Pack(package.root).missing, set())
        self.assertEqual([p['weights'] for p in json.loads((package.root/'animation/original-face-controls.json').read_text(encoding='utf-8'))['poses'] if p['name'] in ['vowel_'+v for v in own_face.VOWELS]], [[]]*5)


if __name__ == '__main__':unittest.main()
