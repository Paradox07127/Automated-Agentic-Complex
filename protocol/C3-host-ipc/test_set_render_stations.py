import json
import unittest

import validate


def errors(caps=("render_live", "stations"), **groups):
    hello = dict(v=1, type="hello", role="companion", pid=1, protocol=1, capabilities=list(caps))
    lines = [hello, dict(v=1, type="set_render", req=1, **groups)]
    return validate.check_lines("".join(json.dumps(m) + "\n" for m in lines).encode(), "c2a", session=True)


class SetRenderStationsTests(unittest.TestCase):
    def test_each_field_at_its_range_ends_is_valid(self):
        for stations in [dict(motion=True), dict(motion=False, amount=0, speed=0.25, follow=0), dict(amount=2, speed=2, follow=1), {}]:
            self.assertEqual(errors(stations=stations), [], stations)

    def test_out_of_range_or_of_another_type_is_refused(self):
        for stations in [dict(amount=-0.05), dict(amount=2.05), dict(speed=0.2), dict(speed=2.5), dict(follow=1.05), dict(follow=-1),
                         dict(motion=1), dict(motion="true"), dict(amount="1"), dict(blend=0.5)]:
            self.assertTrue(errors(stations=stations), stations)
        self.assertTrue(errors(stations=True))

    def test_the_group_needs_stations_in_the_hello(self):
        self.assertTrue(errors(caps=("render_live",), stations=dict(motion=True)))
        self.assertEqual(errors(caps=("render_live",), light=dict(strength=1)), [])


if __name__ == "__main__":
    unittest.main()
