"""What a clip does with her body, on the box model's rig: the half-body view it fits and how far a walk's stop carries her."""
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

    def clip(self, name, seconds=1, **moves):
        """A clip that moves each bone of `moves` by its (3,) or (frames, 3) metres."""
        q, t = (np.tile(np.array([n[k] for n in self.nodes], float), (FRAMES, 1, 1)) for k in ('rotation', 'position'))
        for slot, by in moves.items():t[:, self.slots[slot]] += by
        meta, keys = encode_clip(dict(nodes=self.nodes), name, q, t, RATE/seconds, dict(kind='test')); (self.root/(name+'.keys')).write_bytes(keys)
        self.write(name+'.json', dict(meta, keys=dict(file=name+'.keys'))); self.clips.append(dict(name=name, file=name+'.json')); self.rows[name] = dict(stance_start='stand', stance_end='stand')
        self.write('actor/manifest.json', dict(rig=dict(file='actor/rig.json'), clips=self.clips)); self.write(clip_measure.METADATA, dict(clips=self.rows))

    def test_only_a_clip_that_keeps_her_standing_at_her_place_fits_the_half_body_view(self):
        along = np.linspace(0, 1, FRAMES)[:, None]; tall = self.world('head')[1]; hips = self.world('hips')[1]; middle = ((along > .3) & (along < .7)).astype(float)
        self.clip('nod', head=along*(0, -.05, 0)); self.clip('stride', hips=along*(0, 0, .6*tall)); self.clip('hop', hips=middle*(0, .35*tall, 0))
        self.clip('crouch', hips=middle*(0, -.5*hips, 0)); self.clip('seated', head=along*(0, .01, 0)); self.clip('pace', head=along*(0, .01, 0))
        self.rows['seated'].update(stance_start='sit'); self.write(clip_measure.METADATA, dict(clips=self.rows))
        self.write('interaction/locomotion.json', dict(clips=dict(walk_loop='pace'))); self.write(clip_measure.WALKS, dict(profiles=[]))
        self.assertEqual([c for c, fits in clip_measure.bust_marks(self.root).items() if fits], ['nod'])

    def test_an_added_clip_is_measured_all_along_and_a_long_deep_bow_does_not_fit(self):
        moment = np.zeros((FRAMES, 3)); moment[15] = 0, -.7*self.world('hips')[1], 0
        self.clip('dip', seconds=30, hips=moment); self.clip('bow', head=(0, -.45*self.world('head')[1], 0)); self.clip('nod', head=(0, -.05, 0))
        body = clip_measure.Body(self.root); fits = lambda added: [c for c, row in self.rows.items() if clip_measure.fits_bust(body, c, row, added)]
        self.assertEqual((fits(True), fits(False)), (['nod'], ['dip', 'bow', 'nod']))

    def test_a_stop_carries_her_as_far_as_her_planted_foot_slides_back_and_one_on_a_raised_foot_is_left_out(self):
        along = np.linspace(0, 1, FRAMES)[:, None]; self.clip('loop', rightFoot=(0, .2, 0))
        self.clip('halt', leftFoot=along*(0, 0, -.12), rightFoot=(0, .2, 0)); self.clip('halt_r', rightFoot=along*(0, 0, -.12), leftFoot=(0, .2, 0))
        contacts = lambda side: {side: [[0, 1]]}
        walk = dict(id='w', clip='loop', rate_hz=RATE, direction=[0, 0, 1], stops=[dict(foot='L', phase=0, clip='halt', length=1, contacts=contacts('L')),
                                                                                    dict(foot='R', phase=.5, clip='halt_r', length=1, contacts=contacts('R'))])
        [measured] = clip_measure.stops(body := clip_measure.Body(self.root), dict(profiles=[walk]))['profiles']; [stop] = measured['stops']
        self.assertEqual((stop['foot'], measured['steps'], len(stop['travel']), stop['rate_hz']), ('L', [0, .5], FRAMES, RATE)); self.assertAlmostEqual(stop['travel'][-1], .12, 5)
        given = dict(measured, stops=[dict(stop, travel=[0, .3])])
        self.assertEqual(clip_measure.stops(body, dict(profiles=[given])), dict(profiles=[given]))
        self.assertEqual(clip_measure.stops(body, dict(profiles=[given]), anew=True), dict(profiles=[measured]))
        still, moving = (dict(id='w', clip='loop', rate_hz=RATE, direction=[0, 0, 1], stop_phase=0, stop=dict(clip=clip, length=1, contacts=contacts('L'), travel=[0, 1])) for clip in ('loop', 'halt'))
        [still, moving] = clip_measure.stops(body, dict(profiles=[still, moving]), anew=True)['profiles']
        self.assertNotIn('stop', still); self.assertAlmostEqual(moving['stop']['travel'][-1], .12, 5)


if __name__ == '__main__':
    unittest.main()
