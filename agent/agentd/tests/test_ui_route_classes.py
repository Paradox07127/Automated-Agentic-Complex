from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from route_registry import REGISTRY  # noqa: E402


class UIRouteClassesTest(unittest.TestCase):
    def test_token_only_routes_are_closed_to_every_surface_and_reset_needs_native_confirm(self):
        for r in REGISTRY:
            if r.tokens in (("hook_token",), ("integration_token",)):
                with self.subTest(method=r.method, path=r.path):
                    self.assertEqual((r.ui_class, r.surfaces), (r.tokens[0].replace("_token", "_only"), ()))
        [reset] = [r for r in REGISTRY if (r.method, r.path) == ("POST", "/reset")]
        self.assertEqual(reset.ui_class, "confirm_native")


if __name__ == "__main__":
    unittest.main()
