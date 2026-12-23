import datetime
import json
import re
from urllib.parse import parse_qs, urlparse

from api.observation import GONE_EPISODE
from infra.store import checkpoint
from personal.episodes import Episodes
from sessions import threads
from infra.localtime import wall

EPISODE_ID = re.compile(r"[0-9]{1,18}")
DAY_THREADS = 6
RUN_KINDS = ("memory_extract", "observation_interpret", "observation_vision", "user_vision", "proactive_decide", "facing_decide", "observation_brief", "review", "conversation")


def _episode_json(episode):
    number = {}
    for thread in episode['threads']:
        for ref in thread.get('evidence', []):
            number.setdefault(ref, len(number) + 1)
    episode = {**episode, 'threads':[{**t,'source_ids':t.get('evidence',[]),
        'evidence':[number[v] for v in t.get('evidence',[])]} for t in episode['threads']]}
    defaults = {"session": None, "status": None, "progress": None, "topic": None, "blocked": None,
                "subject": None, "goal": None, "outcome": None,
                "evidence": [], "source_ids": [], "constraints": [], "decisions": [], "unresolved": [],
                "next_steps": [], "requires": [], "scope_ids": []}
    episode = {**episode, "threads": [{**defaults, **thread} for thread in episode["threads"]]}
    return {**episode, "start": wall(episode["start"]), "end": wall(episode["end"]),
            "created_at": wall(episode["created_at"])}


def _thread_json(thread):
    status = thread["status"] if thread["status"] in threads.STATES else None
    return {"session": thread["session"], "status": status,
            "progress": thread["progress"] if status not in (None, "done") else None}


class EpisodesMixin:
    def _stored_episodes(self, read=False):
        """With chat and the daily brief off, the store's, for this request alone; read: through the lists."""
        server = self.server
        if server.episodes is not None or server.memory is None:
            return server.episodes
        return Episodes(server.memory.db, lock=server.memory.lock, blacklist=server.stored_blacklist() if read else None)

    def _episodes_day(self, day):
        episodes = self._stored_episodes(read=True)
        if episodes is None:
            return self.json(503, {"error": "no_episodes"})
        date = datetime.date.fromisoformat(day)
        controller = self.server.character_agent
        allowed = lambda row: controller._permitted('episodes',row) if controller else self.server.page_text_allowed()
        rows = [_episode_json(e) for e in episodes.day(date) if allowed(e)]
        if controller is None and not self.server.page_text_allowed():
            return self.json(200, {'date':day,'enabled':False,'episodes':[],'threads':[]})
        work = self.server.worklog
        summaries = [row for row in (work.sessions_on(day) if work is not None and controller else [])
                     if row["state"] == "completed" and controller._permitted("sessions", row)]
        merged = threads.merge(threads.summary_rows(summaries))[:DAY_THREADS]
        self.json(200, {"date": day, "enabled": True, "episodes": rows, "threads": [_thread_json(t) for t in merged]})

    def _episode_evidence(self, raw_id):
        server = self.server
        if server.episodes is None:
            return self.json(503, {"error": "no_episodes"})
        episode = server.episodes.get(int(raw_id)) if EPISODE_ID.fullmatch(raw_id) else None
        if episode is None:
            return self.json(404, {"error": "unknown_episode"})
        if server.character_agent:
            controller = server.character_agent
            if not controller._permitted('episodes',episode): return self.json(403, {'error':'source_permission_revoked'})
            run = controller.memory_journal.get(episode['run_id'])
            raw = run['detail'].get('request') if run and run['detail'] else None
            try: request = json.loads(raw) if isinstance(raw, str) and raw else None
            except ValueError: request = None
            if not isinstance(request, dict): return self.json(410, {'error':'evidence_expired'})
            sources = request.get('evidence',{}).get('evidence',{}).get('sources',[])
            by_id = {item['source_id']:item for item in sources}
            ids = list(dict.fromkeys(v for t in episode['threads'] for v in t.get('evidence',[])))
            lines = [{'n':n+1, 'tag':by_id[v]['kind'], 'text':json.dumps(by_id[v],ensure_ascii=False)} for n,v in enumerate(ids) if v in by_id]
            return self.json(200, {'lines':lines,
                'run':{'backend':run['backend'],'model':run['model'],'attempt':1,
                    'duration_ms':round(((run['finished_at'] or run['started_at'])-run['started_at'])*1000),
                    'outcome':run['state'],'reasons':[]}})
        if not server.page_text_allowed(): return self.json(403, {'error':'page_text_off'})
        self.json(410, {"error": "evidence_expired"})

    def _summary_runs(self, day):
        kinds = parse_qs(urlparse(self.path).query).get("kinds", ["memory_extract"])[0].split(",")
        if any(kind not in RUN_KINDS for kind in kinds):
            return self.json(400, {"error": "invalid_kinds"})
        controller = self.server.character_agent
        if controller is None or controller.memory_journal is None:
            return self.json(503, {'error':'no_memory_journal'})
        start = datetime.datetime.combine(datetime.date.fromisoformat(day), datetime.time())
        runs = controller.memory_journal.index(start.timestamp(), (start+datetime.timedelta(days=1)).timestamp(), kinds)
        self.json(200, {"date": day, "runs": [{**run, **{key: None if run[key] is None else wall(run[key])
                                                          for key in ("started_at", "span_start", "span_end")}}
                                               for run in runs]})

    def _episode_delete(self, episode_id):
        episode_id = int(episode_id)
        server = self.server
        episodes = self._stored_episodes()
        if episodes is None:
            return self.json(503, {"error": "no_episodes"})
        if not episodes.delete([episode_id]):
            return self.json(404, {"error": "unknown_episode"})
        facts = server._forget_derived([episode_id])
        briefs = getattr(server.character_agent, "observation_briefs", None)
        if briefs is not None:
            briefs.forget_gone_episodes()
        elif server.memory is not None:
            self._forget_stored_briefs((GONE_EPISODE,))
        checkpoint(episodes)
        self.json(200, {"deleted": 1, "facts": len(facts)})
