from character_agent.routes import served

_action = served(lambda server: getattr(server.character_agent, 'observations', None), 'task_understanding_unavailable')


@_action
def tasks(h, service):
    return 200, {'available': service.allowed(own_page=True) and not service.memory.paused(), 'tasks': service.tasks(own_page=True)}


@_action
def reject(h, service, ident, body):
    return (200, {'ok': True}) if service.reject_task(ident) else (409, {'error': 'task_hypothesis_changed'})
