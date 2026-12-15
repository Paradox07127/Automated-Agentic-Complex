import unittest
from pathlib import Path
import validate

PENDING = Path(__file__).resolve().parent / 'examples' / 'pending'


def errors_of(path, session):
    return validate.check_lines(path.read_bytes(), validate.direction_of(path), session=session)


class UnitStateContractTests(unittest.TestCase):
    """unit_state: a dispatch_unit's floating unit arrived at its target or did its act there."""
    STATE = dict(v=1, type='unit_state', behavior_id='b-u1-1', phase='arrived', at_ms=1763700000000, point=[812.5, 344])

    def test_the_session_example_passes(self):
        self.assertEqual(errors_of(PENDING / 'avatar-to-companion-unit-state.ndjson', True), [])

    def test_invalid_examples_fail_on_their_rule(self):
        cases = {'a2c-unit-state-bad-phase': 'phase', 'a2c-unit-state-point-three-numbers': 'point',
                 'a2c-unit-state-negative-at-ms': 'at_ms', 'a2c-unit-state-extra-key': 'exactly',
                 'a2c-unit-state-without-capability': 'dispatch_unit'}
        for name, word in cases.items():
            with self.subTest(name):
                errors = errors_of(PENDING / 'invalid' / f'{name}.ndjson', False)
                self.assertTrue(errors and all(word in e for e in errors), errors)

    def test_a_unit_state_follows_the_contract(self):
        for phase in ('arrived', 'acted'):
            self.assertEqual(validate.check_message(dict(self.STATE, phase=phase), 'a2c'), [], phase)
        for patch in [dict(phase='returned'), dict(phase=None), dict(behavior_id=''), dict(behavior_id='b' * 65),
                      dict(at_ms=-1), dict(at_ms=1.5), dict(at_ms=True), dict(point=[1]), dict(point=[1, 'y']),
                      dict(point=[1, 2e6]), dict(point=None), dict(extra=1)]:
            with self.subTest(patch=patch):
                self.assertTrue(validate.check_message(dict(self.STATE, **patch), 'a2c'))
        for key in ('behavior_id', 'phase', 'at_ms', 'point'):
            with self.subTest(missing=key):
                self.assertTrue(validate.check_message({k: v for k, v in self.STATE.items() if k != key}, 'a2c'))

    def test_only_the_renderer_sends_it(self):
        self.assertTrue(validate.check_message(self.STATE, 'c2a'))


if __name__ == '__main__':
    unittest.main()
