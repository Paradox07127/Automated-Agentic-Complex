import json
import unittest

import validate

HELLO = dict(v=1, type='hello', role='companion', pid=777, protocol=1, capabilities=['render_live'])


def errors(light):
    lines = [HELLO, dict(v=1, type='set_render', req=1, light=light)]
    return validate.check_lines(''.join(json.dumps(m) + '\n' for m in lines).encode(), 'c2a', session=True)


class SetRenderLightTests(unittest.TestCase):
    def test_range_ends_are_valid(self):
        for light in [dict(yaw=-180, pitch=-60, strength=0.25), dict(yaw=180, pitch=60, strength=2), dict(yaw=97.5, pitch=-33, strength=1.35)]:
            self.assertEqual(errors(light), [], light)

    def test_values_past_the_ends_are_invalid(self):
        for light in [dict(yaw=180.5), dict(yaw=-181), dict(pitch=60.5), dict(pitch=-61), dict(strength=2.05), dict(strength=0.2),
                      dict(strength=True), dict(yaw='0')]:
            self.assertTrue(errors(light), light)


if __name__ == '__main__':
    unittest.main()
