from character_agent.routes import service_or_refusal


def route(handler, method, path):
    server = handler.server
    def reply(code, body):
        handler.json(code, body)
        return True
    refused, service = service_or_refusal(server, getattr(server.character_agent, 'observations', None),
                                          'task_understanding_unavailable')
    if refused: return reply(*refused)
    if method == 'GET':
        return reply(200, {'available': service.allowed(own_page=True) and not service.memory.paused(), 'tasks': service.tasks(own_page=True)})
    try:
        body = handler.body()
        return reply(200, service.correct_task(path.split('/')[2], body['revision'], action=body.get('action'), text=body.get('text')))
    except ValueError as error:
        return reply(409 if str(error)=='task_hypothesis_changed' else 400, {'error':str(error)})
