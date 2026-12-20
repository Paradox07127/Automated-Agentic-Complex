"""Authenticated inspection/correction of provisional task context."""
from character_agent.routes import service_or_refusal
from route_registry import TASK_UNDERSTANDING_PATH


def _service(server):
    return service_or_refusal(server, getattr(server.character_agent, 'observations', None), 'task_understanding_unavailable')


def snapshot(server):
    """(status, body) for GET /task-understanding."""
    refused, service = _service(server)
    return refused or (200, service.task_understanding_context())


def route(handler, method, path):
    server = handler.server
    def reply(code, body):
        handler.json(code, body)
        return True
    if method == 'GET' and path == '/task-understanding':
        return reply(*snapshot(server))
    refused, service = _service(server)
    if refused: return reply(*refused)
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
