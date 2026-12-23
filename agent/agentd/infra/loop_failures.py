import contextlib


class LoopFailures:
    """with failures(site): a site's first failure is logged, its repeats are not until the step succeeds once."""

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
