from datetime import date, timedelta
import json
import math
import threading
import time
from typing import NamedTuple

from brain.language import localized

TOKENS = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
UNFINISHED = ("incomplete", "failed", "cancelled")
LONG_PROMPT = 100_000  # prompt tokens (input + cache writes + cache reads) above which the long-prompt rates apply
# USD per million tokens: https://platform.claude.com/docs/en/about-claude/pricing (read 2026-10-19).
# (input, 5-minute cache write, 1-hour cache write, cache read, output) for short and long prompts.
PRICES = {
    "claude-haiku-5-5": {"short": (0.10, 0.125, 0.20, 0.01, 0.50), "long": (0.50, 0.625, 1.0, 0.05, 2.50)},
    "claude-sonnet-5-5": {"short": (2, 2.5, 4, 0.10, 10), "long": (2, 2.5, 4, 0.10, 10)},
}
HOUR_CAP = 12  # calls an hour of the background purposes without an hour cap of their own, together
ATTEMPT_DAYS = 8


class Purpose(NamedTuple):
    route: str
    effort: str
    seconds: int = 120
    calls: int = 8  # tool calls
    output: int = 16_000  # characters
    tools: tuple[str, ...] = ()
    shown: bool = True  # its text reaches the user, so it follows the reply language
    priority: int = 4  # lower runs first
    day: int | None = None  # calls a day; None: the user asked for it, so no cap holds it
    hour: int | None = None  # calls an hour; None: HOUR_CAP, shared
    day_tokens: int | None = None  # reported tokens a day, cache included, past which no further call starts


PURPOSES = {
    "proactive_decide": Purpose("judge", "low", seconds=30, calls=4, shown=False, priority=1, day=10),
    "thought": Purpose("judge", "low", seconds=30, calls=4, priority=1, day=120, hour=30),
    "look": Purpose("judge", "low", seconds=30, calls=4, priority=0),
    "repeat": Purpose("judge", "low", seconds=30, calls=4, day=1, hour=1),
    "observation_interpret": Purpose("understand", "low", calls=16, output=64_000,
                                     tools=("observation_read", "observation_changes", "observation_image"), day=240, hour=30),
    "observation_vision": Purpose("understand", "low", day=20),
    "user_vision": Purpose("understand", "low", priority=0),
    "observation_brief": Purpose("understand", "medium", calls=12, tools=("knowledge_search", "knowledge_read"), day=3, day_tokens=160_000),
    "observation_summary": Purpose("understand", "low", calls=4, shown=False, day=144, hour=12),
    "memory_extract": Purpose("memory", "medium", output=64_000, priority=2, day=40),
    "worklog_fast": Purpose("memory", "low", day=120, hour=30),
    "worklog_deep": Purpose("memory", "medium", day=38),
}
BACKGROUND = frozenset(name for name, row in PURPOSES.items() if row.day is not None)
SHARED_HOUR = tuple(name for name in PURPOSES if name in BACKGROUND and PURPOSES[name].hour is None)
# USD per million tokens for a call without a price: Sonnet-class list prices, above most compatible APIs.
UNPRICED_USD_PER_MTOK = {"input": 3.0, "output": 15.0}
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


NEAR_CAP = {'zh-Hans': {'cost': '今日费用 {used} / {cap}，已到上限的 {percent}%', 'tokens': '今日 Token {used} / {cap}，已到上限的 {percent}%'},
            'en': {'cost': 'Spent today: {used} / {cap}, {percent}% of the daily limit',
                   'tokens': 'Tokens today: {used} / {cap}, {percent}% of the daily limit'},
            'ja': {'cost': '本日の費用 {used} / {cap}、1日の上限の {percent}%',
                   'tokens': '本日のトークン {used} / {cap}、1日の上限の {percent}%'}}


class UsageMeter:
    def __init__(self, db, lock=None, clock=time.time, limits=lambda: NO_LIMITS):
        self.db, self.clock, self.limits = db, clock, limits
        self.lock = threading.Lock() if lock is None else lock
        self.on_near_cap = None
        self._caps = None
        self.language = lambda: None
        self._pruned = None

    def record(self, model, call, usage, status="completed", local=False, *, provider=None, channel=None, attempt_id=None,
               cost_usd=None, cost_source=None):
        model = getattr(usage, "model", model)
        provider = provider or getattr(usage, "provider", None) or "unknown"
        channel = channel or getattr(usage, "channel", None) or {"anthropic": "anthropic_api", "openai": "openai_api",
                              "chatgpt": "chatgpt_subscription",
                              "deepseek": "deepseek_api", "compatible": "compatible_api"}.get(provider, "unknown")
        values = [_raw(usage, name) for name in TOKENS]
        tokens = [_count(usage, name) for name in TOKENS]
        missing = any(type(value) is not int or value < 0 for value in values)
        # Cache writes are charged by TTL, so an inconsistent breakdown is no price.
        if not missing and provider == "anthropic" and channel == "anthropic_api" and tokens[1] > 0:
            breakdown = getattr(usage, "cache_creation", None)
            short, long = _raw(breakdown, "ephemeral_5m_input_tokens"), _raw(breakdown, "ephemeral_1h_input_tokens")
            missing = type(short) is not int or type(long) is not int or short < 0 or long < 0 or short + long != tokens[1]
        ended = [int(status == name) for name in UNFINISHED]
        direct_pricing = not local and provider == "anthropic" and channel == "anthropic_api" and model in PRICES
        tier = getattr(usage, "service_tier", None)
        geo = getattr(usage, "inference_geo", None)
        speed = getattr(usage, "speed", None)
        # Priority, batch and fast calls have other rates.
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
            self._caps = caps
        if watch:
            headline = self._near_cap(before, after, changed)
            if headline is not None:
                self.on_near_cap(headline)

    def _near_cap(self, before, after, changed):
        """None once a cap's 80% was crossed today, unless the caps changed since the last call."""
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
        row = PURPOSES[call]
        if row.day_tokens is not None:
            spent = self.db.execute('SELECT COALESCE(SUM(input_tokens+cache_creation_input_tokens+cache_read_input_tokens+output_tokens),0) FROM model_usage WHERE day=? AND call=?', (self._day(),call)).fetchone()[0]
            if spent >= row.day_tokens: return False
        pool, cap = (SHARED_HOUR, HOUR_CAP) if row.hour is None else ((call,), row.hour)
        hour = self.db.execute(f"SELECT COUNT(*) FROM semantic_attempts WHERE at>? AND counted=1 AND purpose IN ({','.join('?' * len(pool))})",
                               (self.clock() - 3600, *pool)).fetchone()[0]
        day = self.db.execute("SELECT COUNT(*) FROM semantic_attempts WHERE day=? AND counted=1 AND purpose=?",
                              (self._day(), call)).fetchone()[0]
        return hour < cap and day < row.day

    def admit(self, call):
        with self.lock:
            return self._admit(call)

    def attempt(self, call, outcome, *, conversation=False):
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
        """Once per local day; the caller holds the lock in a transaction."""
        if day != self._pruned:
            oldest = (date.fromisoformat(day) - timedelta(days=ATTEMPT_DAYS - 1)).isoformat()
            self.db.execute("DELETE FROM semantic_attempts WHERE day<?", (oldest,))
            self._pruned = day

    def finish_attempt(self, ident, outcome, *, counted):
        with self.lock:
            self.db.execute("UPDATE semantic_attempts SET outcome=?,counted=counted AND ? WHERE id=?", (outcome,int(counted),ident))
            self.db.commit()

    def capped(self, call):
        """"usage_cap" while call's latest attempt today was refused and a daily cap is still over, else None."""
        with self.lock:
            row = self.db.execute("SELECT outcome FROM semantic_attempts WHERE day=? AND purpose=? ORDER BY id DESC LIMIT 1",
                                  (self._day(), call)).fetchone()
            over = self._over(self._total()[0])
        return "usage_cap" if row and row[0] == "usage_cap" and over else None

    def today(self):
        with self.lock:
            total, by_call, by_channel = self._total()
        return {**total, "by_call": by_call, "by_channel": by_channel, "over_daily_cap": self._over(total)}

    def _total(self):
        """(total, by call, by channel) of today; the caller holds the lock."""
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
