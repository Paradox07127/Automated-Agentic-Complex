from functools import wraps

from api.views import _add_failures, _add_files, _add_guide_actions, _add_stickers
from character_agent.services.taken_back import forget_extractions, stop_readers
from character_agent.services.work_list import many_changed, session_changed
from daemon.constants import MAX_MESSAGE, say_text
from daemon.lifecycle import line_end
from daemon.line import Message
from infra.store import checkpoint


def conversations_snapshot(server, character):
    if server.closing:
        return 503, {'error': 'unavailable'}
    if character is None:
        return 409, {'error': 'no_character'}
    if character not in server.characters.ids():
        raise ValueError('unknown_character')
    store = server.history.conversations
    topics = store.list(character)
    active = next((topic['id'] for topic in topics if topic['active']), None)
    with store.lock:
        job_busy = active is not None and store.has_live_job(active)
    return 200, {'character': character, 'conversations': topics,
                 'busy': job_busy or character == server.character and _busy(server)}


def _answers(action):
    """An action that returns its status and body, or raises the code of its refusal."""
    @wraps(action)
    def answer(h, *args, **body):
        if h.server.closing:
            return h.json(503, {'error': 'unavailable'})
        try:
            reply = action(h, *args, **body)
        except ValueError as error:
            code = str(error)
            reply = 404 if code in ('unknown_conversation', 'unknown_character') else 409 if code in (
                'version_conflict', 'archived', 'busy', 'conversation_not_active', 'interaction_version_changed',
                'interaction_cancelled', 'interaction_character_changed') else 400, {'error': code}
        return h.json(*reply)
    return answer


def _switch_held(action):
    """An action that writes while no character switch runs, and not once the server closed while it waited."""
    @wraps(action)
    def answer(h, *args, **body):
        with h.server._switch_lock:
            return (503, {'error': 'unavailable'}) if h.server.closing else action(h, *args, **body)
    return answer


def _conversation(server, ident):
    item = server.history.conversations.get(ident)
    if item is None: raise ValueError('unknown_conversation')
    return item


def _retire_pilot(server):
    """No program drives her whose topic the user put away."""
    pilot = server.boarded
    if pilot is not None and (server.history.conversations.get(pilot.topic) or {'archived': True})['archived']:
        server.take_back()


def _reload(server):
    server.cancel_turn('client_cancel')
    _retire_pilot(server)
    server.retire_foreground()
    if server.character_agent.on_configured: server.character_agent.on_configured()
    server.presence_feed.poke()


def _own_session(h, ident, delete):
    server = h.server
    if server.sessions is None: return 503, {'error': 'no_sessions'}
    owned = server.sessions.sessions.get(ident)
    status, value = server.sessions.manage(ident, h.body(), delete=delete)
    if status == 200 and owned is not None:
        if delete and owned.native_id: server.registry.forget_session(owned.target, owned.native_id)
        session_changed(server, owned)
    return status, value


@_answers
def update_session(h, ident):
    return _own_session(h, ident, False)


@_answers
def delete_session(h, ident):
    return _own_session(h, ident, True)


@_answers
def conversations(h):
    return conversations_snapshot(h.server, h.query.get('character', [h.server.character])[0])


@_answers
def turns(h, ident):
    server, store = h.server, h.server.history.conversations
    try:
        before = h.arg('before') and int(h.arg('before'))
        limit = int(h.arg('limit', 100))
    except ValueError:
        raise ValueError('invalid_cursor') from None
    character = _conversation(server, ident)['character_id']
    running = server.running_turns(ident)  # first: one that ends now is in the page
    page = {**store.turns(ident, before, limit), 'running': running}
    _add_guide_actions(server, page['turns'])
    _add_stickers(page['turns'])
    _add_failures(server, page['turns'])
    _add_files(server, page['turns'])
    sources = {'history:' + str(turn['turn_id'] or turn['id']): turn for turn in page['turns']}
    for source, facts in server.memory.learned(sources, character).items():
        sources[source]['learned'] = facts
    used = server.memory.used(turn['turn_id'] for turn in page['turns'])
    for turn in page['turns']:
        if turn['turn_id'] in used: turn['used'] = used[turn['turn_id']]
    return 200, page


@_answers
@_switch_held
def create(h, body):
    server = h.server
    character = body.get('character_id', server.character)
    if character is None and 'character_id' not in body: return 409, {'error': 'no_character'}
    if character not in server.characters.ids(): raise ValueError('unknown_character')
    present = character == server.character
    if present and _busy(server): raise ValueError('busy')
    with server._write_lock:
        value = server.history.conversations.create(body.get('title', '新对话'), character)
    if present: _reload(server)
    return 201, value


@_answers
def message(h, ident, body):
    server, store, answered = h.server, h.server.history.conversations, None
    with server._switch_lock:
        if server.closing: return 503, {'error': 'unavailable'}
        if 'reply_to' not in body and not say_text(body['text'], MAX_MESSAGE): raise ValueError('invalid_text')
        item = _conversation(server, ident)
        if item['character_id'] != server.character:
            return 409, {'error': 'character_not_present', 'character_id': item['character_id']}
        if item['archived']: raise ValueError('archived')
        if not item['active']: raise ValueError('conversation_not_active')
        controller = server.character_agent
        if 'reply_to' in body:
            target = body['reply_to']
            card = controller.interactions.get(target['request_id'])
            if not card or card['conversation_id'] != ident:
                raise ValueError('invalid_reply_target')
            if card['state'] != 'pending': raise ValueError('interaction_version_changed')
            if (card['data'] or {}).get('character_id') != server.character:
                raise ValueError('invalid_reply_target')
            answered = card['request_id'], target['revision'], body['answers']
        else:
            options = {k: body[k] for k in ('look', 'look_window', 'scope_id', 'emote') if k in body}
            if 'quote_turn' in body:
                quote = body['quote_turn']
                row = store.turn(ident, quote['turn_id'])
                if row is None: raise ValueError('invalid_quote_turn')
                user = quote['part'] == 'user'
                options['reply_to'] = {'kind': 'turn', 'id': quote['turn_id'], 'speaker': 'user' if user else row['character_id'],
                                       'text': row['user_text'] if user else row['reply']}
    if answered is not None:
        return controller.answer(*answered)
    return server.say(Message(body['text'], conversation_id=ident, **options))


@_answers
@_switch_held
def cancel(h, ident, body):
    server = h.server
    _conversation(server, ident)
    return server.character_agent.cancel_conversation(ident, body['run_id'], body['generation'])


def _update(server, ident, body, activate):
    with server._write_lock:
        item = _conversation(server, ident)
        present = item['character_id'] == server.character
        if present and _busy(server) and (activate or item['active'] and body.get('archived')): raise ValueError('busy')
        # A line that was stopped is still stored at its end.
        speaking = present and (_busy(server) or bool(server._live_lines))
        value = server.history.conversations.update(ident, body, activate=activate, speaking=speaking)
    if present and item['active'] != value['active']: _reload(server)
    else: _retire_pilot(server)
    return 200, value


@_answers
@_switch_held
def activate(h, ident, body):
    return _update(h.server, ident, body, True)


@_answers
@_switch_held
def update(h, ident):
    return _update(h.server, ident, h.body(), False)


@_answers
def delete(h, ident):
    store = h.server.history.conversations
    item, said = store.get(ident), store.users_words(ident)
    if item is not None and item['revision'] != h.body()['expected_version']: raise ValueError('version_conflict')
    h.server.character_agent.end_waiting(ident)  # before the switch lock, which other requests need: it can take 3 s
    return _delete(h, ident, said)


@_switch_held
def _delete(h, ident, said):
    """said: the user's words in it when they asked. With later ones it stays."""
    server, body, store = h.server, h.body(), h.server.history.conversations
    item = store.get(ident)
    if item is None:
        if not server.inbox.forget_topics({ident}):
            raise OSError("the inbox file still holds this topic")
        return 200, {'deleted': True}  # a retry after a lost answer
    present = item['character_id'] == server.character
    with server._write_lock:
        busy = present and _busy(server)
        if not busy and store.users_words(ident) != said: raise ValueError('version_conflict')
        marked = set()

        def before_delete():
            marked.update(server.inbox.mark_topic(ident, store, server.feed.since(0)))
            forget_extractions(server, ident)

        deleted, found = store.delete(ident, body, runs=server.runs, traces=server.trace, before_delete=before_delete,
                                      busy_character=server.character if busy else None)
        # A stopped reply can still have words on their way to the feed.
        for line in tuple(server._live_lines):
            if line.trace.get('conversation_id') == ident or line.conversation_id == ident or line.line_id in deleted:
                line.forgotten = True
                line.running = None
        server.diag.redact(lambda item: None if item['data'].get('turn_id') in deleted else item)
        def scrub(item):
            data = item['data']
            if item.get('event') == 'inbox' and (data.get('unread_line_id'), (data.get('unread') or {}).get('text')) in marked:
                return None
            if data.get('conversation_id') != ident and data.get('run_id') not in deleted \
                    and data.get('line_id') not in deleted:
                return item
            return {**item, 'data': line_end(data)} \
                if item.get('event') == 'line' and data.get('final') else None
        # A concurrent notice publishes the whole inbox, including its newest unread. Remove that copy first.
        unread_gone = server.inbox.forget_topics({ident})
        server.feed.redact(scrub)
        server.feed.publish('conversation', {'action': 'deleted', 'conversation_id': ident})
    stop_readers(server, found, 'context_changed', server.character_agent.jobs)
    server.forget_said()  # her own lines are worded with the chat
    server._forget_speech(deleted)
    many_changed(server)
    server.stack_view.forget_runs(deleted)
    server.stack_view.refresh()
    if present: _reload(server)
    checkpoint(store)  # the WAL keeps no copy of the deleted turns
    if not unread_gone:
        raise OSError("the inbox file still holds this topic")
    return 200, {'deleted': True}


def _busy(server):
    return bool(server.character_agent.busy() or any(not line.is_set() for line in tuple(server._live_lines)))
