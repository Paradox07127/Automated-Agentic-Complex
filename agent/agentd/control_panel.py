from urllib.parse import parse_qs, urlparse

from api.views import _add_guide_actions
from daemon.constants import MAX_MESSAGE, NO_HISTORY, say_text
from daemon.lifecycle import line_end
from infra.store import checkpoint
from personal import conversation_deletion
from route_registry import CONVERSATION_ACTION_PATH, CONVERSATION_PATH, CONVERSATION_TURNS_PATH, OWN_SESSION_PATH


def conversations_snapshot(server, character=None):
    """(status, body) for GET /conversations; ValueError for an unknown character."""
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
    reply, server = h.json, h.server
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
                _add_guide_actions(server, page['turns'])
                return reply(200, page)
        body = h.body()
        if not isinstance(body, dict): raise ValueError('invalid_payload')  # a DELETE has no request schema
        if conversation and conversation[2] == 'messages':
            answered = None
            with server._switch_lock:
                if 'reply_to' not in body:
                    if not say_text(body.get('text'), MAX_MESSAGE): raise ValueError('invalid_text')
                    if not 1 <= len(body.get('scope_id', '-')) <= 128: raise ValueError('invalid_scope_id')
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
                    if controller is None: return reply(503, {'error': 'character_runtime_unavailable'})
                    card = controller.interactions.get(target['request_id'])
                    if not card or card['conversation_id'] != ident or card['kind'] != 'question':
                        raise ValueError('invalid_reply_target')
                    if card['state'] != 'pending': raise ValueError('interaction_version_changed')
                    if (card['data'] or {}).get('character_id') != server.character:
                        raise ValueError('invalid_reply_target')
                    answered = controller.interactions.record_answer(card['request_id'], target['revision'], body['answers'])
                else:
                    options = {k: body[k] for k in ('look', 'look_window', 'scope_id') if k in body}
                    if 'quote_turn' in body:
                        quote = body['quote_turn']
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
            if path == '/conversations':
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
            if action == 'cancel':
                if 'run_id' not in body: raise ValueError('invalid_payload')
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
        status = 404 if code in ('unknown_conversation', 'unknown_character') else 409 if code in (
            'version_conflict', 'archived', 'busy', 'conversation_not_active', 'interaction_version_changed',
            'interaction_cancelled', 'interaction_character_changed', 'character_busy') else 400
        return reply(status, {'error': code})


def _busy(server):
    return bool(server.character_agent is not None and server.character_agent.busy() or
                any(not line.is_set() for line in tuple(server._live_lines)))
