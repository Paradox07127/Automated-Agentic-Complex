from bisect import bisect_right
from collections import Counter
from datetime import date, datetime, time, timedelta
import json
import math

import c1
from infra import plugins
from observation.attention import CHROMIUM, RETENTION, ROLLUP_RETENTION, _union
from observation.blacklist import HIDDEN
from personal.history import HEARD, RUNNING
from voice.speech import SAMPLE_RATE


STANCES = ('sit', 'sit_window', 'stand', 'walk')
AWAY_LISTED = 30 * 60  # seconds away before a span is listed in focus.away
CLIPS = 10
RANGE_DAYS = 31
# seconds a producer's clock may run ahead, so that an event's stored_at is before its t_wall
STORED_EARLY = 86400


def _error(kind, ident, at, title=None, reason=None, **ids):
    return {'kind': kind, 'id': ident, 'at': at, 'title': title, 'reason': reason,
            **{key: ids.get(key) for key in ('task_id', 'run_id', 'turn_id', 'trace_id', 'session_id')}}


def _motion_names(server):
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


def _focus(server, enabled, sites_allowed, start, end):
    """hours: the minutes at the computer by local hour."""
    focus, hours = {'enabled': enabled, 'apps': [], 'sites': [], 'away': []}, [0] * 24
    if not enabled:
        return focus, hours
    attention = server.attention
    if attention is None:
        return focus, hours
    active, away = [], []
    for a, b, status in attention.afk_runs(start, end):
        if status in ('not-afk', 'afk'):
            (active if status == 'not-afk' else away).append((a, b))
        while a < b and status == 'not-afk':
            local = datetime.fromtimestamp(a)
            boundary = a + 3600 - local.minute * 60 - local.second - local.microsecond / 1e6
            stop = min(b, boundary)
            hours[local.hour] += (stop - a) / 60
            a = stop
    focus['away'] = [[a, b] for a, b in _union(away) if b - a >= AWAY_LISTED]
    active = _union(active)
    if not active:
        return focus, hours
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
                                              'title': title}):
            continue
        for x, y in overlaps(a, a + duration, active, ends):
            apps[app] += y - x
            if private or not sites_allowed:
                continue
            # Safari cannot rule out private browsing, so only a Chrome or Edge host counts here (C12).
            if host and bundle in ('com.google.Chrome', 'chrome.exe', 'msedge.exe'):
                if host != HIDDEN['app'] and not attention.blacklist.hides_domain(host):
                    hosts[host] += y - x
            elif bundle in CHROMIUM:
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
    return focus, hours


def _failed_runs(agent, since, stop):
    """{run id: its error}."""
    with agent.store.lock:
        rows = agent.store.db.execute("SELECT run_id,task_id,json_extract(result,'$.error'),ended_at FROM character_runs"
                                      " WHERE state='failed' AND ended_at>=? AND ended_at<?", (since, stop)).fetchall()
    return {run_id: _error('run', run_id, ended, reason=error, task_id=task_id, run_id=run_id)
            for run_id, task_id, error, ended in rows}


def _coding_sessions(server, rows, since, stop, finished, errors):
    terminals = set()
    if not server.observation_paused():
        with server.registry.cv:
            terminals = {(o['source'], o['session_id'], o['ts']) for o in server.registry.outcomes
                         if o['kind'] in ('error', 'tool_failure') and since <= o['ts'] < stop}
    failed = {(source, ident, date.fromtimestamp(at)) for source, ident, at in terminals}
    for source, ident, at in terminals:
        errors.append(_error('session', f'{source}:{ident}', at, session_id=f'{source}:{ident}'))
    for source, ident, title, at, state, session_id, task_id in rows(
            "SELECT target,COALESCE(native_id,session_id),title,updated_at,state,session_id,"
            "(SELECT task_id FROM tasks t WHERE t.session_id=own_sessions.session_id ORDER BY t.updated_at DESC LIMIT 1) FROM own_sessions"
            " WHERE state IN ('done','error') AND updated_at>=? AND updated_at<? AND started_at<?", (since, stop, stop)):
        if state == 'done':
            finished(f'task:{task_id}' if task_id else session_id, title, at)
        elif (source, ident, date.fromtimestamp(at)) not in failed:
            errors.append(_error('session', f'{source}:{ident}', at, title, session_id=f'{source}:{ident}'))


def _failed_turns(rows, since, stop, runs, errors):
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


def _traces(rows, switches, spatial, since, start, stop, now):
    masked = Counter()
    seated, seat_spans, window_seats = {}, [], set()
    quiet, held = [], {}
    give_way = redactions = voice = 0
    kinds = ['behavior.receipt', 'behavior.dispatched', 'pause.changed', 'meeting.changed']
    if switches['voice']:
        kinds.append('speech.finished')
    if switches['scr'] or switches['shot']:
        kinds.append('egress.checked')
    for kind, wall, raw in rows(
            f"SELECT kind,t_wall,json_extract(event,'$.attrs') FROM trace_events WHERE kind IN ({','.join('?' * len(kinds))})"
            " AND (kind!='behavior.dispatched' OR json_extract(event,'$.attrs.target_kind')='window')"
            " AND (kind NOT IN ('speech.finished','egress.checked') OR stored_at>=?)"
            " AND stored_at>=? AND julianday(t_wall) BETWEEN julianday(?,'unixepoch') AND julianday(?,'unixepoch')"
            " AND (julianday(t_wall)<=julianday(?,'unixepoch') OR"
            "      (kind='behavior.receipt' AND json_extract(event,'$.attrs.behavior_type') IN ('sit','climb_window_top')))"
            " ORDER BY julianday(t_wall),id", (*kinds, start - STORED_EARLY, since - STORED_EARLY, since, now, stop)):
        at = datetime.fromisoformat(wall).timestamp()
        attrs = json.loads(raw)
        if kind == 'behavior.dispatched' and attrs['behavior_type'] in ('sit', 'climb_window_top'):
            window_seats.add(attrs['behavior_id'])
        if kind == 'behavior.receipt' and attrs['behavior_id'] in window_seats:
            phase, ident = attrs['phase'], attrs['behavior_id']
            if phase == 'running' and at < stop and ident not in seated:
                seated[ident] = at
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
        if not start <= at < stop:
            continue
        if kind == 'speech.finished':
            voice += attrs['total_samples'] / SAMPLE_RATE
        elif kind == 'egress.checked':
            redactions += attrs['redactions']
            masked.update(attrs.get('kinds') or {})
        elif kind == 'behavior.receipt' and attrs['phase'] == 'cancelled' and attrs['reason'] == 'give_way':
            give_way += 1
    spans = [(key, max(a, start), min(b, now, stop)) for key, a, b in quiet + [(k, *span) for k, span in held.items()]]
    if seated:
        for behavior in spatial.running():
            began = seated.get(behavior['behavior_id'])
            if began is not None:
                seat_spans.append((max(began, start), min(now, stop)))
    return {'voice': voice, 'redactions': redactions, 'give_way': give_way,
            'quiet': [{'kind': key, 'start': a, 'end': b} for key, a, b in sorted(spans, key=lambda s: s[1]) if b > a],
            'masked': [{'key': key, 'count': count} for key, count in masked.most_common()],
            'seats': [{'start': a, 'end': b} for a, b in _union(seat_spans)]}


def _desk_log(rows, running, start, stop, end):
    """(her touches by kind, the minutes she was on the desktop: None without a record)"""
    touch, visible = dict.fromkeys(('pat', 'pinch', 'drag', 'wheel'), 0), []
    for row, kind, at, until in rows("SELECT id,kind,at,until FROM desk_log WHERE at<? AND (kind='visible' OR at>=?)", (stop, start)):
        if kind in touch:
            touch[kind] += 1
        elif kind == 'visible':
            a, b = max(at, start), min(end if row in running else until, end)
            if b > a:
                visible.append((a, b))
    return touch, sum(b - a for a, b in _union(visible)) / 60 if visible else None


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


def _outcomes(server, rows, switches, since, start, stop):
    """(what was done from since on, a piece of work once a day; the errors from start on), by time."""
    done, errors, runs = {}, [], {}

    def finished(ident, title, at, files=()):
        day = date.fromtimestamp(at)
        kept = done.get((day, ident))
        if kept is None or kept['at'] <= at:
            done[day, ident] = {'id': ident, 'title': title or '', 'at': at, 'files': list(files or (kept or {}).get('files', ()))}
    if switches['agent']:
        for at, state, task_id, title, reason, run_id, canonical, artifacts in rows(
                "SELECT e.at,e.kind,e.task_id,t.title,json_extract(t.result_json,'$.reason'),"
                "json_extract(t.result_json,'$.run_id'),d.canonical_task_id,json_extract(d.payload,'$.artifacts')"
                " FROM task_events e LEFT JOIN tasks t USING(task_id)"
                " LEFT JOIN personal_deliveries d ON d.run_id=json_extract(t.result_json,'$.run_id') AND NOT d.redacted"
                " WHERE e.kind IN ('succeeded','failed') AND e.at>=? AND e.at<?", (since, stop)):
            if state == 'succeeded':
                finished(canonical or f'task:{task_id}', title, at,
                         [a['path'].replace('\\', '/').rsplit('/', 1)[-1] for a in json.loads(artifacts or '[]')])
            else:
                errors.append(_error('task', task_id, at, title, reason, task_id=task_id, run_id=run_id))
        if server.character_agent is not None:
            runs = _failed_runs(server.character_agent, since, stop)
    if switches['code']:
        _coding_sessions(server, rows, since, stop, finished, errors)
    _failed_turns(rows, since, stop, runs, errors)
    titles = dict(rows(f"SELECT task_id,title FROM tasks WHERE task_id IN ({','.join('?' * len(runs))})",
                       [run['task_id'] for run in runs.values()])) if runs else {}
    for run in runs.values():
        run['title'] = titles.get(run['task_id'])
    return (sorted(done.values(), key=lambda d: d['at']),
            sorted((e for e in errors + list(runs.values()) if e['at'] >= start), key=lambda e: e['at']))


def _rollup(server, first, last):
    if server.tally is None or not plugins.on('daily_brief'):
        return None
    return server.tally.rollup(first.isoformat(), last.isoformat())


def _rolled(rollup, names):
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
    totals = {key: Counter() for key in ('done', 'mem', 'cost')}  # by day, from since on

    def add(key, at, value=1):
        totals[key][date.fromtimestamp(at)] += value

    rows = _rows(server)
    replies = rows(
        f"SELECT ended_at,reply FROM history_turns WHERE {HEARD} AND reply!='' AND source IN ('text','voice')"
        " AND resume_run_id IS NULL AND ended_at>=? AND ended_at<? ORDER BY ended_at,id", (start, stop))
    said = rows("SELECT shown_at,trigger,text,outcome FROM proactive_log WHERE channel='line' AND shown_at>=? AND shown_at<?"
                " ORDER BY shown_at,rowid", (start, stop))
    lines = {'reply': {'at': at, 'kind': 'reply', 'text': reply} for at, reply in replies[-1:]}
    for at, _, text, outcome in said:
        kind = 'self' if outcome == 'replied' else 'miss'
        lines[kind] = {'at': at, 'kind': kind, 'text': text}

    for at, in rows('SELECT recorded_at FROM facts WHERE version=1 AND recorded_at>=? AND recorded_at<?', (since, stop)):
        add('mem', at)
    found = rows("SELECT recorded_at,text,state,source,evidence FROM facts WHERE version=1 AND state IN ('active','candidate')"
                 ' AND recorded_at>=? AND recorded_at<? ORDER BY recorded_at,id', (start, stop))
    with server.memory.lock:
        hidden = server.memory._judge([(source, evidence) for *_, source, evidence in found])
    memories = [{'at': at, 'text': text, 'pending': state == 'candidate'} for at, text, state, source, evidence in found
                if not hidden(source, evidence)]
    reminders = [{'title': title, 'due_at': at, 'state': state} for title, at, state in rows(
        "SELECT text,due_at,state FROM commitments WHERE state!='cancelled' AND due_at>=? AND due_at<?"
        ' ORDER BY due_at,id', (start, tomorrow))]
    for stored_day, cost in rows('SELECT day,SUM(cost_usd) FROM model_usage WHERE day BETWEEN ? AND ? GROUP BY day',
                                 (date.fromtimestamp(since).isoformat(), day.isoformat())):
        totals['cost'][date.fromisoformat(stored_day)] += cost
    done, errors = _outcomes(server, rows, switches, since, start, stop)
    for item in done:
        add('done', item['at'])
    talks = [dict(zip(('id', 'title', 'at', 'turns'), row)) for row in rows(
        "SELECT c.id,c.title,MIN(h.started_at),COUNT(*) FROM history_turns h JOIN conversation_turns t USING(event_id)"
        " JOIN conversations c ON c.id=t.conversation_id WHERE c.character_id=? AND NOT c.archived AND h.started_at>=? AND h.started_at<?"
        " AND NOT EXISTS (SELECT 1 FROM conversation_settings s WHERE s.key=?||h.event_id) GROUP BY c.id ORDER BY MIN(h.started_at)",
        (server.character, start, stop, RUNNING))] if plugins.on('light_ai') or plugins.on('harness_bridge') else []
    focus, fg_hours = _focus(server, switches['scr'], switches['sites'], start, end)
    seen = _traces(rows, switches, server.spatial, since, start, stop, now)
    rollup = _rollup(server, day, day)
    categories, stances, stance_hours, clips = _rolled(rollup, _motion_names(server)) if rollup is not None else ([], None, None, [])
    if rollup is not None and focus['enabled'] and start < now - RETENTION:
        # afk_runs no longer covers the whole day; the rollup's active seconds do.
        fg_hours = [0] * 24
        for (_, hour, key), seconds in rollup[0].items():
            if key == 'active':
                fg_hours[hour] += seconds / 60
    focus.update(categories=categories if focus['enabled'] else [], quiet=seen['quiet'] if focus['enabled'] else [])
    touch, on_desk = _desk_log(rows, server.desk.running() if server.desk is not None else set(), start, stop, end)

    def counted(key):
        today = totals[key].pop(day, 0)
        return {'today': today, 'avg7': sum(totals[key].values()) / 7 if totals[key] else None}

    yesterday = totals['done'].get(day - timedelta(days=1))
    return {'date': day.isoformat(), 'switches': switches,
            'items': {'done': {'enabled': switches['agent'] or switches['code'], **counted('done'), 'yesterday': yesterday},
                      'err': {'today': len(errors)}, 'fg': {'hours': fg_hours},
                      'voice': {'enabled': switches['voice'], 'today': seen['voice']},
                      'mem': counted('mem'), 'cost': counted('cost'),
                      'mask': {'enabled': switches['scr'] or switches['shot'], 'today': seen['redactions']}},
            'focus': focus,
            'her': {'said': {'total': len(said) + len(replies), 'self': len(said)},
                    'lines': [lines[k] for k in ('self', 'reply', 'miss') if k in lines], 'touch': touch,
                    'why': [{'key': key, 'count': count} for key, count in Counter(row[1] for row in said).most_common()],
                    'give_way': seen['give_way'], 'on_desk_min': on_desk, 'clips': clips, 'states': stances,
                    'state_hours': stance_hours, 'seats': seen['seats']},
            'done': [d for d in done if d['at'] >= start], 'talks': talks, 'errors': errors, 'masked': seen['masked'], 'reminders': reminders, 'memories': memories}


def brief_range(server, first: date, last: date, now: float):
    """apps_from: attention's windows go after RETENTION; None when no day has them."""
    start, tomorrow = (datetime.combine(d, time.min).timestamp() for d in (first, last + timedelta(days=1)))
    end = min(now, tomorrow)
    stop = min(math.nextafter(now, math.inf), tomorrow)
    switches = _switches(server)
    days = {}
    for n in range((last - first).days + 1):
        day = first + timedelta(days=n)
        days[day] = {'date': day.isoformat(), 'recorded': False, 'active_min': [0] * 24,
                     'total': {'active_min': 0, 'said': 0, 'self': 0, 'replied': 0, 'done': 0, 'err': 0}}

    def add(key, at):
        days[date.fromtimestamp(at)]['total'][key] += 1

    rows = _rows(server)
    for at, in rows(f"SELECT ended_at FROM history_turns WHERE {HEARD} AND reply!='' AND source IN ('text','voice')"
                    " AND resume_run_id IS NULL AND ended_at>=? AND ended_at<?", (start, stop)):
        add('said', at)
        add('replied', at)
    for at, in rows("SELECT shown_at FROM proactive_log WHERE channel='line' AND shown_at>=? AND shown_at<?",
                    (start, stop)):
        add('said', at)
        add('self', at)
    for key, items in zip(('done', 'err'), _outcomes(server, rows, switches, start, start, stop)):
        for item in items:
            add(key, item['at'])
    rollup = _rollup(server, first, last)
    _, stances, _, clips = _rolled(rollup, _motion_names(server)) if rollup is not None else (None, None, None, [])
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
        apps = _focus(server, True, False, since, end)[0]['apps']
    return {'from': first.isoformat(), 'to': last.isoformat(), 'switches': switches, 'days': list(days.values()),
            'apps': apps, 'apps_from': apps_from.isoformat() if apps_from <= last else None,
            'states': stances, 'clips': clips}
