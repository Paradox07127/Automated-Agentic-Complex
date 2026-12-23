"""The mocap service's token stays with its own origin."""
from pathlib import Path
import sys
import unittest
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from mocap.service import _MocapRedirect  # noqa: E402


class MocapClientSecurityTests(unittest.TestCase):
    def test_cross_origin_redirect_strips_authorization_and_same_origin_keeps_it(self):
        handler = _MocapRedirect()
        req = urllib.request.Request("https://a.example/v1/health", headers={"Authorization": "Bearer secret"})
        cross = handler.redirect_request(req, None, 302, "Found", {}, "https://b.example/v1/health")
        self.assertIsNone(cross.get_header("Authorization"))
        same = handler.redirect_request(req, None, 302, "Found", {}, "https://a.example/v2/health")
        self.assertEqual(same.get_header("Authorization"), "Bearer secret")


if __name__ == "__main__":
    unittest.main()
