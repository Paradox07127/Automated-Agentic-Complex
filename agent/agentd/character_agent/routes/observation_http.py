from urllib.parse import parse_qs,urlparse

from character_agent.routes import service_or_refusal


def route(h, method, path):
    s=h.server
    def reply(code,body): h.json(code,body);return True
    refused,service=service_or_refusal(s,getattr(s.character_agent,'observations',None),'observation_unavailable')
    if refused: return reply(*refused)
    try:
        query=parse_qs(urlparse(h.path).query)
        if path=='/observation/state':
            state=service.context()
            if state['available']: state.update(pending_sources=service.backlog_count(),queue=service.queue_metrics())
            return reply(200,state)
        if path=='/observation/sources':
            return reply(200,service.search(query.get('query',[''])[0],limit=int(query.get('limit',['12'])[0]),
                cursor=query.get('cursor',[None])[0],kind=query.get('kind',['all'])[0],
                since=float(query['since'][0]) if 'since' in query else None))
        source=path.split('/')
        ident,view=source[3],source[4] if len(source)>4 else None
        if view=='image': return reply(200,service.image(ident))
        args={'offset':int(query.get('offset',['0'])[0]),'max_chars':int(query.get('max_chars',['16000'])[0])}
        return reply(200,service.read(ident,**args,query=query.get('query',[None])[0],part=query.get('part',['text'])[0]))
    except (ValueError,TypeError): return reply(400,{'error':'invalid_observation_request'})
