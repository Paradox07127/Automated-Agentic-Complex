from character_agent.routes import served

_action = served(lambda server: getattr(server.character_agent, 'observations', None), 'task_understanding_unavailable')


@_action
def tasks(h, service):
    return 200, {'available': service.allowed(own_page=True) and not service.memory.paused(), 'tasks': service.tasks(own_page=True)}


@_action
def correct(h, service, ident, body):
    try:
        return 200, service.correct_task(ident, body['revision'], action=body.get('action'), text=body.get('text'))
    except ValueError as error:
        return 409 if str(error) == 'task_hypothesis_changed' else 400, {'error': str(error)}
