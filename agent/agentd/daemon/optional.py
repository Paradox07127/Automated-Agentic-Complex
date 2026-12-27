import logging

LOG = logging.getLogger("daemon.main")


def start_optional(server, name, start):
    try:
        if start() is not False:
            return True
    except Exception:
        LOG.exception("%s failed to start; running without it", name)
    server.degraded.append(name)
    return False
