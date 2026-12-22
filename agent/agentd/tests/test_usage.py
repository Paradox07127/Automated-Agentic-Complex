from pathlib import Path
import sqlite3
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

    def test_attempts_older_than_a_week_go_once_a_day_and_the_caps_still_count_today(self):
        meter = self.meter()
        for n in range(30):
            meter.attempt("judge", "admitted")
            meter.record(MODEL, "judge", None)
            self.now += 86400
        days = [row[0] for row in meter.db.execute("SELECT DISTINCT day FROM semantic_attempts ORDER BY day")]
        self.assertEqual(len(days), 8)
        self.assertEqual(days[-1], time.strftime("%Y-%m-%d", time.localtime(self.now - 86400)))
        deletes = []
        meter.db.set_trace_callback(lambda sql: deletes.append(sql) if sql.startswith("DELETE") else None)
        for _ in range(HOUR_CAP):
            meter.attempt("judge", "admitted")
        meter.db.set_trace_callback(None)
        self.assertEqual(len(deletes), 1)
        self.assertEqual(meter.attempt("judge", "admitted")[1], "usage_cap")

    def test_daily_token_cap_counts_every_token_of_every_call(self):
        meter = self.meter(daily_token_cap=1000)
        meter.record(MODEL, "character_agent", usage(400, 100, 200, 200, split=(200, 0)))
        meter.record("elephant-1", "judge", usage(0, 99), local=True)
        self.assertTrue(meter.admit("observation_brief"))
        meter.record("gateway-model", "review", usage(1, 0), provider="compatible")
        self.assertFalse(meter.admit("observation_brief"))
        self.assertTrue(meter.admit("mouth"))
        self.assertTrue(meter.today()["over_daily_cap"])

    def test_a_cap_set_under_todays_use_warns_once_on_the_next_call(self):
        caps, said = {}, []
        meter = self.meter()
        meter.limits = lambda: {**NO_LIMITS, **caps}
        meter.on_near_cap = said.append
        meter.record(MODEL, "mouth", usage(3000, 0))
        caps["daily_token_cap"] = 2000
        meter.record(MODEL, "mouth", usage(10, 0))
        meter.record(MODEL, "mouth", usage(10, 0))
        self.assertEqual(said, ["今日 Token 3k / 2k，已到上限的 150%"])

    def test_a_cap_change_still_warns_after_the_call_that_saw_it_failed_to_record(self):
        caps, said = {}, []
        meter = self.meter()
        meter.limits = lambda: {**NO_LIMITS, **caps}
        meter.on_near_cap = said.append
        meter.record(MODEL, "mouth", usage(3000, 0))
        caps["daily_token_cap"] = 2000
        db = meter.db
        class Refusing:
            def __getattr__(self, name): return getattr(db, name)
            def execute(self, sql, *args):
                if sql.startswith("INSERT INTO model_usage"): raise sqlite3.OperationalError("disk I/O error")
                return db.execute(sql, *args)
        meter.db = Refusing()
        self.assertRaises(sqlite3.OperationalError, meter.record, MODEL, "mouth", usage(10, 0))
        meter.db = db
        meter.record(MODEL, "mouth", usage(10, 0))
        self.assertEqual(said, ["今日 Token 3k / 2k，已到上限的 150%"])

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

    def test_deepseek_prices_peak_off_peak_and_weekend(self):
        from datetime import datetime, timezone
        meter = self.meter()
        item = SimpleNamespace(input_tokens=1000000, output_tokens=1000000, cache_read_input_tokens=1000000,
                               cache_creation_input_tokens=0, provider='deepseek')
        for model, expected in (('deepseek-flash', .753), ('deepseek-v4-pro', 2.662)):
            for stamp, factor in (('2026-11-03T00:59:59', 1), ('2026-11-03T01:00:00', 2),
                                  ('2026-11-03T04:00:00', 1), ('2026-11-03T06:00:00', 2),
                                  ('2026-11-03T10:00:00', 1), ('2026-11-07T02:00:00', 1)):
                with self.subTest(model=model, stamp=stamp):
                    self.now = datetime.fromisoformat(stamp).replace(tzinfo=timezone.utc).timestamp()
                    before = meter.today()['cost_usd']
                    meter.record(model, 'judge', item)
                    self.assertAlmostEqual(meter.today()['cost_usd'] - before, expected * factor)
                    self.assertEqual(meter.today()['unpriced'], 0)

    def test_cache_writes_are_priced_by_ttl(self):
        meter = self.meter()
        # (100 * 0.10 + 1000 * 0.125 + 2000 * 0.20) / 1e6 = (10 + 125 + 400) / 1e6; all at 5m would be 385e-6
        meter.record(MODEL, "mouth", usage(100, 0, 3000, 0, split=(1000, 2000)))
        self.assertAlmostEqual(meter.today()["cost_usd"], 0.000535, places=12)
        # long prompt: (100 * 0.50 + 1000 * 0.625 + 199000 * 1) / 1e6 = (50 + 625 + 199000) / 1e6
        meter.record(MODEL, "mouth", usage(100, 0, 200000, 0, split=(1000, 199000)))
        self.assertAlmostEqual(meter.today()["cost_usd"], 0.000535 + 0.199675, places=12)

    def test_every_ending_is_a_call_and_the_unfinished_ones_are_counted_apart(self):
        meter = self.meter()
        for status in ("completed", "incomplete", "failed", "cancelled"):
            meter.record(MODEL, "mouth", usage(10, 5), status)
        today = meter.today()
        self.assertEqual((today["calls"], today["incomplete"], today["failed"], today["cancelled"], today["local"]),
                         (4, 1, 1, 1, 0))
        self.assertEqual(today["by_call"]["mouth"]["failed"], 1)
        self.assertEqual(today["input_tokens"], 40)

    def test_same_model_channels_are_isolated_and_priced_only_for_anthropic_api(self):
        meter = self.meter()
        for provider in ("anthropic", "openai", "chatgpt", "compatible", "unknown"):
            meter.record(MODEL, "judge", usage(1000, 500), provider=provider)
        meter.record(MODEL, "judge", None, local=True)
        today = meter.today()
        self.assertEqual(today["calls"], 6)
        self.assertEqual(today["local"], 1)
        self.assertEqual(today["unpriced"], 4)
        self.assertAlmostEqual(today["cost_usd"], .00035)
        self.assertEqual(set(today["by_channel"]), {"anthropic_api", "openai_api", "chatgpt_subscription",
                                                    "compatible_api", "unknown"})
        self.assertEqual(today["by_channel"]["chatgpt_subscription"]["cost_usd"], 0)
        self.assertEqual(self.meter().today(), today)

    def test_missing_and_partial_usage_do_not_claim_price(self):
        meter = self.meter()
        partial = SimpleNamespace(input_tokens=10, output_tokens=None, cache_read_input_tokens=0,
                                  cache_creation_input_tokens=0, provider="anthropic")
        missing_cache = SimpleNamespace(input_tokens=10, output_tokens=1, cache_read_input_tokens=None,
                                        cache_creation_input_tokens=0, provider="anthropic")
        missing_ttl = SimpleNamespace(input_tokens=10, output_tokens=1, cache_read_input_tokens=0,
                                      cache_creation_input_tokens=5, provider="anthropic")
        for item in (None, partial, missing_cache, missing_ttl):
            meter.record(MODEL, "mouth", item, provider="anthropic")
        today = meter.today()
        self.assertEqual((today["usage_missing"], today["unpriced"], today["cost_usd"]), (4, 4, 0))
        self.assertEqual(today["input_tokens"], 30)

    def test_anthropic_proxy_does_not_inherit_direct_api_price(self):
        meter = self.meter()
        meter.record(MODEL, "mouth", usage(1000, 500), provider="anthropic", channel="anthropic_other")
        result = meter.today()
        self.assertEqual((result["unpriced"], result["cost_usd"]), (1, 0))
        self.assertEqual(result["by_channel"]["anthropic_other"]["calls"], 1)

    def test_concurrent_connections_do_not_drop_channel_details(self):
        from concurrent.futures import ThreadPoolExecutor
        first, second = self.meter(), self.meter()
        def record(meter, provider):
            for _ in range(20):
                meter.record(MODEL, "mouth", usage(1, 1), provider=provider)
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(record, first, "anthropic"), pool.submit(record, second, "chatgpt")]
            for future in futures:
                future.result()
        today = first.today()
        self.assertEqual(today["calls"], 40)
        self.assertEqual(today["by_channel"]["anthropic_api"]["calls"], 20)
        self.assertEqual(today["by_channel"]["chatgpt_subscription"]["calls"], 20)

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

    def test_a_users_look_is_admitted_after_the_background_caps_are_spent(self):
        meter = self.meter()
        self.now = time.mktime((2026, 11, 3, 0, 0, 0, 0, 0, -1))
        for i in range(20):
            self.assertEqual(meter.attempt("observation_vision", "admitted")[1], "admitted", i)
            self.now += 1200
        self.assertEqual(meter.attempt("observation_vision", "admitted")[1], "usage_cap")
        for _ in range(HOUR_CAP):
            meter.record(MODEL, "judge", None)
        self.assertFalse(meter.admit("observation_vision"))
        self.assertEqual(meter.attempt("user_vision", "admitted")[1], "admitted")
        self.assertEqual(meter.db.execute("SELECT counted FROM semantic_attempts WHERE purpose='user_vision'").fetchall(),
                         [(0,)])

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
