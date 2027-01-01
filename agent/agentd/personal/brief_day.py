from bisect import bisect_right
from collections import Counter
from datetime import date, datetime, time, timedelta
import json
import math

import c1
from brain.egress import redact
from infra import plugins
from observation.attention import RETENTION, ROLLUP_RETENTION, _union
from observation.blacklist import HIDDEN, judges
from personal.history import HEARD, RUNNING
from voice.speech import SAMPLE_RATE


STANCES = ('sit', 'sit_window', 'stand', 'walk')
AWAY_LISTED = 30 * 60  # seconds away before a span is listed in focus.away
CLIPS = 10
DAYS_BACK = 29  # the trace keeps 30 days: an older day would show smaller numbers than it had
# seconds a producer's clock may run ahead, so that an event's stored_at is before its t_wall
STORED_EARLY = 86400


def _error(kind, ident, at, title=None, reason=None, **ids):
    return {'kind': kind, 'id': ident, 'at': at, 'title': title, 'reason': reason,
            **{key: ids.get(key) for key in ('task_id', 'run_id', 'turn_id', 'trace_id', 'session_id')}}


def _motion_names(server):
    try:
        root = server.characters.body(server.character).root
    except ValueError:
        return {}
    names, titles = {}, server.characters.motion_titles(server.character)
    try:
        for action in json.loads((root / 'animation' / 'actions.json').read_text(encoding='utf-8'))['actions']:
            name = titles.get(action['id'], action.get('name'))
            if name:
                for key in (action['id'], *(action.get('clips') or [])):
                    names.setdefault(key, name)
    except (OSError, ValueError, TypeError, KeyError):  # the day is told with the clips' ids
        pass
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
            "json_extract(data,'$.url_host'),json_extract(data,'$.title')"
            " FROM events WHERE bucket='window'"
            " AND start<? AND start+duration>? ORDER BY start", (end, start)).fetchall()

    def overlaps(a, b, spans, ends):
        i = bisect_right(ends, a)
        while i < len(spans) and spans[i][0] < b:
            x, y = spans[i]
            yield max(a, x), min(b, y)
            i += 1

    hides, _ = judges(attention.blacklist)
    apps, hosts = Counter(), Counter()
    ends = [b for _, b in active]
    for a, duration, app, bundle, host, title in windows:
        if not app or app == HIDDEN['app'] or duration <= 0 \
                or hides({'app': app, 'bundle_id': bundle, 'url_host': host, 'title': title}):
            continue
        for x, y in overlaps(a, a + duration, active, ends):
            apps[app] += y - x
            if host and sites_allowed:
                hosts[host] += y - x
    focus['apps'] = [{'name': name, 'minutes': s / 60} for name, s in apps.most_common(6)]
    focus['sites'] = [{'host': host, 'minutes': s / 60} for host, s in hosts.most_common(6)]
    return focus, hours


def _failed_runs(agent, rows, since, stop):
    """{run id: its error}, whose task_id is the piece of work the run belongs to."""
    with agent.store.lock:
        found = agent.store.db.execute(
            "SELECT run_id,r.task_id,json_extract(c.data,'$.goal'),COALESCE(json_extract(result,'$.error'),json_extract(result,'$.reason')),ended_at"
            " FROM character_runs r LEFT JOIN character_checkpoints c USING(run_id)"
            " WHERE state='failed' AND ended_at>=? AND ended_at<?", (since, stop)).fetchall()
    jobs = {run_id: (job_id, title) for run_id, job_id, title in rows(
        "SELECT r.run_id,job_id,title FROM personal_job_runs r JOIN personal_jobs USING(job_id) WHERE r.run_id IN (SELECT value FROM json_each(?))",
        (json.dumps([run_id for run_id, *_ in found]),))}
    made = {}
    for run_id, task_id, goal, error, ended in found:
        work, title = jobs.get(run_id, (task_id, task_id and _title(goal)))
        made[run_id] = _error('run', run_id, ended, title, error, task_id=work, run_id=run_id)
    return made


def _agent_work(server, rows, since, stop, runs, finished, errors):
    """Her jobs, and the tasks an earlier version's chats have. runs: failures by run id."""
    from character_agent.services.work_list import run_files
    jobs = rows("SELECT e.at,e.state,e.job_id,j.title,CASE WHEN json_extract(j.payload,'$.engine') IS NULL THEN r.run_id END,"
                "CASE WHEN j.run_id=r.run_id THEN COALESCE(json_extract(j.result,'$.error'),json_extract(j.result,'$.reason')) END"
                " FROM personal_job_events e JOIN personal_jobs j USING(job_id)"
                " LEFT JOIN personal_job_runs r ON r.run_id=(SELECT run_id FROM personal_job_runs WHERE job_id=e.job_id"
                " AND created_at<=e.at ORDER BY generation DESC LIMIT 1)"
                " WHERE e.state IN ('succeeded','needs_review','failed') AND e.at>=? AND e.at<?", (since, stop))
    files = run_files(server, [run_id for *_, run_id, _ in jobs if run_id])
    for at, state, job_id, title, run_id, reason in jobs:
        if state != 'failed':
            finished(job_id, title, at, [_name(file['path']) for file in files.get(run_id, ())])
        elif run_id not in runs:
            error = _error('task', job_id, at, title, reason, task_id=job_id, run_id=run_id)
            if run_id:
                runs[run_id] = error
            else:
                errors.append(error)
    failing = {run['task_id'] for run in runs.values()}
    for at, state, task_id, title, reason, run_id, artifacts in rows(
            "SELECT e.at,e.kind,e.task_id,t.title,json_extract(t.result_json,'$.reason'),"
            "json_extract(t.result_json,'$.run_id'),json_extract(d.payload,'$.artifacts')"
            " FROM task_events e LEFT JOIN tasks t USING(task_id)"
            " LEFT JOIN personal_deliveries d ON d.run_id=json_extract(t.result_json,'$.run_id') AND NOT d.redacted"
            " WHERE e.kind IN ('succeeded','failed') AND e.at>=? AND e.at<? AND NOT EXISTS (SELECT 1 FROM personal_job_runs r"
            " WHERE r.run_id IN (substr(e.task_id,11),json_extract(t.result_json,'$.run_id')))", (since, stop)):
        if state == 'succeeded':
            finished(task_id, title, at, [_name(a['path']) for a in json.loads(artifacts or '[]')])
        elif task_id not in failing and not any(error['id'] == task_id for error in errors):
            errors.append(_error('task', task_id, at, title, reason, task_id=task_id, run_id=run_id))


def _chat_work(server, rows, since, stop, finished, errors):
    """The chat turns that wrote a file or used the desktop, each under the job that went on with it, if one did."""
    from character_agent.services.jobs import adopter
    from character_agent.services.work_list import OF_CHATS, run_files
    store = server.character_agent.store
    with store.lock:
        turns = store.db.execute(
            "SELECT run_id,r.task_id,ended_at,json_extract(c.data,'$.goal'),json_extract(result,'$.ok')"
            f" FROM character_runs r LEFT JOIN character_checkpoints c USING(run_id) WHERE state='completed' AND r.task_id IS NOT NULL AND {OF_CHATS}"
            " AND ended_at>=? AND ended_at<?", (since, stop)).fetchall()
    files = run_files(server, [run_id for run_id, *_ in turns])
    jobs = {row[0] for row in rows("SELECT job_id FROM personal_jobs WHERE job_id IN (SELECT value FROM json_each(?))",
                                   (json.dumps([adopter(run_id) for run_id, *_ in turns]),))}
    for run_id, task_id, at, goal, ok in turns:
        title = _title(goal)
        task_id = adopter(run_id) if adopter(run_id) in jobs else task_id
        if ok == 0:
            errors.append(_error('task', task_id, at, title, task_id=task_id, run_id=run_id))
        else:
            finished(task_id, title, at, [_name(file['path']) for file in files.get(run_id, ())])


def _title(goal):
    """What a chat's piece of work is called: its words may hold a key."""
    return redact(goal or '', contacts=False)[0][:200]


def _name(path):
    return path.replace('\\', '/').rsplit('/', 1)[-1]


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
            "(SELECT job_id FROM personal_jobs WHERE job_id=origin) FROM own_sessions"
            " WHERE state IN ('done','error') AND updated_at>=? AND updated_at<? AND started_at<?", (since, stop, stop)):
        if state == 'done':
            finished(task_id or session_id, title, at)
        elif (source, ident, date.fromtimestamp(at)) not in failed:
            errors.append(_error('session', f'{source}:{ident}', at, title, session_id=f'{source}:{ident}'))


def _piloted(rows):
    """The turns of a program that drove her: the trace has them under the source of the user's words."""
    return {turn_id for turn_id, in rows("SELECT turn_id FROM history_turns WHERE source='pilot'", ())}


def _failed_turns(rows, since, stop, runs, errors, piloted):
    for turn_id, trace_id, wall, code, source in rows(
            "SELECT s.turn_id,s.trace_id,s.t_wall,json_extract(s.event,'$.attrs.error_code'),"
            "(SELECT json_extract(i.event,'$.attrs.source') FROM trace_events i"
            "  WHERE i.trace_id=s.trace_id AND i.kind='input.received' LIMIT 1)"
            " FROM trace_events s WHERE s.kind='turn.settled' AND s.status='failed' AND s.stored_at>=?"
            " AND julianday(s.t_wall)>=julianday(?,'unixepoch') AND julianday(s.t_wall)<julianday(?,'unixepoch')",
            (since - STORED_EARLY, since, stop)):
        if turn_id in piloted:
            continue
        run = runs.get(turn_id)
        if run is not None and (source == 'background' or run['task_id']):  # it names the work
            run.update(turn_id=None if source == 'background' else turn_id, trace_id=trace_id, reason=run['reason'] or code)
            continue
        if run is not None:
            del runs[turn_id]
        errors.append(_error('turn', turn_id, datetime.fromisoformat(wall).timestamp(), reason=code,
                             run_id=run and turn_id, turn_id=turn_id, trace_id=trace_id))


def _traces(rows, piloted, switches, spatial, since, start, stop, now):
    masked = Counter()
    seated, seat_spans, window_seats = {}, [], set()
    quiet, held = [], None  # held: [start, end] of the do not disturb still on
    give_way = redactions = voice = 0
    kinds = ['behavior.receipt', 'behavior.dispatched', 'quiet.changed']
    if switches['voice']:
        kinds.append('speech.finished')
    if switches['scr'] or switches['shot']:
        kinds.append('egress.checked')
    prior = rows("SELECT kind,turn_id,t_wall,json_extract(event,'$.attrs') FROM trace_events WHERE kind='quiet.changed'"
                 " AND julianday(t_wall)<julianday(?,'unixepoch') ORDER BY julianday(t_wall) DESC,id DESC LIMIT 1", (since,))
    for kind, turn_id, wall, raw in prior + rows(
            f"SELECT kind,turn_id,t_wall,json_extract(event,'$.attrs') FROM trace_events WHERE kind IN ({','.join('?' * len(kinds))})"
            " AND (kind!='behavior.dispatched' OR json_extract(event,'$.attrs.target_kind')='window')"
            " AND (kind NOT IN ('speech.finished','egress.checked') OR stored_at>=?)"
            " AND stored_at>=? AND julianday(t_wall) BETWEEN julianday(?,'unixepoch') AND julianday(?,'unixepoch')"
            " AND (julianday(t_wall)<=julianday(?,'unixepoch') OR"
            "      (kind='behavior.receipt' AND json_extract(event,'$.attrs.behavior_type')='sit'))"
            " ORDER BY julianday(t_wall),id", (*kinds, start - STORED_EARLY, since - STORED_EARLY, since, now, stop)):
        at = datetime.fromisoformat(wall).timestamp()
        attrs = json.loads(raw)
        if kind == 'behavior.dispatched' and attrs['behavior_type'] == 'sit':
            window_seats.add(attrs['behavior_id'])
        if kind == 'behavior.receipt' and attrs['behavior_id'] in window_seats:
            phase, ident = attrs['phase'], attrs['behavior_id']
            if phase == 'running' and at < stop and ident not in seated:
                seated[ident] = at
            elif phase in c1.ENDED and ident in seated:
                a, b = max(start, seated.pop(ident)), min(stop, at)
                if b > a:
                    seat_spans.append((a, b))
        if kind == 'quiet.changed':
            if held and (not attrs['on'] or held[1] < at):
                quiet.append((held[0], min(at, held[1])))
                held = None
            if attrs['on']:
                until = datetime.fromisoformat(attrs['until']).timestamp() if attrs['until'] else math.inf
                held = held[0] if held else at, until
            continue
        if not start <= at < stop:
            continue
        if kind == 'speech.finished' and turn_id not in piloted:
            voice += attrs['total_samples'] / SAMPLE_RATE
        elif kind == 'egress.checked':
            redactions += attrs['redactions']
            masked.update(attrs.get('kinds') or {})
        elif kind == 'behavior.receipt' and attrs['phase'] == 'cancelled' and attrs['reason'] == 'give_way':
            give_way += 1
    spans = [(max(a, start), min(b, now, stop)) for a, b in (*quiet, *([held] if held else []))]
    if seated:
        for behavior in spatial.running():
            began = seated.get(behavior['behavior_id'])
            if began is not None:
                seat_spans.append((max(began, start), min(now, stop)))
    return {'voice': voice, 'redactions': redactions, 'give_way': give_way,
            'quiet': [{'start': a, 'end': b} for a, b in spans if b > a],
            'masked': [{'key': key, 'count': count} for key, count in masked.most_common()],
            'seats': [{'start': a, 'end': b} for a, b in _union(seat_spans)]}


def _desk_log(rows, running, start, stop, end):
    """(her touches by kind, the minutes she was on the desktop: None without a record)"""
    touch, visible = dict.fromkeys(('pat', 'pinch', 'drag', 'splash'), 0), []
    for row, kind, at, until in rows("SELECT id,kind,at,until FROM desk_log WHERE at<? AND (kind='visible' OR at>=?)", (stop, start)):
        if kind in touch:
            touch[kind] += 1
        elif kind == 'visible':
            a, b = max(at, start), min(end if row == running else until, end)
            if b > a:
                visible.append((a, b))
    return touch, sum(b - a for a, b in _union(visible)) / 60 if visible else None


def _switches(server):
    consent, _ = server.consent.snapshot()
    read = plugins.on('screen_reading') and consent['window_text']
    return {'scr': plugins.on('screen_awareness'), 'read': read, 'sites': read,
            'shot': consent['screenshots'] or consent['background_screenshots'], 'code': plugins.on('coding_sessions') and consent['agent_sessions'],
            'agent': plugins.on('personal_agent'),
            'voice': server.speech is not None and not server.muted and server.character_voice_enabled}


def _rows(store):
    def rows(query, params):
        with store.lock:
            return store.db.execute(query, params).fetchall()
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
        runs = _failed_runs(server.character_agent, rows, since, stop)
        _chat_work(server, rows, since, stop, finished, errors)
        _agent_work(server, rows, since, stop, runs, finished, errors)
    if switches['code']:
        _coding_sessions(server, rows, since, stop, finished, errors)
    _failed_turns(_rows(server.trace), since, stop, runs, errors, _piloted(rows))
    return (sorted(done.values(), key=lambda d: d['at']),
            sorted((e for e in errors + list(runs.values()) if e['at'] >= start), key=lambda e: e['at']))


def _rollup(server, first, last):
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

    rows = _rows(server.memory)
    replies = rows(
        f"SELECT ended_at,reply FROM history_turns WHERE {HEARD} AND reply!='' AND source IN ('text','voice')"
        " AND resume_run_id IS NULL AND ended_at>=? AND ended_at<? ORDER BY ended_at,id", (start, stop))
    said = rows('SELECT shown_at,trigger,text,outcome FROM proactive_log WHERE shown_at>=? AND shown_at<?'
                ' ORDER BY shown_at,rowid', (start, stop))
    lines = {'reply': {'at': at, 'kind': 'reply', 'text': reply} for at, reply in replies[-1:]}
    for at, _, text, outcome in said:
        kind = 'self' if outcome in ('replied', 'accepted') else 'miss'
        if text:
            lines[kind] = {'at': at, 'kind': kind, 'text': text}

    for at, in rows('SELECT recorded_at FROM facts WHERE version=1 AND recorded_at>=? AND recorded_at<?', (since, stop)):
        add('mem', at)
    found = rows("SELECT recorded_at,text,source,evidence FROM facts WHERE version=1 AND state='active'"
                 ' AND recorded_at>=? AND recorded_at<? ORDER BY recorded_at,id', (start, stop))
    with server.memory.lock:
        hidden = server.memory._judge([(source, evidence) for *_, source, evidence in found])
    memories = [{'at': at, 'text': text} for at, text, source, evidence in found
                if not hidden(source, evidence)]
    # done without a last_run_at: closed or cancelled before its time came
    reminders = [{'title': title, 'at': at, 'state': state} for title, at, state, _ in rows(
        "SELECT text,at,state,id FROM timed WHERE does='tell' AND state!='off' AND (state!='done' OR last_run_at IS NOT NULL) AND at>=? AND at<?"
        # The earlier times of a repeating one (Timed.due); its card may still wait for the user (Timed._after).
        " UNION ALL SELECT text,o.at,CASE WHEN card.key IS NOT NULL AND seen_at IS NULL AND handled_at IS NULL THEN 'due'"
        " ELSE json_extract(o.answer,'$') END,id FROM idempotency_receipts o JOIN timed t ON id=o.request"
        " LEFT JOIN idempotency_receipts card ON card.key='timed:'||id AND card.at=o.at AND card.answer!='null'"
        " WHERE does='tell' AND state!='off' AND t.at IS NOT o.at AND o.at>=? AND o.at<?"
        ' ORDER BY 2,4', (start, tomorrow) * 2)]
    for stored_day, cost in rows('SELECT day,SUM(cost_usd) FROM model_usage WHERE day BETWEEN ? AND ? GROUP BY day',
                                 (date.fromtimestamp(since).isoformat(), day.isoformat())):
        totals['cost'][date.fromisoformat(stored_day)] += cost
    done, errors = _outcomes(server, rows, switches, since, start, stop)
    for item in done:
        add('done', item['at'])
    talks = [dict(zip(('id', 'title', 'at', 'turns'), row)) for row in rows(
        "SELECT c.id,c.title,MIN(h.started_at),COUNT(*) FROM history_turns h JOIN conversation_turns t USING(event_id)"
        " JOIN conversations c ON c.id=t.conversation_id WHERE c.character_id=? AND NOT c.archived AND h.started_at>=? AND h.started_at<? AND h.source!='pilot'"
        " AND NOT EXISTS (SELECT 1 FROM conversation_settings s WHERE s.key=?||h.event_id) GROUP BY c.id ORDER BY MIN(h.started_at)",
        (server.character, start, stop, RUNNING))] if plugins.on('light_ai') else []
    focus, fg_hours = _focus(server, switches['scr'], switches['sites'], start, end)
    seen = _traces(_rows(server.trace), _piloted(rows), switches, server.spatial, since, start, stop, now)
    rollup = _rollup(server, day, day)
    categories, stances, stance_hours, clips = _rolled(rollup, _motion_names(server))
    if focus['enabled'] and start < now - RETENTION:
        # afk_runs no longer covers the whole day; the rollup's active seconds do.
        fg_hours = [0] * 24
        for (_, hour, key), seconds in rollup[0].items():
            if key == 'active':
                fg_hours[hour] += seconds / 60
    focus.update(categories=categories if focus['enabled'] else [], quiet=seen['quiet'] if focus['enabled'] else [])
    touch, on_desk = _desk_log(rows, server.desk.running(), start, stop, end)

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
                     'total': {'active_min': 0, 'said': 0, 'self': 0, 'replied': 0, 'done': 0, 'err': 0, 'mem': 0, 'cost': 0}}

    def add(key, at):
        days[date.fromtimestamp(at)]['total'][key] += 1

    rows = _rows(server.memory)
    for at, in rows(f"SELECT ended_at FROM history_turns WHERE {HEARD} AND reply!='' AND source IN ('text','voice')"
                    " AND resume_run_id IS NULL AND ended_at>=? AND ended_at<?", (start, stop)):
        add('said', at)
        add('replied', at)
    for at, in rows('SELECT shown_at FROM proactive_log WHERE shown_at>=? AND shown_at<?', (start, stop)):
        add('said', at)
        add('self', at)
    for at, in rows('SELECT recorded_at FROM facts WHERE version=1 AND recorded_at>=? AND recorded_at<?', (start, stop)):
        add('mem', at)
    for stored, cost in rows('SELECT day,SUM(cost_usd) FROM model_usage WHERE day BETWEEN ? AND ? GROUP BY day',
                             (first.isoformat(), last.isoformat())):
        days[date.fromisoformat(stored)]['total']['cost'] += cost
    for key, items in zip(('done', 'err'), _outcomes(server, rows, switches, start, start, stop)):
        for item in items:
            add(key, item['at'])
    rollup = _rollup(server, first, last)
    _, stances, _, clips = _rolled(rollup, _motion_names(server))
    for (stored, hour, key), seconds in (rollup[0] if switches['scr'] else {}).items():
        row = days.get(date.fromisoformat(stored))
        if key == 'active' and row is not None:
            row['active_min'][hour] += seconds / 60
            row['total']['active_min'] += seconds / 60
    ran = {date.fromisoformat(key[0]) for part in rollup for key in part}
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
