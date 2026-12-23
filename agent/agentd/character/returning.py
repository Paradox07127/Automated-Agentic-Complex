"""The one performance on the user's return from an absence; the spoken summary is Proactive.back's."""
from collections import OrderedDict
import datetime
import logging
import threading
import time

from observation.spatial import BLOCKING

LOG = logging.getLogger(__name__)
SHORT = 120.0  # seconds away under which a return plays nothing
LONG = 600.0  # seconds away from which she welcomes fully
ENDED_KEPT = 1024  # terminal occurrences remembered


class Return:
    def __init__(self, spatial, greet, clock=time.time):
        self.spatial, self.greet, self.clock = spatial, greet, clock
        self._ended = OrderedDict()  # occurrence id -> clock time it was first seen
        self._welcomed = None  # the local date of the latest return whose welcome the renderer ran
        self._lock = threading.Lock()  # nothing else is locked under it

    def ended(self, occurrence_id):
        """A done or error terminal of any run; a resend of one is the same one."""
        with self._lock:
            if occurrence_id not in self._ended:
                self._ended[occurrence_id] = self.clock()
                while len(self._ended) > ENDED_KEPT:
                    self._ended.popitem(last=False)

    def returned(self, event, greeted):
        """greeted() is called once her welcome runs, under Spatial's lock."""
        ts, away = event["ts"], event["data"]["away_s"]
        with self._lock:
            ended = sum(1 for at in self._ended.values() if ts - away <= at <= ts)
        if away < SHORT:
            row = None
        elif away < LONG:
            row = "look_report" if ended else "look_welcome"
        else:
            row = "welcome_report" if ended else "welcome"
        why = "short" if row is None else "greet_off" if not self.greet() \
            else "stage" if self.spatial.stage() in BLOCKING else None
        LOG.info("user.return away_s=%.0f ended=%s row=%s why=%s", away, ended, row, why)
        day = datetime.date.fromtimestamp(ts)

        def played(part):
            if part == "welcome":
                with self._lock:
                    self._welcomed = day
                greeted()

        return self.spatial.perform_return({"row": row, "away_s": away, "ended": ended, "why": why}, played)

    def welcomed_on(self, day):
        """Whether the renderer ran a return's welcome on local date day."""
        with self._lock:
            return self._welcomed == day
