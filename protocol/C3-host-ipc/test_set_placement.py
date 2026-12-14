import json
import unittest

import validate


def errors(**fields):
    return validate.check_lines((json.dumps(dict(v=1, type='set_placement', req=1, **fields)) + '\n').encode(), 'c2a', session=False)


class SetPlacementGroundTests(unittest.TestCase):
    def test_ground_alone_or_with_the_others_is_valid(self):
        for fields in [dict(ground=0), dict(ground=64.5), dict(ground=-48), dict(ground=100000), dict(scale=1.25, ground=12), dict(x=10.0, y=0.0, ground=3)]:
            self.assertEqual(errors(**fields), [], fields)

    def test_ground_must_be_a_number_within_the_coordinate_limit(self):
        for ground in [-100000.5, 100000.5, '64', True, None]:
            self.assertTrue(errors(ground=ground), ground)


if __name__ == '__main__':
    unittest.main()
