"""Each model call's tokens and cost, summed per local day, model and call in the shared store."""
from datetime import date, timedelta
import json
import math
import threading
import time

from brain.language import localized

TOKENS = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
UNFINISHED = ("incomplete", "failed", "cancelled")  # statuses counted beside calls; "completed" only adds a call
LONG_PROMPT = 100_000  # prompt tokens (input + cache writes + cache reads) above which the long-prompt rates apply
# USD per million tokens: https://platform.claude.com/docs/en/about-claude/pricing (read 2026-10-19).
# (input, 5-minute cache write, 1-hour cache write, cache read, output) for short and long prompts.
PRICES = {
    "claude-haiku-5-5": {"short": (0.10, 0.125, 0.20, 0.01, 0.50), "long": (0.50, 0.625, 1.0, 0.05, 2.50)},
    "claude-sonnet-5-5": {"short": (2, 2.5, 4, 0.10, 10), "long": (2, 2.5, 4, 0.10, 10)},
}
BACKGROUND = ("judge", "behavior", "capture_judge", "memory_extract", "observation_interpret", "observation_vision", "proactive_decide", "review", "facing_decide", "observation_brief", "worklog_fast", "worklog_deep", "repeat", "thought", "observation_summary")
HOUR_CAP = 12
DAY_CAP = 48
ATTEMPT_DAYS = 8  # local days of semantic_attempts kept; admission reads only the last hour and today
PURPOSE_CAPS = {"proactive_decide": 10, "memory_extract": 40,
                "observation_interpret": 240, "observation_vision": 20, "observation_brief": 3,
                "worklog_fast": 120, "worklog_deep": 38, "repeat": 1, "thought": 120,
                "observation_summary": 144}
# Hourly caps of purposes outside the shared HOUR_CAP pool; workers ending together would otherwise spend it.
OWN_HOUR_CAPS = {"observation_interpret": 30, "worklog_fast": 30, "repeat": 1, "thought": 30, "observation_summary": 12}
BACKGROUND_DAY_CAP = max(DAY_CAP, sum(PURPOSE_CAPS.get(purpose, DAY_CAP) for purpose in BACKGROUND))
# Admission ceilings on reported usage, including cache tokens. A running call
# can cross the ceiling; unavailable provider usage is never a zero-cost proof.
# Daily and weekly briefs share one purpose; measured runs on 11-02/03 used 12-23k
# tokens each, so this admits about seven a day with a weekly brief among them.
PURPOSE_TOKEN_CAPS = {'observation_brief': 160_000}
# USD per million tokens for a call without a price (custom endpoints, proxies, unknown models): Sonnet-class list
# prices, above most compatible APIs, so an unknown endpoint reaches a daily cap early rather than late.
UNPRICED_USD_PER_MTOK = {"input": 3.0, "output": 15.0}
# The settings UsageMeter reads (character_agent/services/settings.py): no daily cap, the rate above.
NO_LIMITS = {"daily_budget_usd": None, "daily_token_cap": None, "unpriced_usd_per_mtok": UNPRICED_USD_PER_MTOK}


def _raw(usage, name):
    value = usage.get(name) if isinstance(usage, dict) else getattr(usage, name, None)
    if name == "cache_creation_input_tokens" and value is None:
        value = getattr(usage, "cache_creation", None)
    if isinstance(value, dict) and name == "cache_creation_input_tokens":
        value = sum(value.values()) if all(type(v) is int and v >= 0 for v in value.values()) else None
    return value


def _count(usage, name):
    value = _raw(usage, name)
    return value if type(value) is int and value >= 0 else 0


def _tokens(n):
    """1.6M, 2M, 450k: one decimal at most."""
    value, unit = (n / 1e6, "M") if n >= 1_000_000 else (n / 1e3, "k")
    return f"{value:.1f}".rstrip("0").rstrip(".") + unit


def cost(model, usage, at=None):
    """USD for one call, or None when the model has no price."""
    if model in ("deepseek-flash", "deepseek-v4-pro"):
        utc = time.gmtime(time.time() if at is None else at)
        peak = utc.tm_wday < 5 and (1 <= utc.tm_hour < 4 or 6 <= utc.tm_hour < 10)
        base, hit, out = (.15, .003, .60) if model == "deepseek-flash" else (.66, .022, 1.98)
        return (_count(usage, "input_tokens") * base + _count(usage, "cache_read_input_tokens") * hit
                + _count(usage, "output_tokens") * out) * (2 if peak else 1) / 1e6
    prices = PRICES.get(model)
    if prices is None:
        return None
    read, written = _count(usage, "cache_read_input_tokens"), _count(usage, "cache_creation_input_tokens")
    breakdown = getattr(usage, "cache_creation", None)
    if breakdown is not None:
        short_ttl = _count(breakdown, "ephemeral_5m_input_tokens")
        long_ttl = _count(breakdown, "ephemeral_1h_input_tokens")
    else:
        short_ttl, long_ttl = written, 0
    prompt = _count(usage, "input_tokens") + written + read
    base, write_5m, write_1h, hit, out = prices["long" if prompt > LONG_PROMPT else "short"]
    return (_count(usage, "input_tokens") * base + short_ttl * write_5m + long_ttl * write_1h + read * hit
            + _count(usage, "output_tokens") * out) / 1e6


# The near-cap headline by reply language code; "harness" (None) takes the Chinese one.
NEAR_CAP = {'zh-Hans': {'cost': '今日费用 {used} / {cap}，已到上限的 {percent}%', 'tokens': '今日 Token {used} / {cap}，已到上限的 {percent}%'},
            'en': {'cost': 'Spent today: {used} / {cap}, {percent}% of the daily limit',
                   'tokens': 'Tokens today: {used} / {cap}, {percent}% of the daily limit'},
            'ja': {'cost': '本日の費用 {used} / {cap}、1日の上限の {percent}%',
                   'tokens': '本日のトークン {used} / {cap}、1日の上限の {percent}%'}}


class UsageMeter:
    def __init__(self, db, lock=None, clock=time.time, limits=lambda: NO_LIMITS):
        """limits() -> the daily caps and the unpriced rate, as in NO_LIMITS."""
        self.db, self.clock, self.limits = db, clock, limits
        self.lock = threading.Lock() if lock is None else lock
        self.on_near_cap = None  # (headline) once a day, when a call takes the cost or the tokens past 80% of its cap first
        self._caps = None  # the caps the last recorded call saw: a call after a change warns even when already past 80%
        self.language = lambda: None  # the reply language code of that headline; None takes the Chinese one
        self._pruned = None  # the local day semantic_attempts was last trimmed to ATTEMPT_DAYS

    def record(self, model, call, usage, status="completed", local=False, *, provider=None, channel=None, attempt_id=None,
               cost_usd=None, cost_source=None):
        """Add one call to the day's row and to its per-channel details."""
        model = getattr(usage, "model", model)
        provider = provider or getattr(usage, "provider", None) or "unknown"
        channel = channel or getattr(usage, "channel", None) or {"anthropic": "anthropic_api", "openai": "openai_api",
                              "chatgpt": "chatgpt_subscription",
                              "deepseek": "deepseek_api", "compatible": "compatible_api"}.get(provider, "unknown")
        values = [_raw(usage, name) for name in TOKENS]
        tokens = [_count(usage, name) for name in TOKENS]
        missing = any(type(value) is not int or value < 0 for value in values)
        # Anthropic cache writes are charged differently by TTL. A missing or inconsistent
        # breakdown cannot safely be assumed to be the cheaper 5-minute cache.
        if not missing and provider == "anthropic" and channel == "anthropic_api" and tokens[1] > 0:
            breakdown = getattr(usage, "cache_creation", None)
            short, long = _raw(breakdown, "ephemeral_5m_input_tokens"), _raw(breakdown, "ephemeral_1h_input_tokens")
            missing = type(short) is not int or type(long) is not int or short < 0 or long < 0 or short + long != tokens[1]
        ended = [int(status == name) for name in UNFINISHED]
        direct_pricing = not local and provider == "anthropic" and channel == "anthropic_api" and model in PRICES
        tier = getattr(usage, "service_tier", None)
        geo = getattr(usage, "inference_geo", None)
        speed = getattr(usage, "speed", None)
        # These are response facts, not assumed request defaults. Priority uses committed
        # capacity; batch/fast have other rates, and workspace defaults may override geo.
        factors_known = tier == "standard" and speed == "standard" and geo in ("global", "us")
        pricing_unverified = int(direct_pricing and not missing and not factors_known)
        price = cost(model, usage) if direct_pricing and not missing and factors_known else None
        if not local and provider == "deepseek" and channel == "deepseek_api" and not missing:
            price = cost(model, usage, self.clock())
        if price is not None and direct_pricing and geo == "us":
            price *= 1.1
        if cost_source == "sdk_estimate" and cost_usd is not None:
            price = cost_usd
        unpriced = int(not local and price is None)
        limits = self.limits()
        rate = limits["unpriced_usd_per_mtok"]
        # the day's totals only feed the near-cap headline
        watch = self.on_near_cap is not None and (limits["daily_budget_usd"] is not None or limits["daily_token_cap"] is not None)
        caps = (limits["daily_budget_usd"], limits["daily_token_cap"])
        estimate = (sum(tokens[:3]) * rate["input"] + tokens[3] * rate["output"]) / 1e6 if unpriced else 0.0
        day = self._day()
        with self.lock:
            changed = self._caps not in (None, caps)
            self.db.execute("BEGIN IMMEDIATE")
            try:
                before = self._total()[0] if watch else None
                existing = self.db.execute("SELECT channel_json FROM model_usage WHERE day = ? AND model = ? AND call = ?",
                                           (day, model, call)).fetchone()
                details = json.loads(existing[0]) if existing else {}
                # Both components are controlled identifiers; JSON keys retain the provider even where
                # the same routing channel can contain models from different underlying providers.
                key = json.dumps([provider, channel, bool(local), 2], separators=(",", ":"))
                item = details.setdefault(key, self._zero())
                if cost_source == "sdk_estimate" and cost_usd is not None:
                    item["cost_source"] = cost_source
                item["calls"] += 1
                for name, value in zip((*TOKENS, "cost_usd", *UNFINISHED, "usage_missing", "unpriced", "pricing_unverified",
                                        "estimated_usd"),
                                       (*tokens, price if price is not None else 0.0, *ended, int(missing), unpriced, pricing_unverified,
                                        estimate)):
                    item[name] += value
                item["local"] += int(local)
                self.db.execute(
                    f"INSERT INTO model_usage (day, model, call, calls, {', '.join(TOKENS)}, cost_usd, channel_json)"
                    " VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(day, model, call) DO UPDATE SET calls = calls + 1, channel_json = excluded.channel_json, "
                    + ", ".join(f"{name} = {name} + excluded.{name}" for name in (*TOKENS, "cost_usd")),
                    (day, model, call, *tokens, price if price is not None else 0.0,
                     json.dumps(details, separators=(",", ":"))))
                if call in BACKGROUND and not local and attempt_id is None:
                    self._prune(day)
                    self.db.execute("INSERT INTO semantic_attempts(purpose,outcome,at,day,counted,conversation) VALUES(?,?,?,?,1,0)",
                                    (call, "succeeded" if status == "completed" else status, self.clock(), day))
                after = self._total()[0] if watch else None
                self.db.commit()
            except BaseException:
                self.db.rollback()
                raise
            # Only a recorded call has seen the caps: a refused one leaves the change for the next.
            self._caps = caps
        if watch:
            headline = self._near_cap(before, after, changed)
            if headline is not None:
                self.on_near_cap(headline)

    def _near_cap(self, before, after, changed):
        """The headline of the first daily cap whose 80% this call crossed; None once one was crossed today, unless the
        caps changed since the last call. Where both cross in one call, the one further on."""
        limits = self.limits()
        budget, tokens = limits["daily_budget_usd"], limits["daily_token_cap"]
        spent = [total["cost_usd"] + total["estimated_usd"] for total in (before, after)]
        used = [sum(total[name] for name in TOKENS) for total in (before, after)]
        caps = [(name, cap, value) for name, cap, value in (("cost", budget, spent), ("tokens", tokens, used)) if cap is not None]
        if not caps or not changed and any(value[0] >= 0.8 * cap for _, cap, value in caps):
            return None
        ratio, name = max((value[1] / cap, name) for name, cap, value in caps)
        if ratio < 0.8:
            return None
        values = dict(used=f"${spent[1]:.2f}", cap=f"${budget:.2f}") if name == "cost" else dict(used=_tokens(used[1]), cap=_tokens(tokens))
        return localized(NEAR_CAP, self.language())[name].format(**values, percent=math.floor(ratio * 100))

    def _admit(self, call):
        if call not in BACKGROUND:
            return True
        if self._over(self._total()[0]):
            return False
        if PURPOSE_CAPS.get(call) == 0:
            return False
        if call in PURPOSE_TOKEN_CAPS:
            spent = self.db.execute('SELECT COALESCE(SUM(input_tokens+cache_creation_input_tokens+cache_read_input_tokens+output_tokens),0) FROM model_usage WHERE day=? AND call=?', (self._day(),call)).fetchone()[0]
            if spent >= PURPOSE_TOKEN_CAPS[call]: return False
        pool = (call,) if call in OWN_HOUR_CAPS else tuple(OWN_HOUR_CAPS)
        hour = self.db.execute("SELECT COUNT(*) FROM semantic_attempts WHERE at>? AND counted=1 AND purpose "+
            ("IN" if call in OWN_HOUR_CAPS else "NOT IN")+" ("+",".join("?"*len(pool))+")",
            (self.clock()-3600,*pool)).fetchone()[0]
        if hour >= OWN_HOUR_CAPS.get(call, HOUR_CAP):
            return False
        day = self._day()
        attempts = dict(self.db.execute("SELECT purpose,COUNT(*) FROM semantic_attempts WHERE day=? AND counted=1 GROUP BY purpose", (day,)))
        counted = {purpose:attempts.get(purpose,0) for purpose in BACKGROUND}
        if sum(counted.values()) >= BACKGROUND_DAY_CAP: return False
        return counted[call] < PURPOSE_CAPS.get(call,DAY_CAP)

    def admit(self, call):
        with self.lock:
            return self._admit(call)

    def attempt(self, call, outcome, *, conversation=False):
        """Atomically reserve admission and record a content-free attempt."""
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                if outcome == "admitted" and not self._admit(call):
                    outcome = "usage_cap"
                counted = int(outcome == "admitted" and call in BACKGROUND)
                self._prune(self._day())
                ident = self.db.execute("INSERT INTO semantic_attempts(purpose,outcome,at,day,counted,conversation)"
                                        " VALUES(?,?,?,?,?,?)", (call,outcome,self.clock(),self._day(),counted,int(conversation))).lastrowid
                self.db.commit()
            except BaseException:
                self.db.rollback()
                raise
        return ident,outcome

    def _prune(self, day):
        """Drops attempts older than ATTEMPT_DAYS, once per local day; the caller holds the lock in a transaction."""
        if day != self._pruned:
            oldest = (date.fromisoformat(day) - timedelta(days=ATTEMPT_DAYS - 1)).isoformat()
            self.db.execute("DELETE FROM semantic_attempts WHERE day<?", (oldest,))
            self._pruned = day

    def finish_attempt(self, ident, outcome, *, counted):
        with self.lock:
            self.db.execute("UPDATE semantic_attempts SET outcome=?,counted=counted AND ? WHERE id=?", (outcome,int(counted),ident))
            self.db.commit()

    def capped(self, call):
        """"usage_cap" while call's latest attempt today was refused by a cap and a daily cap is still over, else None."""
        with self.lock:
            row = self.db.execute("SELECT outcome FROM semantic_attempts WHERE day=? AND purpose=? ORDER BY id DESC LIMIT 1",
                                  (self._day(), call)).fetchone()
            over = self._over(self._total()[0])
        return "usage_cap" if row and row[0] == "usage_cap" and over else None

    def today(self):
        """Today's calls in total, by call and by channel; over_daily_cap: the day's cost or tokens reached a daily cap,
        so background calls are refused while the foreground still runs."""
        with self.lock:
            total, by_call, by_channel = self._total()
        return {**total, "by_call": by_call, "by_channel": by_channel, "over_daily_cap": self._over(total)}

    def _total(self):
        """Today's total, by call and by channel; the caller holds the lock."""
        rows = self.db.execute("SELECT call, channel_json FROM model_usage WHERE day = ? ORDER BY id",
                               (self._day(),)).fetchall()
        total, by_call, by_channel = self._zero(), {}, {}
        for call, raw_json in rows:
            for key, item in json.loads(raw_json).items():
                channel = json.loads(key)[1]
                for row in (total, by_call.setdefault(call, self._zero()), by_channel.setdefault(channel, self._zero())):
                    for name in row:
                        row[name] += item[name]
        return total, by_call, by_channel

    def _over(self, total):
        limits = self.limits()
        budget, tokens = limits["daily_budget_usd"], limits["daily_token_cap"]
        return (budget is not None and total["cost_usd"] + total["estimated_usd"] >= budget
                or tokens is not None and sum(total[name] for name in TOKENS) >= tokens)

    def _day(self):
        return time.strftime("%Y-%m-%d", time.localtime(self.clock()))

    @staticmethod
    def _zero():
        return {"calls": 0, **{name: 0 for name in TOKENS}, "cost_usd": 0, "unpriced": 0,
                **{name: 0 for name in UNFINISHED}, "local": 0, "usage_missing": 0, "pricing_unverified": 0, "estimated_usd": 0}
