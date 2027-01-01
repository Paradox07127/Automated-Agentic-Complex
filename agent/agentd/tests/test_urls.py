import unittest

import support  # noqa: F401

from infra.urls import api_url_problem, same_origin


class ApiUrlTest(unittest.TestCase):
    def test_a_key_goes_only_over_https_or_to_this_machine_and_the_local_network(self):
        for problem, urls in (
                (None, ("https://api.example.com/v1", "http://127.0.0.1:8080/v1", "http://localhost/v1", "http://[::1]:1234",
                        "http://192.168.1.5:11434/v1", "http://172.31.255.255", "http://100.64.0.1", "http://gpu.local:8080/v1",
                        "http://nas:11434/v1", "http://nas.lan", "http://nas.home.arpa", "http://host.docker.internal:11434",
                        "http://gpu.tail1234.ts.net:11434/v1", "http://[fd12::5]:11434/v1", "http://[fe80::1]:11434")),
                ("malformed", ("ftp://api.example.com", "https://user:pw@api.example.com", "https://@api.example.com", "https://api.example.com/v1?k=1",
                               "api.example.com/v1", "", "https://[api/v1", "https://api.example.com:99999", "https://api.example com")),
                ("insecure", ("http://api.example.com/v1", "http://172.32.0.1", "http://100.128.0.1", "http://256.168.1.1",
                              "http://gpu.local.example.com", "http://[2001:db8::1]:11434", "http://134744072", "http://0x08080808"))):
            for url in urls:
                with self.subTest(url=url):
                    self.assertEqual(api_url_problem(url), problem)

    def test_a_saved_key_goes_only_to_the_address_it_was_saved_for(self):
        for same, a, b in ((True, "https://api.example.com/v1", "https://API.example.com:443/v2"), (True, "", None),
                           (False, "http://nas:80", "http://nas:0"), (False, "nas", "gpu"), (False, "http://nas", "https://nas"),
                           (False, "", "nas"), (False, "https://[api", "https://[api")):
            with self.subTest(a=a, b=b):
                self.assertIs(same_origin(a, b), same)
