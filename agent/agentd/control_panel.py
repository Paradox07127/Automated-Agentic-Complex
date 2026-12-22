"""Authenticated control-panel operations, shared with every native UI entry point."""
from urllib.parse import parse_qs, urlparse

from daemon.constants import MAX_MESSAGE, NO_HISTORY, say_text
from daemon.lifecycle import line_end
from infra.store import checkpoint
from personal import conversation_deletion
from route_registry import CONVERSATION_ACTION_PATH, CONVERSATION_PATH, CONVERSATION_TURNS_PATH, OWN_SESSION_PATH


def conversations_snapshot(server, character=None):
    """(status, body) for GET /conversations; raises ValueError on an unknown character."""
    if server.resetting or server.closing:
        return 503, {'error': 'unavailable'}
    if server.history is None:
        return 503, NO_HISTORY
    if character is None:
        character = server.character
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


def route(h, method, path):
    session = OWN_SESSION_PATH.fullmatch(path)
    # ['conversations', conversation id, action or None]
    conversation = path.split('/')[1:] + [None] if any(p.fullmatch(path) for p in (
        CONVERSATION_PATH, CONVERSATION_TURNS_PATH, CONVERSATION_ACTION_PATH)) else None
    def reply(status, data):
        h.json(status, data)
        return True
    server = h.server
    if server.resetting or server.closing: return reply(503, {'error': 'unavailable'})
    try:
        if session:
            if server.sessions is None: return reply(503, {'error': 'no_sessions'})
            owned = server.sessions.sessions.get(session[1])
            status, value = server.sessions.manage(session[1], h.body(), delete=method == 'DELETE')
            if status == 200 and method == 'DELETE' and owned is not None and owned.native_id:
                server.registry.forget_session(owned.target, owned.native_id)
            return reply(status, value)
        if server.history is None: return reply(503, NO_HISTORY)
        store = server.history.conversations
        if method == 'GET':
            if path == '/conversations':
                character = parse_qs(urlparse(h.path).query, keep_blank_values=True).get('character', [server.character])[0]
                return reply(*conversations_snapshot(server, character))
            if conversation[2] == 'turns':
                query = parse_qs(urlparse(h.path).query)
                try:
                    before = int(query['before'][0]) if 'before' in query else None
                    limit = int(query.get('limit', ['100'])[0])
                except ValueError:
                    raise ValueError('invalid_cursor') from None
                page = store.turns(conversation[1], before, limit)
                agent = getattr(server, 'character_agent', None)
                agent_store = getattr(agent, 'store', None)
                if agent_store is not None and page['turns']:
                    actions_by_turn = agent_store.guide_actions_for_runs(t.get('turn_id') for t in page['turns'])
                    for turn in page['turns']:
                        if actions := actions_by_turn.get(turn.get('turn_id')):
                            turn['guide_actions'] = actions
                return reply(200, page)
        body = h.body()
        if not isinstance(body, dict): raise ValueError('invalid_payload')
        if conversation and conversation[2] == 'messages' and method == 'POST':
            answered = None
            with server._switch_lock:
                if 'reply_to' not in body and ('text' not in body or set(body) - {'text', 'look', 'look_window', 'scope_id', 'quote_turn'} or not say_text(body.get('text'), MAX_MESSAGE)):
                    raise ValueError('invalid_text')
                if 'reply_to' not in body:
                    if 'look' in body and not isinstance(body['look'], bool): raise ValueError('invalid_look')
                    if 'scope_id' in body:
                        if not isinstance(body['scope_id'], str) or not 1 <= len(body['scope_id']) <= 128: raise ValueError('invalid_scope_id')
                ident = conversation[1]
                item = store.get(ident)
                if item is None: raise ValueError('unknown_conversation')
                if item['character_id'] != server.character:
                    return reply(409, {'error': 'character_not_present', 'character_id': item['character_id']})
                if item['archived']: raise ValueError('archived')
                if not item['active']: raise ValueError('conversation_not_active')
                controller = server.character_agent
                if 'reply_to' in body:
                    target = body['reply_to']
                    if set(body) != {'reply_to', 'answers'} or not isinstance(target, dict) or set(target) != {'request_id', 'revision'} or not isinstance(target['request_id'], str) or type(target['revision']) is not int:
                        raise ValueError('invalid_reply_target')
                    if controller is None: return reply(503, {'error': 'character_runtime_unavailable'})
                    card = controller.interactions.get(target['request_id'])
                    if not card or card['conversation_id'] != ident or card['kind'] != 'question':
                        raise ValueError('invalid_reply_target')
                    if card['state'] != 'pending': raise ValueError('interaction_version_changed')
                    if (card['data'] or {}).get('character_id') != server.character:
                        raise ValueError('invalid_reply_target')
                    answered = controller.interactions.record_answer(card['request_id'], target['revision'], body['answers'])
                else:
                    options = {k: body[k] for k in ('look', 'look_window') if k in body}
                    if 'scope_id' in body: options['scope_id'] = body['scope_id']
                    if 'quote_turn' in body:
                        quote = body['quote_turn']
                        if not isinstance(quote, dict) or set(quote) != {'turn_id', 'part'} or not isinstance(quote['turn_id'], str) or quote['part'] not in ('user', 'reply'):
                            raise ValueError('invalid_quote_turn')
                        row = store.turn(ident, quote['turn_id'])
                        if row is None: raise ValueError('invalid_quote_turn')
                        user = quote['part'] == 'user'
                        options['reply_to'] = {'kind': 'turn', 'id': quote['turn_id'], 'speaker': 'user' if user else row['character_id'],
                                               'text': row['user_text'] if user else row['reply']}
            if answered is not None:
                return reply(200, controller.interactions.resume_answer(answered))
            return reply(*server.say(body['text'], conversation_id=ident, **options))
        with server._switch_lock:
            if server.resetting or server.closing:
                return reply(503, {'error': 'unavailable'})
            if path == '/conversations' and method == 'POST':
                character = body.get('character_id', server.character)
                if character is None and 'character_id' not in body: return reply(409, {'error': 'no_character'})
                if character not in server.characters.ids(): raise ValueError('unknown_character')
                present = character == server.character
                if present and _busy(server): raise ValueError('busy')
                with server._write_lock:
                    value = store.create(body.get('title', '新对话'), character)
                    if present: server.fence_conversation()
                if present:
                    server.cancel_turn('client_cancel')
                    server.reload_conversation()
                return reply(201, value)
            ident, action = conversation[1:3]
            if action == 'cancel' and method == 'POST':
                if set(body) != {'run_id', 'generation'} or not isinstance(body['run_id'], str) or type(body['generation']) is not int:
                    raise ValueError('invalid_payload')
                if store.get(ident) is None: raise ValueError('unknown_conversation')
                controller = server.character_agent
                if controller is None: return reply(503, {'error': 'character_runtime_unavailable'})
                return reply(*controller.cancel_conversation(ident, body['run_id'], body['generation']))
            activate, delete = action == 'activate', method == 'DELETE'
            if delete:
                runs = getattr(server.character_agent, 'store', None)
                with server._write_lock:
                    item = store.get(ident)
                    present = item is not None and item['character_id'] == server.character
                    intent, started = store.begin_delete(ident, body, runs=runs,
                        busy_character=server.character if present and _busy(server) else None)
                    reload = started and intent['character'] == server.character
                    if started:
                        deleted = set(intent['run_ids'])
                        server.diag.redact(lambda item: None if item['data'].get('turn_id') in deleted else item)
                        # As clear_history: open streams read on, and a line's end stays as line_end gives it.
                        def scrub(item):
                            data = item['data']
                            if data.get('conversation_id') != ident and data.get('run_id') not in deleted \
                                    and data.get('line_id') not in deleted:
                                return item
                            return {**item, 'data': line_end(data)} \
                                if item.get('event') == 'line' and data.get('final') else None
                        server.feed.redact(scrub)
                        server.feed.publish('conversation', {'action': 'deleted', 'conversation_id': ident})
                    if reload:
                        server.fence_conversation()
                if started:
                    server.stack_view.forget_runs(set(intent['run_ids']), server.feed)
                if reload:
                    server.cancel_turn('client_cancel')
                    server.reload_conversation()
                conversation_deletion.finish(store.db, store.lock, ident, intent, runs)
                checkpoint(store)  # the WAL keeps no copy of the deleted turns
                return reply(200, {'deleted': True})
            with server._write_lock:
                item = store.get(ident)
                if item is None: raise ValueError('unknown_conversation')
                present = item['character_id'] == server.character
                if present and _busy(server) and (activate or item['active'] and body.get('archived')): raise ValueError('busy')
                value = store.update(ident, body, activate=activate)
                reload = present and item['active'] != value['active']
                if reload: server.fence_conversation()
            if reload:
                server.cancel_turn('client_cancel')
                server.reload_conversation()
            return reply(200, value)
    except (ValueError, TypeError) as error:
        code = str(error) if isinstance(error, ValueError) else 'invalid_payload'
        status = 404 if code in ('unknown_conversation', 'unknown_character') else 409 if code in ('version_conflict', 'archived', 'busy', 'conversation_not_active', 'interaction_version_changed', 'interaction_cancelled', 'interaction_character_changed', 'character_busy') else 400
        return reply(status, {'error': code})


def _busy(server):
    return bool(server.character_agent is not None and server.character_agent.busy() or
                any(not line.is_set() for line in tuple(server._live_lines)))
