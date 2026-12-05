import unittest

import support  # noqa: F401

from infra.urls import api_url_problem, is_loopback


class ApiUrlTest(unittest.TestCase):
    def test_https_anywhere_and_http_to_this_machine(self):
        for url in ("https://api.example.com/v1", "http://127.0.0.1:8080/v1", "http://localhost/v1", "http://[::1]:1234",
                    "https://api.example.com/v1;params"):
            self.assertIsNone(api_url_problem(url), url)

    def test_malformed(self):
        for url in ("ftp://api.example.com", "https://", "https://user:pw@api.example.com", "https://u@api.example.com",
                    "https://api.example.com/v1?k=1", "https://api.example.com/v1#x", "api.example.com/v1", ""):
            self.assertEqual(api_url_problem(url), "malformed", url)

    def test_http_to_the_local_network_as_the_shell_takes_it(self):
        for url in ("http://192.168.1.5:11434/v1", "http://10.0.0.2:8080", "http://127.0.0.2", "http://172.16.0.1",
                    "http://172.31.255.255", "http://100.64.0.1", "http://100.127.0.9", "http://gpu.local:8080/v1",
                    "http://GPU.local./v1"):
            self.assertIsNone(api_url_problem(url), url)

    def test_http_elsewhere_is_insecure(self):
        for url in ("http://api.example.com/v1", "http://172.15.0.1", "http://172.32.0.1", "http://100.128.0.1",
                    "http://192.169.0.1", "http://11.0.0.1", "http://256.168.1.1", "http://gpu.local.example.com",
                    "http://[fd00::1]:8080"):
            self.assertEqual(api_url_problem(url), "insecure", url)

    def test_is_loopback(self):
        self.assertTrue(is_loopback("http://[::1]:9/v1"))
        self.assertFalse(is_loopback("https://api.example.com"))


if __name__ == "__main__":
    unittest.main()
