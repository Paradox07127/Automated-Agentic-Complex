from functools import wraps

from character_agent.routes import served


def _read(action):
    """An action that returns what of her observations the query asks for."""
    @served(lambda server: getattr(server.character_agent, 'observations', None), 'observation_unavailable')
    @wraps(action)
    def answer(h, service, *args):
        try:
            return 200, action(h, service, *args)
        except (ValueError, TypeError):
            return 400, {'error': 'invalid_observation_request'}
    return answer


@_read
def sources(h, service):
    return service.search(h.arg('query', ''), limit=int(h.arg('limit', 12)), cursor=h.arg('cursor'), kind=h.arg('kind', 'all'),
                          since=h.arg('since') and float(h.arg('since')), own_page=True)


@_read
def source(h, service, ident):
    return service.read(ident, offset=int(h.arg('offset', 0)), max_chars=int(h.arg('max_chars', 16000)),
                        query=h.arg('query'), part=h.arg('part', 'text'), own_page=True)


@_read
def image(h, service, ident):
    return service.image(ident, own_page=True)
