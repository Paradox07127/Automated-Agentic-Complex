"""Authored metadata only: a package prune keeps every clip a kept clip, a pool, an action row on by default or a structural
document leads to, and drops the rest with their entries."""
from pathlib import Path
import sys
import unittest

CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(CHARACTERS/'packaging'), str(CHARACTERS.parent/'agent/agentd')]
from agentic_complex_build.motion_import.prune import ARCHIVE, MAP, doomed_files, kept_clips, prune_documents


def clip(name, keys, **extra):
    return dict(schema='metal-actor-clip-v1', name=name, keys=dict(file=f'clips/{keys}.keys'), **extra)


NAMES = {'idle', 'overview', 'wave_start', 'wave_loop', 'wave_end', 'walk', 'derived', 'source', 'battle_start', 'battle_loop',
         'boss_idle', 'boss_tail', 'orphan'}
CLIP_DOCS = {**{n: clip(n, n) for n in NAMES},
             # A derived clip plays its source's keys; boss_tail shares boss_idle's.
             'derived': clip('derived', 'source', source_clip_name='source'), 'boss_tail': clip('boss_tail', 'boss_idle')}


def documents():
    return {
        ARCHIVE: {'clips': [dict(name=n, file=f'clips/{n}.json') for n in sorted(NAMES)]},
        MAP: {'clips': {'wave_start': {'next': 'wave_loop', 'exit': 'wave_end'}, 'wave_loop': {}, 'wave_end': {},
                        'battle_start': {'next': 'battle_loop'}, 'battle_loop': {}, 'orphan': {}},
              'events': {'click.head': {'pool': [{'clip': 'wave_start', 'weight': 1}, {'clip': 'derived', 'weight': 1}]}},
              'motion_library': {'orphan': {'reviewed': True, 'contexts': []}}},
        'animation/actions.json': {'actions': [
            dict(id='wave', clips=['wave_start'], required_clips=['wave_loop', 'wave_end']),
            dict(id='battle', clips=['battle_start'], required_clips=['battle_loop'], default_enabled=False)]},
        'animation/pose-families.json': {'bases': {'stand': 'idle'}, 'clips': {n: {'start': 'stand'} for n in sorted(NAMES)}},
        'interaction/locomotion.json': {'clips': {'walk_loop': 'walk'}},
        'interaction/shared-interactions.json': {'visibility_aliases': {'walk': 'overview', 'orphan': 'idle'}},
        'interaction/blend-times.json': {'clips': {'battle_loop': {'blend_in_s': .2}, 'wave_loop': {'blend_in_s': .2}}},
    }


class Prune(unittest.TestCase):
    def kept(self, docs=None):
        return kept_clips(NAMES, docs or documents(), CLIP_DOCS, 'idle')

    def test_a_clip_a_kept_clip_leads_to_by_next_or_exit_stays(self):
        self.assertLessEqual({'wave_start', 'wave_loop', 'wave_end'}, self.kept())
        self.assertNotIn('orphan', self.kept())

    def test_the_clips_of_a_default_off_action_row_go_with_the_row(self):
        kept = self.kept(); self.assertFalse({'battle_start', 'battle_loop'} & kept)
        docs = documents(); changed, removed = prune_documents(docs, NAMES - kept)
        self.assertEqual(removed, ['battle'])
        self.assertEqual([r['id'] for r in docs['animation/actions.json']['actions']], ['wave'])
        self.assertEqual(set(docs[MAP]['clips']), {'wave_start', 'wave_loop', 'wave_end'})
        self.assertEqual(set(docs['interaction/blend-times.json']['clips']), {'wave_loop'})
        self.assertEqual({c['name'] for c in docs[ARCHIVE]['clips']}, kept)
        self.assertIn('interaction/blend-times.json', changed)

    def test_a_default_off_row_with_a_drawn_clip_keeps_every_clip_it_names(self):
        docs = documents(); docs[MAP]['idle_tiers'] = [{'pool': [{'clip': 'battle_start'}]}]
        self.assertLessEqual({'battle_start', 'battle_loop'}, self.kept(docs))
        self.assertEqual(prune_documents(docs, NAMES - self.kept(docs))[1], [])

    def test_a_kept_derived_clip_keeps_its_source_and_the_keys_it_reads(self):
        kept = self.kept()
        self.assertIn('source', kept)
        doomed = doomed_files(CLIP_DOCS, kept, NAMES - kept)
        self.assertNotIn('clips/source.keys', doomed)
        self.assertIn('clips/orphan.keys', doomed)

    def test_keys_a_kept_clip_shares_stay_with_a_dropped_clip(self):
        docs = documents(); docs['animation/pose-families.json']['references'] = {'boss': 'boss_idle'}
        kept = self.kept(docs)
        self.assertEqual(('boss_idle' in kept, 'boss_tail' in kept), (True, False))
        self.assertNotIn('clips/boss_idle.keys', doomed_files(CLIP_DOCS, kept, NAMES - kept))

    def test_a_row_with_an_unavailable_reason_keeps_no_clip_and_goes_with_its_clips(self):
        docs = documents(); docs['animation/actions.json']['actions'].append(dict(id='ink', clips=['boss_tail'], unavailable_reason='超出桌面角色窗口'))
        kept = self.kept(docs); self.assertNotIn('boss_tail', kept)
        self.assertEqual(prune_documents(docs, NAMES - kept)[1], ['battle', 'ink'])

    def test_a_composite_binding_goes_with_its_owner_clip(self):
        docs = documents(); docs['interaction/composites.json'] = {'entities': [{'id': 'pot'}], 'bindings': [
            {'ownerClip': 'orphan', 'entity': 'pot', 'animation': 'pot_a'}, {'ownerClip': 'wave_start', 'entity': 'pot', 'animation': 'pot_b'}]}
        kept = self.kept(docs); self.assertNotIn('orphan', kept)
        prune_documents(docs, NAMES - kept)
        self.assertEqual([b['ownerClip'] for b in docs['interaction/composites.json']['bindings']], ['wave_start'])

    def test_the_visibility_alias_of_a_kept_clip_stays_and_a_dropped_clips_alias_goes(self):
        kept = self.kept()
        self.assertLessEqual({'walk', 'overview'}, kept)
        docs = documents(); prune_documents(docs, NAMES - kept)
        self.assertEqual(docs['interaction/shared-interactions.json']['visibility_aliases'], {'walk': 'overview'})


if __name__ == '__main__':
    unittest.main()
