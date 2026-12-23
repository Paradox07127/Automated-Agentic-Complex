import contextlib


class LoopFailures:
    def __init__(self, log):
        self.log, self.failing = log, set()

    @contextlib.contextmanager
    def __call__(self, site):
        try:
            yield
        except Exception:
            if site not in self.failing:
                self.failing.add(site)
                self.log.exception("%s failed; quiet until it succeeds", site)
        else:
            self.failing.discard(site)
