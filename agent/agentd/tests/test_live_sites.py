"""What a web search tells the model of a collaboration (live/sites.py): only https results the user has not excluded, masked as a chat's are."""
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support  # noqa: F401
from brain.egress import EgressPolicy
from live import sites
from live.desktop import Refused


def results(rows, blacklist=None, egress=None):
    with patch("live.sites.search_backend", return_value="service"), \
            patch("live.sites.search", return_value=[{"snippet": "说明", **row} for row in rows]):
        return sites.results(None, "写信", blacklist, egress or EgressPolicy())


class SitesTest(unittest.TestCase):
    def test_an_excluded_site_or_title_and_a_link_without_https_are_left_out(self):
        class Rules:
            def hides(self, entry):
                return entry["url_host"] == "blocked.example" or "forbidden" in entry["title"]
        rows = [{"title": "A", "url": "http://plain.example/"}, {"title": "B", "url": "https://blocked.example/"},
                {"title": "C" * 120 + " forbidden", "url": "https://long.example/"}, {"title": "D", "url": "https://me@good.example/private?q=x"}]
        self.assertEqual(results(rows, Rules()), [{"title": "D", "host": "good.example", "excerpt": "说明"}])

    def test_a_secret_across_the_title_cut_is_redacted_whole(self):
        for secret in ("sk-ABCDEFGHIJKLMNOPQRSTUV", "alice@example.com"):
            self.assertNotIn(secret[:5], sites.clean_title("x" * 100 + " " + secret, EgressPolicy()))

    def test_the_masking_switch_rules_what_a_search_result_sends_and_counts_it(self):
        row = {"title": "Ask alice@example.com", "url": "https://a.example/", "snippet": "或写信给 bob@example.com"}
        for on in (True, False):
            egress = EgressPolicy(redact=on)
            sent = str(results([row], egress=egress))
            self.assertEqual(["alice@" in sent, "bob@" in sent], [not on] * 2)
            self.assertEqual(sum(egress.redactions.values()), 2 * on)

    def test_a_search_that_is_off_or_lacks_its_key_is_told_apart_from_none_set_up(self):
        def controller(access, chosen):
            return SimpleNamespace(settings=SimpleNamespace(snapshot=lambda: {"web_access": access}),
                                   web_search=SimpleNamespace(backend=lambda: None, public=lambda: {"provider": chosen}))
        for access, chosen, code in (("off", "brave", "search_disabled"), ("search", "brave", "search_unavailable")):
            with self.assertRaisesRegex(Refused, code):
                sites.results(controller(access, chosen), "天气", None, EgressPolicy())
        self.assertIsNone(sites.results(controller("search", None), "天气", None, EgressPolicy()))


if __name__ == "__main__":
    unittest.main()
