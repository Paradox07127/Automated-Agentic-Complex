"""Small desktop read model. No transcripts, tool arguments or model reasoning."""
import logging
import time

from character import doing as doing_now
from daemon.named_sessions import masked_names, session_state
from sessions.events import tool_category
from sessions.registry import BUSY, DESKTOP_DONE_SECONDS, agent_state, own_app_wait
from infra.loop_failures import LoopFailures

LOG = logging.getLogger(__name__)
# What a tool does, for the user to read; tool_category names the rest.
_KINDS = {
    'web': ('web_search', 'web_fetch', 'websearch', 'webfetch', 'fetch'),
    'recall': ('knowledge_search', 'knowledge_read', 'observation_changes', 'lore_read', 'coding_sessions'),
    'look': ('observation_image', 'desktop_status', 'desktop_observe'),
    'control': ('desktop_act', 'desktop_live'),
    'guide': ('desktop_show', 'desktop_wait_user'),
    'move': ('avatar_face', 'avatar_move'),
    'outfit': ('avatar_outfit', 'avatar_outfits_list'),
    'remember': ('memory_propose',),
    'schedule': ('timed',),
    'focus': ('focus_start', 'focus_extend', 'focus_skip_break', 'focus_stop', 'focus_status'),
    'dailies': ('game_dailies', 'game_dailies_setup'),
    'cards': ('card_table',),
    'dispatch': ('work_start', 'work_manage'),
    'read': ('artifact_read', 'artifact_read_previous', 'document_read'),
    'write': ('artifact_write',),
    'manual': ('app_capabilities_read', 'app_docs_search', 'app_docs_read', 'app_diagnostics_read'),
    'settings': ('app_guide_action', 'app_config_change'),
    'command': ('commandexecution',),
}
TOOL_KIND = {name: kind for kind, names in _KINDS.items() for name in names}
# models/usage.py PURPOSES -> the feature that works
TASKS = {'memory_extract': 'memory', 'worklog_fast': 'brief', 'worklog_deep': 'brief', 'observation_summary': 'screen_log',
         'thought': 'thought', 'letter': 'letter', 'repeat': 'habits', 'approval_check': 'check', 'user_vision': 'look'}
# what waits on the user or is unseen; the desktop shows no other session
STATUSES = ('needs_you', 'error', 'done')
SESSIONS_SHOWN = 8
REMINDERS_SHOWN = 5


def tool_kind(name):
    return TOOL_KIND.get(name and name.lower()) or tool_category(name)


def _reminders(timed, now):
    t = time.localtime(now)
    today = time.mktime((t.tm_year, t.tm_mon, t.tm_mday, 0, 0, 0, 0, 0, -1))
    tomorrow = time.mktime((t.tm_year, t.tm_mon, t.tm_mday + 1, 0, 0, 0, 0, 0, -1))
    return [{'id': c['id'], 'at': c['at'], 'state': c['state']} for c in timed.list(('on', 'due'))
            if c['does'] == 'tell' and c['at'] is not None and c['at'] < tomorrow and (c['at'] >= today or c['state'] == 'due')]


def _titled(rows):
    """The newest 3 rows' titles, null for one the page words, and how many more there are."""
    rows = sorted(rows, key=lambda row: -row['since'])
    return [{'title': row['title'] and ' '.join(row['title'].split())[:80]} for row in rows[:3]], max(0, len(rows) - 3)


def _session_rows(server):
    with server.registry.cv:
        registry = server.registry.snapshot()
        retired = list(server.registry.desktop_retired.values())
    names = masked_names(server) if server._signals_open() else {}
    manager = server.sessions
    native = manager.native_ids() if manager else {}
    hooks, sessions = {}, []
    for row in registry['sessions'] + retired:
        if row['source'] == 'claude' and row['session_id'] in native:
            hooks[native[row['session_id']].session_id] = row
            continue
        if server._session_hidden(row):
            continue
        state, updated = session_state(row)
        sessions.append({'id': row['display_session'], 'state': state, 'updated_at': updated,
                         'own_app': own_app_wait(row) is not None, 'agent': row['source'], 'title': names.get(row['display_session'])})
    if manager:
        for session in list(manager.sessions.values()):
            row = session.to_dict()
            hook = hooks.get(row['session_id'], {})
            sessions.append({'id': row['session_id'],
                             'state': 'awaiting_approval' if hook.get('effective_state') == 'awaiting_approval' else row['state'],
                             'updated_at': row['updated_at'], 'own_app': False, 'agent': row['target'], 'title': row['title']})
    return sessions


def _activity(server):
    """What her body does, for the user to read; null when that is nothing to tell."""
    spatial = server.spatial
    if (busy := doing_now.body(spatial)) is not None:
        return busy
    chosen, doing = server.registry.activity, spatial.doing()
    if chosen == 'sleep':
        return 'sleep'
    # The behavior tick's "think" is her pose beside work that runs, not a thought of hers.
    return 'accompany' if chosen == 'think' and doing in (None, 'sit', 'window_top') else doing


def _agents(sessions):
    """The coding agents at work, by name. Not what each does: that changes with every tool."""
    found = {}
    for row in sorted(sessions, key=lambda row: -row['updated_at']):
        if row['state'] in BUSY or row['state'] == 'running':
            found.setdefault(row['agent'], []).append(row)
    return [{'agent': agent, 'sessions': len(rows), 'session_id': rows[0]['id'] if len(rows) == 1 else None,
             'titles': sorted(' '.join(row['title'].split())[:80] for row in rows if row['title'])[:3]}
            for agent, rows in sorted(found.items())]


def _tasks(server):
    """Her features that work now and have no run of hers."""
    # 一起看 shows all the while it goes on, not only while a model looks.
    running = {TASKS[purpose] for purpose in server.usage.running() - {'watch'}} if server.usage else set()
    if server.motion and server.motion.generating():
        running.add('motion')
    if server.mocap and server.mocap.analyzing():
        running.add('capture')
    return sorted(running)


def _dailies(server):
    """How far the dailies under way are, by game."""
    runs = [(name, run.public()) for name, game in server.dailies.items() if (run := game.current())]
    return [{'game': name, 'task': next((task['name'] for task in run['tasks'] if task['state'] == 'running'), None),
             'done': run['done'], 'total': run['total'], 'stopping': run['stop_asked']} for name, run in runs]


def acknowledge(server, session_id, updated_at=None):
    with server.registry.cv:
        sessions = _session_rows(server)
        row = next((s for s in sessions if s['id'] == session_id and s['state'] in ('done', 'error', 'stale')), None)
        if row is None or updated_at is not None and row['updated_at'] != updated_at:
            return False
        current = {s['id']: s['updated_at'] for s in sessions if s['state'] in ('done', 'error', 'stale')}
        kept = {key: at for key, at in server.registry.desktop_seen.items() if current.get(key) == at}
        server.registry.desktop_seen = {**kept, session_id: row['updated_at']}
        return True


def snapshot(server, now=None):
    now = time.time() if now is None else now
    sessions = _session_rows(server)
    work = [{'effective_state': s['state'], 'since': s['updated_at']} for s in sessions]
    character_id = server.character
    role = {'state': 'idle', 'tool': None, 'run_id': None, 'since': None, 'background': [], 'failed': [],
            'body': {'activity': _activity(server), 'mood': server.registry.mood, 'mood_why': server.mood.why()}}
    controller = server.character_agent
    from character_agent.services.embodiment import failures, project
    run = project(controller.store, character_id, server.broker.pending(), now) if controller else None
    jobs = getattr(controller, 'jobs', None)
    for row in failures(controller.store, character_id, now - DESKTOP_DONE_SECONDS) if controller else []:
        job = jobs.store.by_run(row['run_id']) if jobs else None
        role['failed'].append({**row, 'job_id': job['job_id'] if job else None})
    if run:
        titles = {job['run_id']: job['title'] for job in jobs.store.list(states=('running',), limit=None)} if jobs else {}
        tool = run['tool_name'] if run['state'] == 'running_tool' else None
        role.update(state=run['state'], tool=tool_kind(tool), run_id=run['run_id'], since=run['since'],
                    background=[{'run_id': r['run_id'], 'title': ' '.join(titles.get(r['run_id'], '').split())[:80] or None,
                                 'tool': tool_kind(r['tool_name'])}
                                for r in run['background']])
        ended_at = controller.store.get(run['run_id'])['ended_at'] if run['state'] in ('done', 'error') else None
        work.append({'effective_state': run['state'], 'since': ended_at or run['since']})
    elif server._mouth_lock.locked() or server._streaming_lines > 0:
        role['state'] = 'thinking'
    questions, approvals = [], []
    interactions = getattr(controller, 'interactions', None)
    if interactions:
        for row in controller.open_questions():
            questions.append({'title': row['data']['questions'][0]['question'], 'since': row['created_at']})
    asking = set()
    with server.broker.cv:
        for row in reversed(server.broker.pending()):  # two of one clock tick stay newest first too
            approvals.append({'title': None if row['work'] else (row['tool_name'] or row['kind']) + ': ' + (row['tool_summary'] or ''),
                              'since': row['created_at']})
            asking.add(row['display_session'])
    seen, shown = server.registry.desktop_seen, []
    for row in sessions:
        status = 'needs_you' if row['id'] in asking or row['state'] in ('awaiting_approval', 'awaiting_input') else row['state']
        if status == 'needs_you' or status in ('done', 'error') and seen.get(row['id']) != row['updated_at'] \
                and now - row['updated_at'] < DESKTOP_DONE_SECONDS:
            shown.append({'id': row['id'], 'status': status, 'own_app': row['own_app'], 'updated_at': row['updated_at']})
    shown.sort(key=lambda s: (STATUSES.index(s['status']), -s['updated_at'], s['id']))
    waiting = [row['since'] for row in questions + approvals]
    pending = {}
    for kind, rows in (('questions', questions), ('approvals', approvals)):
        pending[kind], pending[kind + '_more'] = _titled(rows)
    reminders = _reminders(server.timed, now) if server.timed is not None and not server._reminders_off() else []
    pending['reminders'] = reminders[:REMINDERS_SHOWN]
    # what is stuck until the user answers; an approval and the session it holds are one
    pending['waiting'] = len(waiting) + sum(s['status'] == 'needs_you' and s['id'] not in asking for s in shown)
    ended = [(row['effective_state'], row['since']) for row in work if row['effective_state'] in ('done', 'error')]
    agent = agent_state({'sessions': work}, waiting, ended, now)
    return {'sampled_at': now, 'role': role, 'agents': _agents(sessions), 'tasks': _tasks(server),
            'sessions': shown[:SESSIONS_SHOWN], 'pending': pending,
            # The page tells one failure or end from the next by its time; another state's moves with every tool.
            'agent': {'state': agent['state'], 'since': agent['since'] if agent['state'] in ('failed', 'done') else None},
            'focus': server.focus.presence(), 'dailies': _dailies(server), 'voice': {'muted': server.muted},
            'pilot': server.boarded.name if server.boarded is not None else None,
            'answering': getattr(server.pilot, 'name', None)}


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
        if server.closing:
            return None
        value = snapshot(server, now)
        server.visitor.presence(value)
        shown = {k: v for k, v in value.items() if k != 'sampled_at'}
        if shown == self._last:
            return None
        self._last = shown
        # A reader needs only the newest: the replay keeps no older titles or thoughts, which a deletion may have taken.
        server.feed.redact(lambda item: {**item, 'data': {'seq': item['seq']}} if item.get('event') == 'presence' else item)
        item = server.feed.publish('presence', value)
        server.mood_bubble.presence(value, server.registry.activity)
        return item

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
