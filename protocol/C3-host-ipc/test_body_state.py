import unittest
from pathlib import Path
import validate

EXAMPLES = Path(__file__).resolve().parent / 'examples'


def errors_of(path, session):
    return validate.check_lines(path.read_bytes(), validate.direction_of(path), session=session)


class BodyStateContractTests(unittest.TestCase):
    TOP = dict(window_id=7, generation=2, sit=True, climb=False, why=None)
    EDGE = dict(window_id=7, generation=2, side='left', reach=False, why='edge_closed')
    WALK = dict(left_pt=40, right_pt=1470.5, free_left=120, free_right=0)
    STATE = dict(v=1, type='body_state', rev=3, at_ms=1763700000000, holder=None, blocks=[],
                 places=dict(floor_seat=True, window_tops=[TOP], edges=[EDGE], walk=WALK))
    ACTION = dict(v=1, type='body_action', at_ms=1763700000000, kind='walk', phase='started', behavior_id=None,
                  window_id=None, reason=None, from_x=200, to_x=420.5)
    RECEIPT = dict(v=1, type='behavior_receipt', behavior_id='b-1', phase='rejected', reason='busy', at_ms=1,
                   turn_generation=0)

    def test_invalid_examples_fail_on_their_rule(self):
        cases = {'a2c-body-state-missing-rev': 'rev', 'a2c-body-state-unknown-holder': 'holder',
                 'a2c-body-state-places-without-walk': 'walk', 'a2c-body-action-unknown-phase': 'phase',
                 'a2c-behavior-receipt-empty-detail': 'detail'}
        for name, word in cases.items():
            with self.subTest(name):
                errors = errors_of(EXAMPLES / 'invalid' / f'{name}.ndjson', False)
                self.assertTrue(errors and all(word in e for e in errors), errors)

    def test_a_body_state_follows_the_contract(self):
        self.assertEqual(validate.check_message(self.STATE, 'a2c'), [])
        for holder in (None, 'agent', 'local', 'user', 'drag', 'pose', 'give_way', 'seat', 'window_seat', 'edge', 'walk',
                       'turn'):
            self.assertEqual(validate.check_message(dict(self.STATE, holder=holder), 'a2c'), [], holder)
        blocks = ['local_holds', 'body_locked:pose', 'body_locked:give_way', 'user_plays', 'framing_fixed',
                  'framing_locked', 'dragging']
        self.assertEqual(validate.check_message(dict(self.STATE, holder='drag', blocks=blocks), 'a2c'), [])
        empty = dict(self.STATE['places'], window_tops=[], edges=[])
        self.assertEqual(validate.check_message(dict(self.STATE, places=empty), 'a2c'), [])
        places = self.STATE['places']
        for patch in [dict(rev=-1), dict(rev=1.5), dict(at_ms='1'), dict(holder='nobody'), dict(blocks=['tired']),
                      dict(blocks='dragging'), dict(places=dict(places, floor_seat=1)),
                      dict(places=dict(places, window_tops=[dict(self.TOP, sit='yes')])),
                      dict(places=dict(places, window_tops=[dict(self.TOP, why='')])),
                      dict(places=dict(places, window_tops=[{k: v for k, v in self.TOP.items() if k != 'climb'}])),
                      dict(places=dict(places, edges=[dict(self.EDGE, side='top')])),
                      dict(places=dict(places, edges=[dict(self.EDGE, generation=None)])),
                      dict(places=dict(places, walk=dict(self.WALK, free_left='9'))),
                      dict(places=dict(places, extra=1)), dict(extra=1)]:
            with self.subTest(patch=patch):
                self.assertTrue(validate.check_message(dict(self.STATE, **patch), 'a2c'))
        for key in ('rev', 'at_ms', 'holder', 'blocks', 'places'):
            with self.subTest(missing=key):
                self.assertTrue(validate.check_message({k: v for k, v in self.STATE.items() if k != key}, 'a2c'))

    def test_a_body_state_may_carry_her_facing(self):
        for yaw in (0, -135.5, 90):
            self.assertEqual(validate.check_message(dict(self.STATE, facing_yaw=yaw), 'a2c'), [], yaw)
        for yaw in ('90', True, None):
            self.assertTrue(validate.check_message(dict(self.STATE, facing_yaw=yaw), 'a2c'), yaw)

    def test_a_body_action_follows_the_contract(self):
        self.assertEqual(validate.check_message(self.ACTION, 'a2c'), [])
        for kind in ('seat', 'window_seat', 'climb', 'edge_hold', 'walk', 'walk_back', 'give_way', 'give_way_stand',
                     'peek', 'turn', 'auto_facing'):
            for phase in ('started', 'ended', 'refused'):
                self.assertEqual(validate.check_message(dict(self.ACTION, kind=kind, phase=phase), 'a2c'), [])
        named = dict(self.ACTION, behavior_id='b-1763700000-4', window_id=7, reason='no_room', from_x=None, to_x=None)
        self.assertEqual(validate.check_message(named, 'a2c'), [])
        for patch in [dict(kind='fly'), dict(phase='running'), dict(behavior_id=''), dict(behavior_id='a' * 65),
                      dict(window_id='7'), dict(reason=''), dict(from_x='1'), dict(to_x=True), dict(at_ms=-1),
                      dict(extra=1)]:
            with self.subTest(patch=patch):
                self.assertTrue(validate.check_message(dict(self.ACTION, **patch), 'a2c'))
        for key in ('at_ms', 'kind', 'phase', 'behavior_id', 'window_id', 'reason', 'from_x', 'to_x'):
            with self.subTest(missing=key):
                self.assertTrue(validate.check_message({k: v for k, v in self.ACTION.items() if k != key}, 'a2c'))

    def test_a_receipt_may_name_a_detail(self):
        self.assertEqual(validate.check_message(dict(self.RECEIPT, detail='local_holds'), 'a2c'), [])
        blocked = dict(self.RECEIPT, phase='blocked', reason='no_room', detail='out_of_reach')
        self.assertEqual(validate.check_message(blocked, 'a2c'), [])
        for detail in ('', None, 3):
            self.assertTrue(validate.check_message(dict(self.RECEIPT, detail=detail), 'a2c'), detail)

    def test_only_the_renderer_sends_them(self):
        self.assertTrue(validate.check_message(self.STATE, 'c2a'))
        self.assertTrue(validate.check_message(self.ACTION, 'c2a'))


if __name__ == '__main__':
    unittest.main()
