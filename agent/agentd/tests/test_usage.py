from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

MODEL = "claude-haiku-5-5"  # priced in models.usage.PRICES
from infra.store import open_store  # noqa: E402
from models.usage import DAY_CAP, HOUR_CAP, NO_LIMITS, UsageMeter  # noqa: E402

NOON = time.mktime((2026, 10, 19, 12, 0, 0, 0, 0, -1))  # local noon: a day boundary is far either way
ZERO = {"calls": 0, "input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        "output_tokens": 0, "cost_usd": 0, "unpriced": 0, "incomplete": 0, "failed": 0, "cancelled": 0, "local": 0,
        "usage_missing": 0, "pricing_unverified": 0, "estimated_usd": 0, "by_call": {}, "by_channel": {},
        "over_daily_cap": False}


def usage(input_tokens=0, output_tokens=0, cache_creation_input_tokens=0, cache_read_input_tokens=0, split=None):
    """An SDK-shaped usage; split=(5m, 1h) adds the cache_creation breakdown."""
    split = (cache_creation_input_tokens, 0) if split is None else split
    breakdown = SimpleNamespace(ephemeral_5m_input_tokens=split[0], ephemeral_1h_input_tokens=split[1])
    return SimpleNamespace(input_tokens=input_tokens, output_tokens=output_tokens,
                           cache_creation_input_tokens=cache_creation_input_tokens,
                           cache_read_input_tokens=cache_read_input_tokens, cache_creation=breakdown, provider="anthropic",
                           service_tier="standard", inference_geo="global", speed="standard")


class UsageMeterTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = NOON

    def meter(self, **limits):
        db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        if not limits:
            return UsageMeter(db, clock=lambda: self.now)
        return UsageMeter(db, clock=lambda: self.now, limits=lambda: {**NO_LIMITS, **limits})

    def test_daily_budget_stops_background_calls_and_only_marks_the_foreground(self):
        meter = self.meter(daily_budget_usd=0.001)
        meter.record(MODEL, "mouth", usage(1000, 500))  # 0.00035
        self.assertTrue(meter.admit("judge"))
        self.assertFalse(meter.today()["over_daily_cap"])
        meter.record(MODEL, "character_agent", usage(10000, 0))  # 0.001
        self.assertFalse(meter.admit("judge"))
        self.assertEqual(meter.attempt("memory_extract", "admitted")[1], "usage_cap")
        self.assertTrue(meter.admit("character_agent"))
        self.assertEqual(meter.attempt("user_vision", "admitted")[1], "admitted")
        self.assertTrue(meter.today()["over_daily_cap"])

    def test_daily_token_cap_counts_every_token_of_every_call(self):
        meter = self.meter(daily_token_cap=1000)
        meter.record(MODEL, "character_agent", usage(400, 100, 200, 200, split=(200, 0)))
        meter.record("elephant-1", "judge", usage(0, 99), local=True)
        self.assertTrue(meter.admit("observation_brief"))
        meter.record("gateway-model", "review", usage(1, 0), provider="compatible")
        self.assertFalse(meter.admit("observation_brief"))
        self.assertTrue(meter.admit("mouth"))
        self.assertTrue(meter.today()["over_daily_cap"])

    def test_unpriced_calls_are_estimated_at_the_configured_rate(self):
        from models.usage import UNPRICED_USD_PER_MTOK
        meter = self.meter()
        meter.record("gateway-model", "review", usage(600_000, 100_000, 300_000, 100_000), provider="compatible")
        today = meter.today()
        self.assertEqual((today["cost_usd"], today["unpriced"]), (0, 1))
        self.assertAlmostEqual(today["estimated_usd"], UNPRICED_USD_PER_MTOK["input"] + UNPRICED_USD_PER_MTOK["output"] / 10)
        self.assertEqual(today["by_channel"]["compatible_api"]["estimated_usd"], today["estimated_usd"])
        meter.record(MODEL, "mouth", usage(1000, 500))  # priced: no estimate
        meter.record("elephant-1", "decision", usage(1000, 500), local=True)
        self.assertAlmostEqual(meter.today()["estimated_usd"], today["estimated_usd"])
        cheap = self.meter(unpriced_usd_per_mtok={"input": 1, "output": 2}, daily_budget_usd=2)
        self.assertAlmostEqual(cheap.today()["estimated_usd"], today["estimated_usd"])  # recorded at the rate then
        cheap.record("gateway-model", "judge", usage(1_000_000, 0), provider="openai")
        self.assertAlmostEqual(cheap.today()["by_channel"]["openai_api"]["estimated_usd"], 1)
        self.assertFalse(cheap.admit("judge"))

    def test_the_daily_caps_clear_at_local_midnight(self):
        meter = self.meter(daily_budget_usd=1, daily_token_cap=10**9)
        meter.record("gateway-model", "review", usage(1_000_000, 0), provider="compatible")
        self.assertFalse(meter.admit("judge"))
        self.now += 86400
        self.assertTrue(meter.admit("judge"))
        self.assertEqual(meter.today(), ZERO)

    def test_cache_writes_are_priced_by_ttl(self):
        meter = self.meter()
        # (100 * 0.10 + 1000 * 0.125 + 2000 * 0.20) / 1e6 = (10 + 125 + 400) / 1e6; all at 5m would be 385e-6
        meter.record(MODEL, "mouth", usage(100, 0, 3000, 0, split=(1000, 2000)))
        self.assertAlmostEqual(meter.today()["cost_usd"], 0.000535, places=12)
        # long prompt: (100 * 0.50 + 1000 * 0.625 + 199000 * 1) / 1e6 = (50 + 625 + 199000) / 1e6
        meter.record(MODEL, "mouth", usage(100, 0, 200000, 0, split=(1000, 199000)))
        self.assertAlmostEqual(meter.today()["cost_usd"], 0.000535 + 0.199675, places=12)

    def test_background_calls_stop_at_the_hourly_cap_for_an_hour(self):
        meter = self.meter()
        for _ in range(HOUR_CAP - 1):
            meter.record(MODEL, "judge", None)
        self.assertTrue(meter.admit("judge"))
        self.assertTrue(meter.admit("judge"))  # admitting spends nothing
        meter.record(MODEL, "capture_judge", None, "failed")
        for call in ("judge", "behavior", "capture_judge"):
            self.assertFalse(meter.admit(call))
        for call in ("mouth", "vision"):
            self.assertTrue(meter.admit(call))
        self.now += 61 * 60
        self.assertTrue(meter.admit("judge"))

    def test_local_calls_do_not_spend_the_paid_caps(self):
        meter = self.meter()
        for _ in range(HOUR_CAP):
            meter.record("elephant-1", "judge", None, local=True)
        self.assertTrue(meter.admit("judge"))

    def test_background_calls_stop_at_the_daily_cap_until_local_midnight(self):
        meter = self.meter()
        self.now = time.mktime((2026, 10, 19, 9, 0, 0, 0, 0, -1))
        for _ in range(DAY_CAP):
            meter.record(MODEL, "behavior", None)
            self.now += 10 * 60  # six an hour: the hourly cap never binds
        self.assertTrue(meter.admit("mouth"))
        self.assertFalse(meter.admit("behavior"))
        self.assertFalse(self.meter().admit("behavior"))  # the day's count survives a restart
        self.now = time.mktime((2026, 10, 20, 0, 5, 0, 0, 0, -1))
        self.assertTrue(meter.admit("behavior"))


if __name__ == "__main__":
    unittest.main()
