from functools import wraps


def served(service_of, missing):
    """For an action that gets service_of(server) after the Handler and returns its status and body: 503 missing without it."""
    def decorate(action):
        @wraps(action)
        def answer(h, *args, **body):
            if h.server.closing:
                return h.json(503, {'error': 'unavailable'})
            h.server.sync_privacy()
            service = service_of(h.server)
            h.json(*(503, {'error': missing}) if service is None else action(h, service, *args, **body))
        return answer
    return decorate
