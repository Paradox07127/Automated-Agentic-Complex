"""Durable completion of a conversation deletion across the two SQLite stores."""
from contextlib import closing, nullcontext
import json
import re
import sqlite3

from character_agent.services.store import RunStore
from traces.trace_store import forget_archived


PENDING = 'delete:pending:'
DONE = 'delete:done:'


def is_conversation_id(ident):
    return isinstance(ident, str) and re.fullmatch(r'[0-9a-f]{32}', ident) is not None


def load(raw, *, pending):
    try:
        value = json.loads(raw)
    except ValueError as error:
        raise sqlite3.DatabaseError('invalid conversation deletion record') from error
    keys = {'v', 'revision', 'character'} | ({'run_ids'} if pending else set())
    if (not isinstance(value, dict) or set(value) != keys or type(value['v']) is not int or value['v'] != 1 or
            type(value.get('revision')) is not int or not isinstance(value.get('character'), str)):
        raise sqlite3.DatabaseError('invalid conversation deletion record')
    if pending and (not isinstance(value.get('run_ids'), list) or
                    any(not isinstance(run_id, str) for run_id in value['run_ids'])):
        raise sqlite3.DatabaseError('invalid conversation deletion run ids')
    return value


def finish(db, lock, ident, intent, runs):
    """Complete an already accepted deletion. Caller serializes with other deletes and reset."""
    if 'run_ids' not in intent:
        return
    # begin_delete stripped the rows still in trace_events; before any lock, as an archive pass takes the store's.
    forget_archived(db, intent['run_ids'])
    with (runs.lock if runs is not None else nullcontext()):
        if runs is not None:
            runs.forget_runs(intent['run_ids'], conversation_id=ident)
        with lock, db:
            done = {key: intent[key] for key in ('v', 'character', 'revision')}
            db.execute('INSERT INTO conversation_settings VALUES(?,?)', (DONE + ident, json.dumps(done)))
            db.execute('DELETE FROM conversation_settings WHERE key=?', (PENDING + ident,))


def recover(db, lock, runs_path, *, runs=None):
    """Before serving reads, or before reset discards the replay records."""
    with lock, db:
        # A run begins only in this process, and a restart interrupts every earlier one (RunStore.__init__).
        db.execute('DELETE FROM conversation_settings WHERE key GLOB ?', (DONE + '*',))
        rows = db.execute('SELECT key, value FROM conversation_settings WHERE key GLOB ?', (PENDING + '*',)).fetchall()
    if not rows:
        return
    owner = nullcontext(runs)
    if runs is None and runs_path is not None and runs_path.is_file():
        owner = closing(RunStore(runs_path))
    with owner as store:
        for key, raw in rows:
            ident = key[len(PENDING):]
            if not is_conversation_id(ident):
                raise sqlite3.DatabaseError('invalid conversation deletion id')
            intent = load(raw, pending=True)
            if store is not None:
                store.hide_conversation_deletion(ident, intent['run_ids'])
            finish(db, lock, ident, intent, store)
