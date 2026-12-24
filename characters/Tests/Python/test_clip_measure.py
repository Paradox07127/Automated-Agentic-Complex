"""What a clip does with her body, on the box model's rig."""
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np

import test_model_import as box
from agentic_complex_build import clip_measure
from agentic_complex_build.import_vmd import encode_clip

RATE, FRAMES = 30, 31


class ClipMeasure(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup); self.root = Path(folder.name); self.nodes, self.slots = box.base_rig()
        self.height = {side: self.world(side+'Foot')[1] for side in ('left', 'right')}; self.clips, self.rows = [], {}
        self.write('actor/rig.json', dict(schema='metal-actor-rig-v1', nodes=self.nodes))
        self.write('animation/humanoid.json', dict(schema='endfield-humanoid-map/v1', bones={s: self.nodes[i]['path'] for s, i in self.slots.items()}))
        sole = lambda side, z: [dict(source_transform_id=self.nodes[self.slots[side+'Foot']]['source_id'], position=[0, -self.height[side], z], weight=1)]
        self.write('interaction/rig-profile.json', dict(frame=dict(up=[0, 1, 0], ground=0), legs={side[0].upper(): dict(heel_skin=sole(side, 0), toe_skin=sole(side, .1)) for side in ('left', 'right')}))

    def world(self, slot):
        i, at = self.slots[slot], np.zeros(3)
        while i >= 0:at = at+self.nodes[i]['position']; i = self.nodes[i]['parent']
        return at

    def write(self, name, doc):path = self.root/name; path.parent.mkdir(parents=True, exist_ok=True); path.write_text(json.dumps(doc), encoding='utf-8')

    def clip(self, name, **moves):
        """A 1 s clip that moves each bone of `moves` by its (3,) or (frames, 3) metres."""
        q, t = (np.tile(np.array([n[k] for n in self.nodes], float), (FRAMES, 1, 1)) for k in ('rotation', 'position'))
        for slot, by in moves.items():t[:, self.slots[slot]] += by
        meta, keys = encode_clip(dict(nodes=self.nodes), name, q, t, RATE, dict(kind='test')); (self.root/(name+'.keys')).write_bytes(keys)
        self.write(name+'.json', dict(meta, keys=dict(file=name+'.keys'))); self.clips.append(dict(name=name, file=name+'.json')); self.rows[name] = dict(stance_start='stand', stance_end='stand')
        self.write('actor/manifest.json', dict(rig=dict(file='actor/rig.json'), clips=self.clips)); self.write(clip_measure.METADATA, dict(clips=self.rows))

    def test_only_a_clip_that_keeps_her_standing_at_her_place_fits_the_half_body_view(self):
        along = np.linspace(0, 1, FRAMES)[:, None]; tall = self.world('head')[1]; hips = self.world('hips')[1]; middle = ((along > .3) & (along < .7)).astype(float)
        self.clip('nod', head=along*(0, -.05, 0)); self.clip('stride', hips=along*(0, 0, .6*tall)); self.clip('hop', hips=middle*(0, .35*tall, 0))
        self.clip('crouch', hips=middle*(0, -.5*hips, 0)); self.clip('seated', head=along*(0, .01, 0)); self.clip('pace', head=along*(0, .01, 0))
        self.rows['seated'].update(stance_start='sit'); self.write(clip_measure.METADATA, dict(clips=self.rows))
        self.write('interaction/locomotion.json', dict(clips=dict(walk_loop='pace'))); self.write(clip_measure.WALKS, dict(profiles=[]))
        self.assertEqual([c for c, fits in clip_measure.bust_marks(self.root).items() if fits], ['nod'])


if __name__ == '__main__':
    unittest.main()
