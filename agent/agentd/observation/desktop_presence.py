"""Small desktop read model. No transcripts, tool arguments or model reasoning."""
import logging
import time

from sessions.events import tool_category
from sessions.registry import DESKTOP_DONE_SECONDS, agent_state, own_app_wait
from infra.loop_failures import LoopFailures

LOG = logging.getLogger(__name__)
# character tools TOOL_CATEGORIES does not know
CHARACTER_TOOLS = {'knowledge_read': 'read', 'knowledge_search': 'search'}
# what waits on the user or is unseen; the desktop shows no other session
STATUSES = ('needs_you', 'error', 'done')
SESSIONS_SHOWN = 8
REMINDERS_SHOWN = 5


def _reminders(commitments, now):
    t = time.localtime(now)
    today = time.mktime((t.tm_year, t.tm_mon, t.tm_mday, 0, 0, 0, 0, 0, -1))
    tomorrow = time.mktime((t.tm_year, t.tm_mon, t.tm_mday + 1, 0, 0, 0, 0, 0, -1))
    return [{'due_at': c['due_at'], 'state': c['state']}
            for c in commitments.list(('armed', 'triggered'))
            if c['due_at'] is not None and c['due_at'] < tomorrow and (c['due_at'] >= today or c['state'] == 'triggered')]


def _titled(rows):
    """The newest 3 rows' titles, null for one the page words, and how many more there are."""
    rows = sorted(rows, key=lambda row: -row['since'])
    return [{'title': row['title'] and ' '.join(row['title'].split())[:80]} for row in rows[:3]], max(0, len(rows) - 3)


def _session_rows(server):
    with server.registry.cv:
        registry = server.registry.snapshot()
        retired = list(server.registry.desktop_retired.values())
    manager = server.sessions
    native = manager.native_ids() if manager else {}
    hooks, sessions, observed_waiting = {}, [], 0
    for row in registry['sessions'] + retired:
        if row['source'] == 'claude' and row['session_id'] in native:
            hooks[native[row['session_id']].session_id] = row
            continue
        if server._session_hidden(row):
            continue
        own_app = own_app_wait(row) is not None
        if own_app:
            observed_waiting += 1
        state, updated = row['effective_state'], row['since']
        if state == 'idle' and row.get('completed_at') is not None:
            state, updated = 'done', row['completed_at']
        elif state == 'idle' and row.get('failed_at') is not None:
            state, updated = 'error', row['failed_at']
        elif state == 'stale':
            updated = row['observed_at']
        sessions.append({'id': row['display_session'], 'state': state, 'updated_at': updated, 'own_app': own_app})
    if manager:
        for session in list(manager.sessions.values()):
            row = session.to_dict()
            hook = hooks.get(row['session_id'], {})
            sessions.append({'id': row['session_id'],
                             'state': 'awaiting_approval' if hook.get('effective_state') == 'awaiting_approval' else row['state'],
                             'updated_at': row['updated_at'], 'own_app': False})
    return sessions, observed_waiting


def acknowledge(server, session_id, updated_at=None):
    with server.registry.cv:
        sessions, _ = _session_rows(server)
        row = next((s for s in sessions if s['id'] == session_id and s['state'] in ('done', 'error', 'stale')), None)
        if row is None or updated_at is not None and row['updated_at'] != updated_at:
            return False
        current = {s['id']: s['updated_at'] for s in sessions if s['state'] in ('done', 'error', 'stale')}
        kept = {key: at for key, at in server.registry.desktop_seen.items() if current.get(key) == at}
        server.registry.desktop_seen = {**kept, session_id: row['updated_at']}
        return True


def snapshot(server, now=None):
    now = time.time() if now is None else now
    sessions, observed_waiting = _session_rows(server)
    work = [{'effective_state': s['state'], 'since': s['updated_at']} for s in sessions]
    character_id = server.character_state().get('character_id') or server.character
    role = {'state': 'idle', 'tool': None, 'run_id': None, 'since': None, 'background': [],
            'body': {'activity': server.registry.activity, 'mood': server.registry.mood}}
    controller = server.character_agent
    from character_agent.services.embodiment import project
    run = project(controller.store, character_id, now) if controller else None
    jobs = getattr(controller, 'jobs', None)
    if run:
        titles = {job['run_id']: job['title'] for job in jobs.store.list(states=('running',), limit=None)} if jobs else {}
        tool = run['tool_name'] if run['state'] == 'running_tool' else None
        role.update(state=run['state'], tool=CHARACTER_TOOLS.get(tool) or tool_category(tool), run_id=run['run_id'], since=run['since'],
                    background=[{'run_id': r['run_id'], 'title': ' '.join(titles.get(r['run_id'], '').split())[:80] or None}
                                for r in run['background']])
        ended_at = controller.store.get(run['run_id'])['ended_at'] if run['state'] in ('done', 'error') else None
        work.append({'effective_state': run['state'], 'since': ended_at or run['since']})
    elif server._mouth_lock.locked() or server._streaming_lines > 0:
        role['state'] = 'thinking'
    questions, approvals = [], []
    interactions = getattr(controller, 'interactions', None)
    if interactions:
        for row in interactions.list():
            if row['kind'] == 'question' and row['state'] == 'pending':
                questions.append({'title': row['data']['questions'][0]['question'], 'since': row['created_at']})
            elif row['kind'] == 'approval' and row['state'] == 'pending':
                approvals.append({'title': None, 'since': row['created_at']})
    asking = set()
    with server.broker.cv:
        for row in reversed(server.broker.pending()):  # two of one clock tick stay newest first too
            approvals.append({'title': (row['tool_name'] or row['kind']) + ': ' + (row['tool_summary'] or ''),
                              'since': row['created_at']})
            asking.add(row['display_session'])
    seen, shown = server.registry.desktop_seen, []
    for row in sessions:
        status = 'needs_you' if row['id'] in asking or row['state'] in ('awaiting_approval', 'awaiting_input') else row['state']
        if status == 'needs_you' or status in ('done', 'error') and seen.get(row['id']) != row['updated_at'] \
                and now - row['updated_at'] < DESKTOP_DONE_SECONDS:
            shown.append({'id': row['id'], 'status': status, 'own_app': row['own_app'], 'updated_at': row['updated_at']})
    shown.sort(key=lambda s: (STATUSES.index(s['status']), -s['updated_at'], s['id']))
    deliveries = getattr(controller, 'deliveries', None)
    results = [{'title': row['title'], 'since': row['produced_at']}
               for row in (deliveries.pending(character_id=character_id) if deliveries else ())]
    waiting = [row['since'] for row in questions + approvals]
    pending = {}
    for kind, rows in (('questions', questions), ('approvals', approvals), ('results', results)):
        pending[kind], pending[kind + '_more'] = _titled(rows)
    reminders = _reminders(server.commitments, now) if server.commitments is not None else []
    pending['reminders'] = reminders[:REMINDERS_SHOWN]
    pending['observed_waiting'] = observed_waiting
    ritual = None
    if server.rituals is not None:
        server.ritual_check()  # brings /feed up to date first, so both name the same kind and since
        with server._ritual_lock:
            if server._ritual_kinds:
                ritual = {'kind': server._ritual_kinds[0], 'since': server._ritual_since}
    ended = [(row['effective_state'], row['since']) for row in work if row['effective_state'] in ('done', 'error')]
    agent = agent_state({'sessions': work}, waiting, ended, now)
    focus = server.focus.presence()
    return {'sampled_at': now, 'role': role, 'sessions': shown[:SESSIONS_SHOWN], 'pending': pending, 'ritual': ritual,
            # The page tells one failure or end from the next by its time; another state's moves with every tool.
            'agent': {'state': agent['state'], 'since': agent['since'] if agent['state'] in ('failed', 'done') else None},
            'focus': focus and {'until': focus['until']}, 'voice': {'muted': server.muted},
            'observation': {'active': server.attention is not None and not server.observation_paused()}}


class PresenceFeed:
    def __init__(self, server, interval=10.0, min_gap=0.25):
        self.server, self.interval, self.min_gap = server, interval, min_gap
        self._last = None
        self._poked = False

    def poke(self):
        feed = self.server.feed
        with feed.cv:
            self._poked = True
            feed.cv.notify_all()

    def check(self, now=None):
        server = self.server
        if server.resetting or server.closing:
            return None
        value = snapshot(server, now)
        shown = {k: v for k, v in value.items() if k != 'sampled_at'}
        if shown == self._last:
            return None
        self._last = shown
        # A reader needs only the newest: the replay keeps no older titles or thoughts, which a deletion may have taken.
        server.feed.redact(lambda item: {**item, 'data': {'seq': item['seq']}} if item.get('event') == 'presence' else item)
        return server.feed.publish('presence', value)

    def run(self, stopped):
        feed = self.server.feed
        failures = LoopFailures(LOG)
        while not stopped.is_set():
            with feed.cv:
                self._poked = False
                seen = feed.seq
            item = None  # the host only polls while /feed is down, so this loop must outlive a bad read
            with failures("desktop_presence.check"):
                item = self.check()
            if item is not None and item['seq'] == seen + 1:
                seen = item['seq']
            if stopped.wait(self.min_gap):
                return
            with feed.cv:
                if feed.seq == seen and not self._poked:
                    feed.cv.wait(self.interval)
