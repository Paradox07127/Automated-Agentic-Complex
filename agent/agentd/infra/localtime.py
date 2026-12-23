import datetime
import time

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")


def local_time(now):
    offset = now.strftime("%z")
    return f"{now:%Y-%m-%d %H:%M} {WEEKDAYS[now.weekday()]} (UTC{offset[:3]}:{offset[3:]})"


def local(t):
    # From UTC: Windows cannot place a naive time within a day of the epoch in the local zone.
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).astimezone()


def wall(t=None):
    return local(time.time() if t is None else t).isoformat(timespec="milliseconds")


def midnight(t=None):
    day = datetime.datetime.now() if t is None else datetime.datetime.fromtimestamp(t)
    return day.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def ms_between(start, end):
    return max(0, round((end - start) * 1000))


def ms_since(start):
    return ms_between(start, time.monotonic())
