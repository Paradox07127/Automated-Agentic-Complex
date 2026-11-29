"""Authenticated inspection/correction of provisional task context."""
from route_registry import TASK_UNDERSTANDING_PATH, UNDERSTANDING_HTTP, owns


def snapshot(server):
    """(status, body) for GET /task-understanding."""
    if server.resetting or server.closing:
        return 503, {'error': 'unavailable'}
    server.sync_privacy()
    service = getattr(server.character_agent, 'observations', None)
    if service is None:
        return 503, {'error': 'task_understanding_unavailable'}
    return 200, service.task_understanding_context()


def route(handler, method, path):
    if not owns(UNDERSTANDING_HTTP, path): return False
    server = handler.server
    def reply(code, body):
        handler.json(code, body)
        return True
    if method == 'GET' and path == '/task-understanding':
        return reply(*snapshot(server))
    if server.resetting or server.closing: return reply(503, {'error':'unavailable'})
    server.sync_privacy()
    service = getattr(server.character_agent, 'observations', None)
    if service is None: return reply(503, {'error':'task_understanding_unavailable'})
    if method != 'POST' or not TASK_UNDERSTANDING_PATH.fullmatch(path): return reply(405, {'error':'method_not_allowed'})
    try:
        body = handler.body()
        if not isinstance(body, dict) or set(body)-{'revision','action','text'} or type(body.get('revision')) is not int \
                or body.get('action')=='correct' and not isinstance(body.get('text'), str) \
                or body.get('action')=='reject' and 'text' in body:
            raise ValueError('invalid_payload')
        return reply(200, service.correct_task(path.split('/')[2], body['revision'], action=body.get('action'), text=body.get('text')))
    except ValueError as error:
        return reply(409 if str(error)=='task_hypothesis_changed' else 400, {'error':str(error)})
