import ast
import unittest
from pathlib import Path

import support  # noqa: F401

from infra.urls import api_url_problem, is_loopback

ROOT = Path(__file__).resolve().parents[1]


class ApiUrlTest(unittest.TestCase):
    def test_https_anywhere_and_http_to_this_machine(self):
        for url in ("https://api.example.com/v1", "http://127.0.0.1:8080/v1", "http://localhost/v1", "http://[::1]:1234",
                    "https://api.example.com/v1;params"):
            self.assertIsNone(api_url_problem(url), url)

    def test_malformed(self):
        for url in ("ftp://api.example.com", "https://", "https://user:pw@api.example.com", "https://u@api.example.com",
                    "https://api.example.com/v1?k=1", "https://api.example.com/v1#x", "api.example.com/v1", ""):
            self.assertEqual(api_url_problem(url), "malformed", url)

    def test_http_elsewhere_is_insecure(self):
        for url in ("http://api.example.com/v1", "http://10.0.0.2:8080", "http://127.0.0.2"):
            self.assertEqual(api_url_problem(url), "insecure", url)

    def test_is_loopback(self):
        self.assertTrue(is_loopback("http://[::1]:9/v1"))
        self.assertFalse(is_loopback("https://api.example.com"))

    def test_loopback_hosts_are_written_once(self):
        bad = []
        for path in sorted(ROOT.rglob("*.py")):
            if "tests" in path.relative_to(ROOT).parts or path == ROOT / "infra" / "urls.py":
                continue
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if isinstance(node, (ast.Tuple, ast.List, ast.Set)) and "::1" in {
                        e.value for e in node.elts if isinstance(e, ast.Constant)}:
                    bad.append(f"{path.relative_to(ROOT)}:{node.lineno}")
        self.assertEqual(bad, [], "use infra.urls.LOOPBACK_HOSTS")


if __name__ == "__main__":
    unittest.main()
