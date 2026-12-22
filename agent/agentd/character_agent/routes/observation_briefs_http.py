"""UI-authenticated backend contract for the future observation frontend."""
from character_agent.routes import service_or_refusal
from character_agent.services.observation_briefs import dismiss_stored
from route_registry import BRIEF_PATH


def route(handler, method, path):
    match = BRIEF_PATH.fullmatch(path)
    server = handler.server
    def reply(code, body):
        handler.json(code,body)
        return True
    briefs = getattr(server.character_agent,'observation_briefs',None)
    if briefs is None and method=='DELETE' and match and server.memory is not None:
        # The daily brief off: no service, the brief goes from the store all the same.
        refused, memory = service_or_refusal(server,server.memory,'observation_briefs_unavailable')
        if refused: return reply(*refused)
        with memory.lock, memory.db:
            dismiss_stored(memory.db,server.character,match[1])
        server.feed.publish('observation_brief',{'id':match[1],'state':'dismissed'})
        return reply(200,{'id':match[1],'state':'dismissed'})
    refused, service = service_or_refusal(server,briefs,'observation_briefs_unavailable')
    if refused: return reply(*refused)
    try:
        if method=='GET':
            if path=='/observation/briefs': return reply(200,{'settings':service.settings(),'reports':service.list(),'attempts':service.attempts()})
            if path=='/observation/briefs/settings': return reply(200,service.settings())
            value = service.status(match[1])
            return reply(200,value) if value else reply(404,{'error':'brief_not_found'})
        if method=='DELETE' and match:
            service.dismiss(match[1])
            return reply(200,{'id':match[1],'state':'dismissed'})
        if method!='POST' or match: return reply(405,{'error':'method_not_allowed'})
        body = handler.body()
        if path=='/observation/briefs/settings': return reply(200,service.configure(body))
        return reply(202,service.request(body.get('period','daily'),body.get('date'),retry=body.get('retry',False)))
    except ValueError as error:
        return reply(409 if str(error)=='brief_busy' else 400,{'error':str(error)})
