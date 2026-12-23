import datetime
import json
import re

from infra.store import checkpoint
from infra.localtime import wall

EPISODE_ID = re.compile(r"[0-9]{1,18}")
EPISODE_FIELDS = ("id", "title", "description", "apps", "hosts", "presence", "edited")


def _episode_json(episode):
    return {**{key: episode[key] for key in EPISODE_FIELDS}, "start": wall(episode["start"]),
            "end": wall(episode["end"])}


class EpisodesMixin:
    def _episodes_day(self, day):
        date = datetime.date.fromisoformat(day)
        controller = self.server.character_agent
        allowed = lambda row: controller._permitted('episodes',row) if controller else self.server.page_text_allowed()
        rows = [_episode_json(e) for e in self.server.episodes.day(date) if allowed(e)]
        if controller is None and not self.server.page_text_allowed():
            return self.json(200, {'date':day,'enabled':False,'episodes':[]})
        self.json(200, {"date": day, "enabled": True, "episodes": rows})

    def _episode_evidence(self, raw_id):
        server = self.server
        episode = server.episodes.get(int(raw_id)) if EPISODE_ID.fullmatch(raw_id) else None
        if episode is None:
            return self.json(404, {"error": "unknown_episode"})
        if server.character_agent:
            controller = server.character_agent
            if not controller._permitted('episodes',episode): return self.json(403, {'error':'source_permission_revoked'})
            run = server.runs.detail(episode['run_id'])
            if run is None or run['detail'] is None: return self.json(410, {'error':'evidence_expired'})
            by_id = {item['source_id']:item for item in run['detail'].get('sources',[])}
            ids = list(dict.fromkeys(v for t in episode['threads'] for v in t.get('evidence',[])))
            lines = [{'n':n+1, 'tag':by_id[v]['kind'], 'text':json.dumps(by_id[v],ensure_ascii=False)} for n,v in enumerate(ids) if v in by_id]
            return self.json(200, {'lines':lines,
                'run':{'backend':run['backend'],'model':run['model'],'attempt':1,
                    'duration_ms':round((run['ended_at']-run['started_at'])*1000),
                    'outcome':run['result'].get('outcome',run['state']),'reasons':[]}})
        if not server.page_text_allowed(): return self.json(403, {'error':'page_text_off'})
        self.json(410, {"error": "evidence_expired"})

    def _episode_delete(self, episode_id):
        episode_id = int(episode_id)
        server = self.server
        if not server.episodes.delete([episode_id]):
            return self.json(404, {"error": "unknown_episode"})
        facts = server._forget_derived([episode_id])
        checkpoint(server.episodes)
        self.json(200, {"deleted": 1, "facts": len(facts)})
