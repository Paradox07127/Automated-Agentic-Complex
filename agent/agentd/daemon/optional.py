import logging

LOG = logging.getLogger("daemon.main")


def start_optional(server, name, start):
    try:
        start()
    except Exception:
        LOG.exception("%s failed to start; running without it", name)
        server.degraded.append(name)
        return False
    return True
