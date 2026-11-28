"""Local time: as prompts read it, as traces and answers stamp it; elapsed milliseconds."""
import datetime
import time

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def local_time(now):
    """An aware datetime as the prompts read it: date, time, weekday and UTC offset."""
    offset = now.strftime("%z")
    return f"{now:%Y-%m-%d %H:%M} {WEEKDAYS[now.weekday()]} (UTC{offset[:3]}:{offset[3:]})"


def local(t):
    """Epoch seconds t as an aware local datetime."""
    # From UTC: Windows cannot place a naive time within a day of the epoch in the local zone.
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).astimezone()


def wall(t=None):
    """Epoch seconds t (default now) as local ISO 8601 with milliseconds and UTC offset."""
    return local(time.time() if t is None else t).isoformat(timespec="milliseconds")


def midnight(t=None):
    """Local midnight of the day of t (default now), in epoch seconds."""
    day = datetime.datetime.now() if t is None else datetime.datetime.fromtimestamp(t)
    return day.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def ms_between(start, end):
    """Whole milliseconds from start to end (seconds), never negative."""
    return max(0, round((end - start) * 1000))


def ms_since(start):
    """Whole milliseconds since start, a time.monotonic() reading."""
    return ms_between(start, time.monotonic())
