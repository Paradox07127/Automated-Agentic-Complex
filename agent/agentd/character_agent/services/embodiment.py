from copy import deepcopy
import json
import time

from sessions.registry import PRIORITY

ACTIVE = ('running', 'waiting_user')
PHASES = {'tool_started': 'running_tool', 'waiting_user': 'awaiting_input'}
OUTCOMES = {'answered': ('done', 'acknowledge'), 'succeeded': ('done', 'celebrate'),
            'failed': ('error', 'apologize'),
            'background_pending': ('thinking', 'think')}
RANK = {'awaiting_approval': 0, 'awaiting_input': 1, 'thinking': 2, 'running_tool': 2, 'error': 3, 'background': 5}


def project(store, character_id, cards=(), now=None):
    """cards: the broker's pending approvals. No prompts, answer text, checkpoints, paths or tool arguments leave this query."""
    cards = [card for card in cards if card['work'] and card['work']['character_id'] == character_id]
    now = time.time() if now is None else now
    with store.lock:
        if store._closed:
            return None
        # total_changes covers this connection, data_version covers commits from other connections.
        stamp = (character_id, [card['request_id'] for card in cards], store.db.total_changes, store.db.execute('PRAGMA data_version').fetchone()[0])
        cached = store._role_projection
        if cached is None or cached[0] != stamp or not cached[1] <= now < cached[2]:
            focus, expires = _read_projection(store, character_id, cards, now)
            cached = store._role_projection = (stamp, now, expires, focus)
        return deepcopy(cached[3])


def failures(store, character_id, since):
    """Her last chat turn and her last background job, each only when it failed after `since`; the user's own stops and turns taken back count as neither."""
    with store.lock:
        if store._closed:
            return []
        rows = [store.db.execute("""SELECT run_id,state,ended_at,json_extract(result,'$.error') AS error,json_extract(result,'$.failure.code') AS code
            FROM character_runs WHERE character_id=? AND purpose=? AND state IN ('completed','failed') AND delivery_revoked=0
            ORDER BY ended_at DESC,rowid DESC LIMIT 1""", (character_id, purpose)).fetchone() for purpose in ('conversation', 'background_job')]
    return [{'run_id': row['run_id'], 'at': row['ended_at'], 'code': row['code'], 'error': row['error']}
            for row in rows if row and row['state'] == 'failed' and row['ended_at'] > since]


def _read_projection(store, character_id, cards, now):
    rows = [dict(row) for row in store.db.execute("""
        SELECT r.run_id,r.state,r.started_at,r.ended_at,
          (SELECT metadata FROM character_run_events e WHERE e.run_id=r.run_id AND e.kind='running'
           ORDER BY seq DESC LIMIT 1) AS started,
          (SELECT kind FROM character_run_events e WHERE e.run_id=r.run_id ORDER BY seq DESC LIMIT 1) AS phase,
          (SELECT metadata FROM character_run_events e WHERE e.run_id=r.run_id ORDER BY seq DESC LIMIT 1) AS metadata
        FROM character_runs r WHERE character_id=? AND
          (state IN ('running','waiting_user') OR ended_at>?)
          AND EXISTS(SELECT 1 FROM character_run_events e WHERE e.run_id=r.run_id AND e.kind='running')
        ORDER BY started_at DESC LIMIT 32
    """, (character_id, now - 8)).fetchall()]
    for row in rows:
        row['open_tool'] = None
        if row['state'] == 'running':
            open_tool = store.db.execute("""
                SELECT s.metadata FROM character_run_events s WHERE s.run_id=? AND s.kind='tool_started'
                AND json_extract(s.metadata,'$.tool_call_id') IS NOT NULL AND NOT EXISTS(
                  SELECT 1 FROM character_run_events f WHERE f.run_id=s.run_id AND f.seq>s.seq
                  AND f.kind='tool_finished' AND json_extract(f.metadata,'$.tool_call_id')=
                      json_extract(s.metadata,'$.tool_call_id')) ORDER BY s.seq DESC LIMIT 1
            """, (row['run_id'],)).fetchone()
            if open_tool:
                row['open_tool'] = json.loads(open_tool['metadata']).get('tool')
    pending = store.db.execute("""
        SELECT i.run_id,i.created_at
        FROM character_interactions i JOIN character_runs r ON r.run_id=i.run_id
        WHERE r.character_id=?
          AND i.state='pending'
          AND r.state NOT IN ('cancelled','interrupted')
        ORDER BY i.created_at DESC LIMIT 32
    """, (character_id,)).fetchall()
    deadline = min(
        (row['ended_at'] + 8 for row in rows if row['state'] not in ACTIVE and row['ended_at'] is not None),
        default=float('inf'),
    )
    candidates = []
    for row in rows:
        if row['state'] in ('cancelled', 'interrupted'):
            continue
        meta = json.loads(row['metadata'] or '{}')
        phase = row['phase'] or 'running'
        if row['open_tool']:
            phase = 'tool_started'
            meta['tool'] = row['open_tool']
        state = PHASES.get(phase, 'thinking')
        intent = None
        expires = None
        if row['state'] == 'waiting_user':
            continue
        if row['state'] not in ACTIVE:
            expires = row['ended_at'] + 8
            if row['state'] == 'failed':
                state, intent = 'error', 'apologize'
            else:
                outcome = meta.get('outcome')
                if outcome not in OUTCOMES or outcome == 'background_pending':
                    continue
                state, intent = OUTCOMES[outcome]
        started = json.loads(row['started'] or '{}')
        if started.get('work_kind') == 'background' and state in ('thinking', 'running_tool'):
            state = 'background'
        candidates.append(_focus(row, state, expires, intent=intent, tool=meta.get('tool') if phase == 'tool_started' else None))
    for row in pending:
        candidates.append(_focus(row, 'awaiting_input', None))
    for card in cards:
        run = store.get(card['work']['run_id'])
        if run and run['state'] == 'running':
            candidates.append(_focus({**run, 'started_at': card['created_at']}, 'awaiting_approval', None,
                                     tool=None if card['source'] == 'agentd' else card['tool_name']))
    if not candidates:
        return None, deadline
    chosen = min(candidates, key=lambda r: (RANK.get(r['state'], 4), -r['since'], r['run_id']))
    chosen['background'] = [{'run_id': r['run_id'], 'tool_name': r['tool_name']} for r in candidates if r['state'] == 'background']
    return chosen, deadline


def _focus(row, state, expires, *, intent=None, tool=None):
    return {'display_session': 'role:' + row['run_id'], 'state': state, 'priority': PRIORITY[state],
            'tool_name': tool, 'expires_at': expires, 'run_id': row['run_id'], 'intent_override': intent,
            'since': row['started_at'] if 'started_at' in row.keys() else row['created_at']}
