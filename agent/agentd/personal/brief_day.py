"""Local calendar-day statistics for the daily brief."""
from bisect import bisect_right
from collections import Counter
from datetime import date, datetime, time, timedelta
import hashlib
import json
import math

import c1
from infra import plugins
from observation.attention import CHROMIUM, RETENTION, ROLLUP_RETENTION, _union
from observation.blacklist import HIDDEN
from personal.history import HEARD
from voice.speech import SAMPLE_RATE


NEED = {'done': ('agent', 'code'), 'err': (), 'turn': (), 'line': (), 'fg': ('scr',),
        'say': (), 'motion': (), 'touch': (), 'voice': ('voice',), 'mem': (), 'cost': (),
        'code': ('code',), 'shot': ('shot',), 'mask': ('scr', 'shot'), 'rem': ()}
STANCES = ('sit', 'sit_window', 'stand', 'walk')  # Spatial.stance
PLACES = 12  # her.places rows
AWAY_LISTED = 30 * 60  # seconds away from the computer before a span is listed in focus.away
CLIPS = 10  # clip rows of her.clips and of a range
RANGE_DAYS = 31  # the most days GET /brief/range reads
# A trace event is stored after its t_wall; this much earlier allows for a producer clock running ahead.
STORED_EARLY = 86400


def _error(kind, ident, at, title=None, reason=None, **ids):
    """One row of `errors`: what failed, when, and the ids a page opens it by."""
    return {'kind': kind, 'id': ident, 'at': at, 'title': title, 'reason': reason,
            **{key: ids.get(key) for key in ('task_id', 'run_id', 'turn_id', 'trace_id', 'session_id')}}


def _counts(counts, limit=None, labels={}):
    return [{'key': key, 'label': labels.get(key, key), 'count': count} for key, count in counts.most_common(limit)]


def _motion_names(server):
    """Action id and clip -> the action's name in the current character's actions.json; {} without a package."""
    try:
        root = server.characters.package(server.character).root
    except ValueError:
        return {}
    names = {}
    path = root / 'animation' / 'actions.json'
    if path.is_file():
        for action in json.loads(path.read_text(encoding='utf-8'))['actions']:
            if action.get('name'):
                for key in (action['id'], *(action.get('clips') or [])):
                    names.setdefault(key, action['name'])
    return names


def _focus(server, enabled, sites_allowed, since, start, end, add):
    focus = {'enabled': enabled, 'away_min': 0, 'longest': None, 'pauses': [], 'apps': [], 'sites': [], 'away': []}
    if not enabled:
        return focus
    pauses = ((max(a, start), min(b, end)) for a, b in server._pauses + server._meetings)
    focus['pauses'] = [list(span) for span in _union((a, b) for a, b in pauses if b > a)]
    attention = server.attention
    if attention is None:
        return focus
    active, away = [], []
    for a, b, status in attention.afk_runs(since, end):
        if status == 'not-afk' and b > max(a, start):
            active.append((max(start, a), b))
        elif status == 'afk':
            focus['away_min'] += max(0, b - max(a, start)) / 60
            if b > max(a, start):
                away.append((max(a, start), b))
        while a < b:
            local = datetime.fromtimestamp(a)
            boundary = a + 3600 - local.minute * 60 - local.second - local.microsecond / 1e6
            stop = min(b, boundary)
            add('fg', a, (stop - a) / 60 if status == 'not-afk' else 0)
            a = stop
    focus['away'] = [[a, b] for a, b in _union(away) if b - a >= AWAY_LISTED]
    active = _union(active)
    if not active:
        return focus
    a, b = max(active, key=lambda span: span[1] - span[0])
    focus['longest'] = {'start': a, 'minutes': (b - a) / 60}
    with attention.lock:
        windows = attention.db.execute(
            "SELECT start,duration,json_extract(data,'$.app'),json_extract(data,'$.bundle_id'),"
            "json_extract(data,'$.url_host'),json_extract(data,'$.incognito'),json_extract(data,'$.title')"
            " FROM events WHERE bucket='window'"
            " AND start<? AND start+duration>? ORDER BY start", (end, start)).fetchall()
        sites = attention._range('browser', start, end) if sites_allowed else []

    def overlaps(a, b, spans, ends):
        i = bisect_right(ends, a)
        while i < len(spans) and spans[i][0] < b:
            x, y = spans[i]
            yield max(a, x), min(b, y)
            i += 1

    apps, hosts = Counter(), Counter()
    ends = [b for _, b in active]
    browser_spans = []
    for a, duration, app, bundle, host, private, title in windows:
        if not app or app == HIDDEN['app'] or duration <= 0 \
                or attention.blacklist.hides({'app': app, 'bundle_id': bundle, 'url_host': host,
                                              'title': title}):  # blacklisted since
            continue
        for x, y in overlaps(a, a + duration, active, ends):
            apps[app] += y - x
            if private or not sites_allowed:
                continue
            # C12 only supplies a Chrome/Edge host after ruling out private browsing. Safari cannot do that.
            if host and bundle in ('com.google.Chrome', 'chrome.exe', 'msedge.exe'):
                if host != HIDDEN['app'] and not attention.blacklist.hides_domain(host):
                    hosts[host] += y - x
            elif bundle in CHROMIUM or bundle in ('chrome.exe', 'msedge.exe', 'brave.exe'):
                browser_spans.append((x, y))
    browser_spans = _union(browser_spans)
    browser_ends = [b for _, b in browser_spans]
    for a, b, data in sites:
        host = data.get('url_host')
        if host and host != HIDDEN['app'] and not data.get('incognito') and data.get('window_focused', True) \
                and data.get('visible', True) and not attention.blacklist.hides(data):
            for x, y in overlaps(a, b, browser_spans, browser_ends):
                if y > x:
                    hosts[host] += y - x
    focus['apps'] = [{'name': name, 'minutes': s / 60} for name, s in apps.most_common(6)]
    focus['sites'] = [{'host': host, 'minutes': s / 60} for host, s in hosts.most_common(6)]
    return focus


def _agent_tools(agent, enabled, since, start, stop, end, failed):
    """failed: gets run_id -> its `errors` row for each run that failed before stop."""
    tools = {'enabled': enabled, 'by_name': [], 'files_changed': 0, 'run_minutes': 0, 'asked': 0}
    if not enabled or agent is None:
        return tools
    store = agent.store
    with store.lock:
        for run_id, task_id, error, began, ended, state in store.db.execute(
                "SELECT run_id,task_id,json_extract(result,'$.error'),started_at,ended_at,state FROM character_runs"
                ' WHERE started_at<? AND (ended_at>=? OR ended_at IS NULL) AND NOT run_is_retiring(run_id)', (stop, since)):
            if ended is not None and ended < stop and state == 'failed':
                failed[run_id] = _error('run', run_id, ended, reason=error, task_id=task_id, run_id=run_id)
            tools['run_minutes'] += max(0, min(ended if ended is not None else end, end) - max(began, start)) / 60
        names = Counter(dict(store.db.execute(
            "SELECT json_extract(metadata,'$.tool') AS tool,COUNT(*) FROM character_run_events"
            " WHERE kind='tool_started' AND at>=? AND at<? AND NOT run_is_retiring(run_id) GROUP BY tool", (start, stop))))
        tools['by_name'] = _counts(names)
        tools['asked'] = store.db.execute(
            'SELECT COUNT(*) FROM character_interactions WHERE created_at>=? AND created_at<? '
            'AND NOT run_is_retiring(run_id) AND NOT conversation_is_retiring(conversation_id)', (start, stop)).fetchone()[0]
        writes = store.db.execute(
            "SELECT run_id,json_extract(metadata,'$.tool_call_id') FROM character_run_events"
            " WHERE kind='tool_finished' AND json_extract(metadata,'$.tool')='artifact_write' AND at>=? AND at<?"
            " AND NOT run_is_retiring(run_id)",
            (start, stop)).fetchall()
    if writes and agent.workspace is not None:
        files = set()
        with agent.workspace.lock:
            for run_id, call_id in writes:
                # Workspace hashes the run id and the runtime's run-prefixed call id as its receipt key.
                effect = hashlib.sha256(f'{run_id}:{run_id}:{call_id}'.encode()).hexdigest()
                row = agent.workspace.db.execute(
                    "SELECT json_extract(receipt,'$.absolute_path') FROM effects WHERE id=? AND state='committed'",
                    (effect,)).fetchone()
                if row:
                    files.add(row[0])
        tools['files_changed'] = len(files)
    return tools


def _coding_sessions(server, rows, since, stop, add, errors):
    """errors: gets the `errors` row of each session that ended in error."""
    first = {}

    def activity(source, ident, at):
        if at is not None and since <= at < stop:
            key = (source, ident, date.fromtimestamp(at))
            first[key] = min(first.get(key, at), at)

    terminals = set()
    own_ends = []
    for source, ident, title, began, updated, state in rows(
            'SELECT target,COALESCE(native_id,session_id),title,started_at,updated_at,state FROM own_sessions'
            ' WHERE updated_at>=? AND started_at<?', (since, stop)):
        activity(source, ident, began)
        activity(source, ident, updated)
        if since <= updated < stop and state in ('done', 'error'):
            own_ends.append((source, ident, updated, state, title))
    for source, ident, at in rows(
            'SELECT s.target,COALESCE(s.native_id,s.session_id),MIN(l.ts) FROM own_session_lines l'
            " JOIN own_sessions s USING(session_id) WHERE l.ts>=? AND l.ts<? GROUP BY l.session_id,date(l.ts,'unixepoch','localtime')",
            (since, stop)):
        activity(source, ident, at)
    paused = server.observation_paused()
    if not paused and plugins.on('screen_awareness') and server.attention is not None:
        with server.attention.lock:
            observed = server.attention.db.execute(
                "SELECT app,label,MIN(ts) FROM events_raw WHERE kind IN ('agent','prompt') AND label IS NOT NULL"
                " AND app IN ('claude','codex') AND ts>=? AND ts<? GROUP BY app,label,date(ts,'unixepoch','localtime')",
                (since, stop)).fetchall()
        for source, ident, at in observed:
            activity(source, ident, at)
        observations = server.character_agent.observations if server.character_agent else None
        if observations is not None:
            for at, epoch, requires, raw in rows(
                    "SELECT at,consent_epoch,requires,metadata FROM observation_frames WHERE character_id=? AND at>=? AND at<?"
                    " AND origin='input_event' AND json_extract(metadata,'$.kind')='live_hook'",
                    (server.character, since, stop)):
                meta = json.loads(raw)
                if observations._allowed_row({'character_id': server.character, 'consent_epoch': epoch,
                                              'requires': json.loads(requires), 'metadata': meta}):
                    activity(meta['app'], meta['label'], at)
    if not paused:
        with server.registry.cv:
            for session in server.registry.sessions.values():
                activity(session.source, session.session_id, session.started_at)
                activity(session.source, session.session_id, session.last_event)
            for outcome in server.registry.outcomes:
                at, source, ident, kind = outcome['ts'], outcome['source'], outcome['session_id'], outcome['kind']
                if kind in ('expired', 'replay_dropped') or not since <= at < stop:
                    continue
                activity(source, ident, at)
                if kind in ('error', 'tool_failure'):
                    # A tool failure that puts the session in error has two outcomes at the same instant.
                    terminals.add((source, ident, at))
    failed = {(source, ident, date.fromtimestamp(at)) for source, ident, at in terminals}
    for source, ident, at in terminals:
        errors.append(_error('session', f'{source}:{ident}', at, reason='error', session_id=f'{source}:{ident}'))
    for source, ident, at, kind, title in own_ends:
        if kind != 'error':
            add('done', at)
        elif (source, ident, date.fromtimestamp(at)) not in failed:
            errors.append(_error('session', f'{source}:{ident}', at, title, 'error', session_id=f'{source}:{ident}'))
    for at in first.values():
        add('code', at)


def _failed_turns(rows, since, stop, runs, errors):
    """Each turn whose turn.settled failed before stop. A conversation turn is a `turn` row that takes the place of
    its failed run's row; a background job's adds its trace to its run's row, or is a `turn` row without one."""
    for turn_id, trace_id, wall, code, source in rows(
            "SELECT s.turn_id,s.trace_id,s.t_wall,json_extract(s.event,'$.attrs.error_code'),"
            "(SELECT json_extract(i.event,'$.attrs.source') FROM trace_events i"
            "  WHERE i.trace_id=s.trace_id AND i.kind='input.received' LIMIT 1)"
            " FROM trace_events s WHERE s.kind='turn.settled' AND s.status='failed' AND s.stored_at>=?"
            " AND julianday(s.t_wall)>=julianday(?,'unixepoch') AND julianday(s.t_wall)<julianday(?,'unixepoch')",
            (since - STORED_EARLY, since, stop)):
        run = runs.get(turn_id)
        if source == 'background' and run is not None:
            run['trace_id'] = trace_id
            continue
        if run is not None:
            del runs[turn_id]
        errors.append(_error('turn', turn_id, datetime.fromisoformat(wall).timestamp(), reason=code,
                             task_id=run and run['task_id'], run_id=run and turn_id, turn_id=turn_id, trace_id=trace_id))


def _traces(rows, switches, spatial, since, start, stop, now, add):
    """(clip counts, her.desk rows by key, {places, quiet, masked})."""
    motions, places, masked = Counter(), Counter(), Counter()
    seated, seat_spans, window_seats, dispatched = {}, [], {}, {}
    quiet, held = [], {}
    seats = give_way = 0
    kinds = ['motion.started', 'behavior.receipt', 'behavior.dispatched', 'pause.changed', 'meeting.changed']
    if switches['voice']:
        kinds.append('speech.finished')
    if switches['scr'] or switches['shot']:
        kinds.append('egress.checked')
    for kind, wall, raw in rows(
            f"SELECT kind,t_wall,json_extract(event,'$.attrs') FROM trace_events WHERE kind IN ({','.join('?' * len(kinds))})"
            " AND stored_at>=? AND julianday(t_wall) BETWEEN julianday(?,'unixepoch') AND julianday(?,'unixepoch')"
            " AND (julianday(t_wall)<=julianday(?,'unixepoch') OR"
            "      (kind='behavior.receipt' AND json_extract(event,'$.attrs.behavior_type') IN ('sit','climb_window_top')))"
            " ORDER BY julianday(t_wall),id", (*kinds, since - STORED_EARLY, since, now, stop)):
        at = datetime.fromisoformat(wall).timestamp()
        attrs = json.loads(raw)
        if kind == 'behavior.dispatched' and attrs['behavior_type'] in ('sit', 'climb_window_top') \
                and attrs.get('target_kind') == 'window':
            window_seats[attrs['behavior_id']] = 'renews' in attrs
        if kind == 'behavior.receipt' and attrs['behavior_id'] in window_seats:
            phase, ident = attrs['phase'], attrs['behavior_id']
            if phase == 'running' and at < stop and ident not in seated:
                seated[ident] = at
                seats += at >= start and not window_seats[ident]  # a renewed sit is the same sit down
            elif phase in c1.ENDED and ident in seated:
                a, b = max(start, seated.pop(ident)), min(stop, at)
                if b > a:
                    seat_spans.append((a, b))
        if kind in ('pause.changed', 'meeting.changed'):
            key = 'pause' if kind == 'pause.changed' else 'meeting'
            if key in held:
                a, b = held.pop(key)
                quiet.append((key, a, min(at, b)))
            if kind == 'pause.changed':
                until = attrs['until'] and datetime.fromisoformat(attrs['until']).timestamp()
            else:
                until = math.inf if attrs['on'] else None
            if until is not None and until > at:
                held[key] = (at, until)
            continue
        if not since <= at < stop:
            continue
        if kind == 'motion.started':
            add('motion', at)
            if at >= start:
                motions[attrs['clip']] += 1
        elif kind == 'speech.finished':
            add('voice', at, attrs['total_samples'] / SAMPLE_RATE)
        elif kind == 'egress.checked':
            add('mask', at, attrs['redactions'])
            if at >= start:
                masked.update(attrs.get('kinds') or {})
        elif kind == 'behavior.dispatched':
            if 'renews' not in attrs:
                dispatched[attrs['behavior_id']] = (attrs['behavior_type'], attrs.get('target_kind'), attrs.get('variant'))
        elif attrs['phase'] == 'running' and attrs['behavior_id'] in dispatched:
            # A place counts once the renderer runs it, not when it is sent.
            place = dispatched.pop(attrs['behavior_id'])
            if at >= start:
                places[place] += 1
        elif attrs['phase'] == 'cancelled' and attrs['reason'] == 'give_way' and at >= start:
            give_way += 1
    spans = [(key, max(a, start), min(b, now, stop)) for key, a, b in quiet + [(k, *span) for k, span in held.items()]]
    if seated:
        for behavior in spatial.running():
            began = seated.get(behavior['behavior_id'])
            if began is not None:
                seat_spans.append((max(began, start), min(now, stop)))
    desk = {}
    if seats or seat_spans:
        desk['window_top'] = {'key': 'window_top', 'label': '停靠窗口顶部', 'count': seats,
                              'minutes': sum(b - a for a, b in _union(seat_spans)) / 60}
    if give_way:
        desk['give_way'] = {'key': 'give_way', 'label': '避让前台窗口', 'count': give_way, 'minutes': None}
    seen = {'places': [{'type': kind, 'target': target, 'variant': variant, 'count': count}
                       for (kind, target, variant), count in places.most_common(PLACES)],
            'quiet': [{'kind': key, 'start': a, 'end': b} for key, a, b in sorted(spans, key=lambda s: s[1]) if b > a],
            'masked': [{'key': key, 'count': count} for key, count in masked.most_common()],
            'seats': [{'start': a, 'end': b} for a, b in _union(seat_spans)]}
    return motions, desk, seen


def _desk_log(rows, running, since, start, stop, end, add):
    """character.desk_log's rows: her.touch, the edge and greet rows of her.desk, and on_desk_min."""
    touch, spans = dict.fromkeys(('pat', 'pinch', 'drag', 'wheel'), 0), {'visible': [], 'edge': []}
    greets = edges = 0
    for row, kind, at, until in rows('SELECT id,kind,at,until FROM desk_log WHERE at<? AND COALESCE(until,at)>=?'
                                     ' ORDER BY at,id', (stop, since)):
        if kind == 'greet':
            greets += at >= start
        elif kind in touch:
            add('touch', at)
            if at >= start:
                touch[kind] += 1
        else:
            a, b = max(at, start), min(end if row in running else until, end)
            if b > a:
                spans[kind].append((a, b))
            if kind == 'edge':
                edges += at >= start
    desk = {}
    if edges or spans['edge']:
        desk['edge'] = {'key': 'edge', 'label': '停靠屏幕边缘', 'count': edges,
                        'minutes': sum(b - a for a, b in _union(spans['edge'])) / 60}
    if greets:
        desk['greet'] = {'key': 'greet', 'label': '欢迎交互', 'count': greets, 'minutes': None}
    on_desk = sum(b - a for a, b in _union(spans['visible'])) / 60 if spans['visible'] else None
    return touch, desk, on_desk


def _switches(server):
    consent, _ = server.consent.snapshot()
    read = plugins.on('screen_reading') and (consent['window_text'] or consent['page_text'])
    return {'scr': plugins.on('screen_awareness'), 'read': read, 'sites': read and consent['page_text'],
            'shot': consent['screenshots'] or consent['background_screenshots'], 'code': plugins.on('coding_sessions') and consent['agent_sessions'],
            'agent': plugins.on('personal_agent'),
            'voice': server.speech is not None and not server.muted and server.character_voice_enabled}


def _rows(server):
    def rows(query, params):
        with server.memory.lock:
            return server.memory.db.execute(query, params).fetchall()
    return rows


def _outcomes(server, rows, switches, since, start, stop, end, add):
    """(`errors` rows from since, sorted, each also added as err; her.tools): what was done and what failed."""
    errors, runs = [], {}
    if switches['agent']:
        for at, state, task_id, title, reason, run_id in rows(
                "SELECT e.at,e.kind,e.task_id,t.title,json_extract(t.result_json,'$.reason'),"
                "json_extract(t.result_json,'$.run_id') FROM task_events e LEFT JOIN tasks t USING(task_id)"
                " WHERE e.kind IN ('succeeded','failed') AND e.at>=? AND e.at<?", (since, stop)):
            if state == 'succeeded':
                add('done', at)
            else:
                errors.append(_error('task', task_id, at, title, reason, task_id=task_id, run_id=run_id))
    tools = _agent_tools(server.character_agent, switches['agent'], since, start, stop, end, runs)
    if switches['code']:
        _coding_sessions(server, rows, since, stop, add, errors)
    _failed_turns(rows, since, stop, runs, errors)
    titles = dict(rows(f"SELECT task_id,title FROM tasks WHERE task_id IN ({','.join('?' * len(runs))})",
                       [run['task_id'] for run in runs.values()])) if runs else {}
    for run in runs.values():
        run['title'] = titles.get(run['task_id'])
    errors = sorted(errors + list(runs.values()), key=lambda e: e['at'])
    for error in errors:
        add('err', error['at'])
    return errors, tools


def _rollup(server, first, last):
    """AttentionStore.rollup of the local days first..last; None while the daily brief is off."""
    if server.tally is None or not plugins.on('daily_brief'):
        return None
    return server.tally.rollup(first.isoformat(), last.isoformat())


def _rolled(rollup, names):
    """(app category rows, her stance minutes, her stance minutes by local hour, clip rows) of a rollup; a category
    row's hours are its minutes in each local hour."""
    hours, clips = rollup
    minutes = Counter()
    hourly = {}
    for (_, hour, key), seconds in hours.items():
        minutes[key] += seconds / 60
        hourly.setdefault(key, [0] * 24)[hour] += seconds / 60
    categories = [{'key': key[4:], 'minutes': value, 'hours': hourly[key]}
                  for key, value in minutes.most_common() if key.startswith('app:')]
    stances = {stance: minutes[f'her:{stance}'] for stance in STANCES}
    stance_hours = {stance: hourly.get(f'her:{stance}', [0] * 24) for stance in STANCES}
    played = Counter()
    plays = Counter()
    for (_, clip), (count, seconds) in clips.items():
        plays[clip] += count
        played[clip] += seconds
    ranked = sorted(played, key=lambda clip: (-played[clip], -plays[clip], clip))[:CLIPS]
    return categories, stances, stance_hours, [{'key': clip, 'label': names.get(clip, clip), 'plays': plays[clip],
                                  'seconds': played[clip]} for clip in ranked]


def brief_day(server, day: date, now: float):
    since, start, tomorrow = (datetime.combine(day + timedelta(days=n), time.min).timestamp() for n in (-7, 0, 1))
    end = min(now, tomorrow)
    # Include an event exactly at now, while keeping tomorrow's midnight exclusive.
    stop = min(math.nextafter(now, math.inf), tomorrow)
    switches = _switches(server)
    items ={key: {'enabled': not need or any(switches[s] for s in need), 'today': 0,
                   'hours': None if key in ('mask', 'cost') else [0] * 24, 'avg7': None, 'yesterday': None}
             for key, need in NEED.items()}
    previous = {key: Counter() for key in items}

    def add(key, at, value=1):
        local = datetime.fromtimestamp(at)
        if at < start:
            previous[key][local.date()] += value
        else:
            item = items[key]
            item['today'] += value
            if item['hours'] is not None:
                item['hours'][local.hour] += value

    rows = _rows(server)
    lines, reasons, replied = {}, Counter(), 0
    for at, source, resume in rows(
            f"SELECT ended_at,source,resume_run_id FROM history_turns WHERE {HEARD} AND reply!=''"
            " AND source IN ('text','voice','gift','tap','ritual') AND ended_at>=? AND ended_at<?", (since, stop)):
        add('line', at)
        if source in ('text', 'voice') and resume is None:
            add('turn', at)
    for at, reply in rows(
            f"SELECT ended_at,reply FROM history_turns WHERE {HEARD} AND reply!='' AND source IN ('text','voice')"
            " AND resume_run_id IS NULL AND ended_at>=? AND ended_at<? ORDER BY ended_at DESC,id DESC LIMIT 1",
            (start, stop)):
        lines['reply'] = {'at': at, 'kind': 'reply', 'text': reply}
    for at, reason, text, outcome in rows(
            "SELECT shown_at,trigger,text,outcome FROM proactive_log WHERE channel='line' AND shown_at>=? AND shown_at<?"
            " ORDER BY shown_at,rowid", (since, stop)):
        add('say', at)
        add('line', at)
        if at >= start:
            reasons[reason] += 1
            answered = outcome == 'replied'
            replied += answered
            kind = 'self' if answered else 'miss'
            lines[kind] = {'at': at, 'kind': kind, 'text': text}

    for key, query in (
            ('mem', 'SELECT recorded_at FROM facts WHERE version=1 AND recorded_at>=? AND recorded_at<?'),
            ('rem', "SELECT due_at FROM commitments WHERE state!='cancelled' AND due_at>=? AND due_at<?"),
            ('shot', "SELECT settled_at FROM capture_budget WHERE state='sent' AND settled_at>=? AND settled_at<?")):
        if items[key]['enabled']:
            for at, in rows(query, (since, stop)):
                add(key, at)
    found = rows("SELECT recorded_at,text,state,source,evidence FROM facts WHERE version=1 AND state IN ('active','candidate')"
                 ' AND recorded_at>=? AND recorded_at<? ORDER BY recorded_at,id', (start, stop))
    with server.memory.lock:
        hidden = server.memory._judge([(source, evidence) for *_, source, evidence in found])
    memories = [{'at': at, 'text': text, 'pending': state == 'candidate'} for at, text, state, source, evidence in found
                if not hidden(source, evidence)]
    reminders = [{'title': title, 'due_at': at, 'state': state} for title, at, state in rows(
        "SELECT text,due_at,state FROM commitments WHERE state!='cancelled' AND due_at>=? AND due_at<?"
        ' ORDER BY due_at,id', (start, tomorrow))] if items['rem']['enabled'] else []
    for stored_day, cost in rows('SELECT day,SUM(cost_usd) FROM model_usage WHERE day BETWEEN ? AND ? GROUP BY day',
                                 (date.fromtimestamp(since).isoformat(), day.isoformat())):
        add('cost', datetime.fromisoformat(stored_day).timestamp(), cost)
    errors, tools = _outcomes(server, rows, switches, since, start, stop, end, add)
    focus = _focus(server, switches['scr'], switches['sites'], since, start, end, add)
    motions, desk, seen = _traces(rows, switches, server.spatial, since, start, stop, now, add)
    names = _motion_names(server)
    rollup = _rollup(server, day, day)
    categories, stances, stance_hours, clips = _rolled(rollup, names) if rollup is not None else ([], None, None, [])
    if rollup is not None and focus['enabled'] and start < now - RETENTION:
        # afk_runs no longer covers the whole day; the rollup's active seconds do.
        fg = items['fg']
        fg['hours'] = [0] * 24
        for (_, hour, key), seconds in rollup[0].items():
            if key == 'active':
                fg['hours'][hour] += seconds / 60
        fg['today'] = sum(fg['hours'])
    focus.update(categories=categories if focus['enabled'] else [], quiet=seen['quiet'] if focus['enabled'] else [])
    touch, logged, on_desk = _desk_log(rows, server.desk.running() if server.desk is not None else set(),
                                       since, start, stop, end, add)
    desk.update(logged)
    mood = rows('SELECT at,energy,valence FROM character_state_log WHERE character_id=? AND at>=? AND at<? ORDER BY at,id',
                (server.character, start, stop))
    for key, totals in previous.items():
        if totals:
            items[key]['avg7'] = sum(totals.values()) / 7
            items[key]['yesterday'] = totals.get(day - timedelta(days=1))
    her = {'said': {'total': items['say']['today'] + items['turn']['today'], 'self': items['say']['today'], 'replied': replied},
           'lines': [lines[k] for k in ('self', 'reply', 'miss') if k in lines], 'touch': touch,
           'why': _counts(reasons), 'motions': _counts(motions, 6, names),
           'desk': [desk[key] for key in ('window_top', 'edge', 'give_way', 'greet') if key in desk], 'tools': tools,
           'mood': [list(row) for row in mood], 'on_desk_min': on_desk,
           'places': seen['places'], 'clips': clips, 'states': stances, 'state_hours': stance_hours,
           'seats': seen['seats']}
    return {'date': day.isoformat(), 'partial': day == date.fromtimestamp(now), 'switches': switches,
            'items': items, 'focus': focus, 'her': her, 'errors': [e for e in errors if e['at'] >= start],
            'masked': seen['masked'], 'reminders': reminders, 'memories': memories}


def brief_range(server, first: date, last: date, now: float):
    """GET /brief/range: each local day first..last by hour, and the range's app categories, apps, her stances and
    clips. The apps come from attention's windows, which go after RETENTION: from apps_from on, None when no day has
    them. A day is recorded when it counts anything, or when the app ran that day (a desk_log or rollup row) and the
    day is not past history_retention, after which those rows go."""
    start, tomorrow = (datetime.combine(d, time.min).timestamp() for d in (first, last + timedelta(days=1)))
    end = min(now, tomorrow)
    stop = min(math.nextafter(now, math.inf), tomorrow)
    switches = _switches(server)
    days = {}
    for n in range((last - first).days + 1):
        day = first + timedelta(days=n)
        days[day] = {'date': day.isoformat(), 'recorded': False, 'active_min': [0] * 24, 'said': [0] * 24, 'tasks': [0] * 24,
                     'total': {'active_min': 0, 'said': 0, 'self': 0, 'replied': 0, 'done': 0, 'err': 0}}

    def add(key, at, value=1):
        local = datetime.fromtimestamp(at)
        row = days.get(local.date())
        if row is None:
            return
        if key in ('say', 'turn'):
            row['said'][local.hour] += value
            row['total']['said'] += value
            row['total']['self' if key == 'say' else 'replied'] += value
        elif key in ('done', 'err'):
            row['total'][key] += value
            if key == 'done':
                row['tasks'][local.hour] += value

    rows = _rows(server)
    for at, in rows(f"SELECT ended_at FROM history_turns WHERE {HEARD} AND reply!='' AND source IN ('text','voice')"
                    " AND resume_run_id IS NULL AND ended_at>=? AND ended_at<?", (start, stop)):
        add('turn', at)
    for at, in rows("SELECT shown_at FROM proactive_log WHERE channel='line' AND shown_at>=? AND shown_at<?",
                    (start, stop)):
        add('say', at)
    _outcomes(server, rows, switches, start, start, stop, end, add)
    names = _motion_names(server)
    rollup = _rollup(server, first, last)
    categories, stances, _, clips = _rolled(rollup, names) if rollup is not None else ([], None, None, [])
    for (stored, hour, key), seconds in (rollup[0] if rollup is not None and switches['scr'] else {}).items():
        row = days.get(date.fromisoformat(stored))
        if key == 'active' and row is not None:
            row['active_min'][hour] += seconds / 60
            row['total']['active_min'] += seconds / 60
    ran = {date.fromisoformat(key[0]) for part in rollup for key in part} if rollup is not None else set()
    for at, until in rows('SELECT at,COALESCE(until,at) FROM desk_log WHERE at<? AND COALESCE(until,at)>=?',
                          (stop, start)):
        day, to = max(first, date.fromtimestamp(at)), min(last, date.fromtimestamp(until))
        while day <= to:
            ran.add(day)
            day += timedelta(days=1)
    kept = date.fromtimestamp(now - min(ROLLUP_RETENTION, server.history_retention() or ROLLUP_RETENTION))
    for day, row in days.items():
        row['recorded'] = day >= kept and day in ran or any(row['total'][key] for key in ('said', 'done', 'err'))
    apps_from = max(first, date.fromtimestamp(now) - timedelta(days=RETENTION // 86400 - 1))
    apps = []
    if apps_from <= last and switches['scr'] and server.attention is not None:
        since = datetime.combine(apps_from, time.min).timestamp()
        apps = _focus(server, True, False, since, since, end, lambda *_: None)['apps']
    return {'from': first.isoformat(), 'to': last.isoformat(), 'partial': last == date.fromtimestamp(now),
            'switches': switches, 'days': list(days.values()), 'categories': categories if switches['scr'] else [],
            'apps': apps, 'apps_from': apps_from.isoformat() if apps_from <= last else None,
            'states': stances, 'clips': clips}
