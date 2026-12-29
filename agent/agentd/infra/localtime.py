import datetime
import time

from infra.platform import reread_timezone

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
ZONE_CHECK = 60  # seconds
_zoned = None  # when the time zone was last reread; None: not since start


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
    return day.replace(hour=0, minute=0, second=0, microsecond=0, fold=0).timestamp()


def day_span(date):
    """(start, end) of a local day, which is 23 or 25 hours long when the clock changes."""
    return tuple(datetime.datetime.combine(date + datetime.timedelta(days=n), datetime.time()).timestamp() for n in (0, 1))


def zone_offset(now):
    """The UTC offset at now; follows a change of the system's time zone within ZONE_CHECK."""
    global _zoned
    if _zoned is None or abs(now - _zoned) >= ZONE_CHECK:
        _zoned = now
        reread_timezone()
    return time.localtime(now).tm_gmtoff


def epoch(wall):
    """The time of a local wall time, given as calendar.timegm would read it: the earlier of a repeated one;
    a skipped one moves on by the clock's jump."""
    offsets = {time.localtime(wall + shift).tm_gmtoff for shift in (-2 * 86400, 0, 2 * 86400)}
    times = [wall - offset for offset in offsets if time.localtime(wall - offset).tm_gmtoff == offset]
    return float(min(times) if times else wall - min(offsets))


def ms_between(start, end):
    return max(0, round((end - start) * 1000))


def ms_since(start):
    return ms_between(start, time.monotonic())
