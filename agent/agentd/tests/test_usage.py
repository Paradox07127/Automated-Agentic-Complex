from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

MODEL = "claude-haiku-5-5"  # priced in models.usage.PRICES
from infra.store import open_store  # noqa: E402
from models.usage import NO_LIMITS, PURPOSES, UsageMeter  # noqa: E402

NOON = time.mktime((2026, 10, 19, 12, 0, 0, 0, 0, -1))  # local noon: a day boundary is far either way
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
        self.assertIsNone(meter.refusal("memory_extract"))
        self.assertFalse(meter.today()["over_daily_cap"])
        meter.record(MODEL, "character_agent", usage(10000, 0))  # 0.001
        self.assertEqual(meter.refusal("memory_extract"), "usage_cap")
        self.assertEqual(meter.start("memory_extract"), "usage_cap")
        self.assertIsNone(meter.refusal("character_agent"))
        self.assertIsNone(meter.start("user_vision"))
        self.assertTrue(meter.today()["over_daily_cap"])

    def test_daily_token_cap_counts_every_token_of_every_call(self):
        meter = self.meter(daily_token_cap=1000)
        meter.record(MODEL, "character_agent", usage(400, 100, 200, 200, split=(200, 0)))
        meter.record("elephant-1", "memory_extract", usage(0, 99), local=True)
        self.assertIsNone(meter.refusal("worklog_deep"))
        meter.record("gateway-model", "review", usage(1, 0), provider="compatible")
        self.assertEqual(meter.refusal("worklog_deep"), "usage_cap")
        self.assertIsNone(meter.refusal("mouth"))
        self.assertEqual(meter.today()["by_call"]["review"]["calls"], 1)  # a purpose no code uses any more still counts
        self.assertTrue(meter.today()["over_daily_cap"])

    def test_unpriced_calls_are_estimated_and_reach_the_daily_cap(self):
        from models.usage import UNPRICED_USD_PER_MTOK
        meter = self.meter()
        meter.record("gateway-model", "memory_extract", usage(600_000, 100_000, 300_000, 100_000), provider="compatible")
        today = meter.today()
        self.assertEqual((today["cost_usd"], today["unpriced"]), (0, 1))
        rate = UNPRICED_USD_PER_MTOK  # cached tokens at a tenth of the input rate, cache writes at the full one
        self.assertAlmostEqual(today["estimated_usd"], rate["input"] * .91 + rate["output"] / 10)
        self.assertEqual(today["by_channel"]["compatible_api"]["estimated_usd"], today["estimated_usd"])
        meter.record(MODEL, "mouth", usage(1000, 500))  # priced: no estimate
        meter.record("elephant-1", "decision", usage(1000, 500), local=True)
        self.assertAlmostEqual(meter.today()["estimated_usd"], today["estimated_usd"])
        self.assertIsNone(self.meter(daily_budget_usd=5).refusal("memory_extract"))
        self.assertEqual(self.meter(daily_budget_usd=4).refusal("memory_extract"), "usage_cap")

    def test_a_call_that_a_plan_pays_adds_nothing_toward_the_daily_cost(self):
        meter = self.meter(daily_budget_usd=1)
        meter.record("gpt-5.5", "character_agent", usage(9_000_000, 9_000_000), provider="unknown", cost_usd=0, cost_source="sdk_estimate")
        self.assertEqual((meter.today()["estimated_usd"], meter.refusal("memory_extract")), (0, None))

    def test_the_daily_caps_clear_at_local_midnight(self):
        meter = self.meter(daily_budget_usd=1, daily_token_cap=10**9)
        meter.record("gateway-model", "memory_extract", usage(1_000_000, 0), provider="compatible")
        self.assertEqual(meter.refusal("memory_extract"), "usage_cap")
        self.now += 86400
        self.assertIsNone(meter.refusal("memory_extract"))
        self.assertEqual((meter.today()["calls"], meter.today()["over_daily_cap"]), (0, False))

    def test_cache_writes_are_priced_by_ttl(self):
        meter = self.meter()
        # (100 * 0.10 + 1000 * 0.125 + 2000 * 0.20) / 1e6 = (10 + 125 + 400) / 1e6; all at 5m would be 385e-6
        meter.record(MODEL, "mouth", usage(100, 0, 3000, 0, split=(1000, 2000)))
        self.assertAlmostEqual(meter.today()["cost_usd"], 0.000535, places=12)
        # long prompt: (100 * 0.50 + 1000 * 0.625 + 199000 * 1) / 1e6 = (50 + 625 + 199000) / 1e6
        meter.record(MODEL, "mouth", usage(100, 0, 200000, 0, split=(1000, 199000)))
        self.assertAlmostEqual(meter.today()["cost_usd"], 0.000535 + 0.199675, places=12)

    def test_a_running_call_counts_toward_the_daily_cap_before_it_is_recorded(self):
        meter = self.meter()
        cap = PURPOSES["worklog_deep"].day
        for _ in range(cap - 1):
            meter.record(MODEL, "worklog_deep", usage(1, 1))
        self.assertIsNone(meter.start("worklog_deep"))
        self.assertEqual(meter.start("worklog_deep"), "day_cap")
        meter.done("worklog_deep")
        self.assertIsNone(meter.refusal("worklog_deep"))  # it ended before a request went out: nothing was recorded

    def test_a_purpose_stops_when_its_runs_for_the_day_are_used_until_local_midnight(self):
        meter = self.meter()
        for status in ["completed", "failed", "cancelled"] + ["completed"] * (PURPOSES["worklog_deep"].day - 3):
            meter.record(MODEL, "worklog_deep", usage(1, 1), status=status)
        self.assertEqual(meter.refusal("worklog_deep"), "day_cap")
        for call in ("mouth", "thought", "memory_extract"):
            self.assertIsNone(meter.refusal(call))
        self.assertEqual(self.meter().refusal("worklog_deep"), "day_cap")  # the day's count survives a restart
        self.now = time.mktime((2026, 10, 20, 0, 5, 0, 0, 0, -1))
        self.assertIsNone(meter.refusal("worklog_deep"))
