import json
import unittest

import validate


def errors(**fields):
    return validate.check_lines((json.dumps(dict(v=1, type='station', req=1, **fields)) + '\n').encode(), 'c2a', session=False)


class StationTests(unittest.TestCase):
    def test_a_station_with_or_without_camera_and_skip_is_valid(self):
        for fields in [dict(station='hall'), dict(station='greet', camera='counter'), dict(station='0-a', skip=True),
                       dict(station='a' * 48, camera='b' * 48, skip=False)]:
            self.assertEqual(errors(**fields), [], fields)

    def test_ids_keep_the_display_stage_id_form(self):
        for value in ['', '-hall', 'Hall', 'table_5', 'a' * 49, 5, None]:
            self.assertTrue(errors(station=value), value)
            self.assertTrue(errors(station='hall', camera=value), value)

    def test_skip_is_a_boolean(self):
        for skip in [1, 'true', None]:
            self.assertTrue(errors(station='hall', skip=skip), skip)


if __name__ == '__main__':
    unittest.main()
