"""The parts agentd can run without."""
import logging

LOG = logging.getLogger("daemon.main")  # one name for every start-up line of the log


def start_optional(server, name, start):
    """A failure goes to stderr and into server.degraded instead of ending agentd. Whether it started."""
    try:
        start()
    except Exception:
        LOG.exception("%s failed to start; running without it", name)
        server.degraded.append(name)
        return False
    return True
