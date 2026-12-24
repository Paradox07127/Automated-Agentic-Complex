from datetime import datetime

from infra.request_schemas_generated import REQUEST_SCHEMAS
from tool_gateway.registry import paged, tool

FIELDS = REQUEST_SCHEMAS['timed-change-request.json']['properties']
SNOOZE = 900  # seconds
SHOWN = ('id', 'does', 'text', 'instruction', 'clock', 'days', 'event', 'state', 'last_job_id', 'last_error')


def _local(at):
    return datetime.fromtimestamp(at).astimezone().isoformat()


class TimedTurn:
    def __init__(self, controller, scope_id, work):
        """work: whether this run may set work for later."""
        self.controller, self.scope_id, self.work = controller, scope_id, work
        self.current = lambda: False

    def open(self, current):
        self.current = current

    def tool_definitions(self):
        return self.catalog(self.work)

    @staticmethod
    def catalog(work=True):
        does = {'does': {'type': 'string', **FIELDS['does'], 'description': 'tell (default): you remind the user. work: you do instruction yourself in the background.'},
                'instruction': {**FIELDS['instruction'], 'description': 'work: what each run does, complete enough to work without this conversation.'}} \
            if work else {}
        return [tool(
            'timed', "What comes later, in one list: reminders" + (" and work you do yourself" if work else "") + ". Acts at once. "
            "add needs text and one time: in_seconds, at, clock or event; ask if the time is unclear. change takes what is new. snooze puts off "
            "this occurrence only, 15 minutes without a time. done closes a reminder that came due. delete takes it out for good and returns "
            "it: add puts it back. list first for an id.",
            {'action': {'type': 'string', 'enum': ['add', 'list', 'change', 'snooze', 'done', 'pause', 'resume', *(['run_now'] if work else []), 'delete']},
             'id': {'type': 'string', 'maxLength': 64},
             'text': {**FIELDS['text'], 'description': 'What to remind of, or the name of the work.'},
             **does,
             'in_seconds': {'type': 'integer', 'minimum': 1},
             'at': {'type': 'string', 'maxLength': 40, 'description': 'Once, local time: 2026-11-18T09:00.'},
             'clock': {**FIELDS['clock'], 'description': 'Repeats at this local HH:MM, on days.'},
             'days': {**FIELDS['days'], 'description': 'Monday=1 ... Sunday=7. Left out: every day; in a change, the days it has.'},
             'event': {**FIELDS['event'], 'description': 'session_done: a Claude Code or Codex session ends' + (
                 ' (work: only one you dispatched)' if work else '') + '; every: each time. approval_waiting: an approval waited this long.'},
             'offset': {'type': 'integer', 'minimum': 0}},
            ('action',))]

    def _public(self, item):
        return {**{key: item[key] for key in SHOWN if item[key] is not None},
                **({} if item['at'] is None else {'at': _local(item['at'])}), **({'snoozed': True} if item['snoozed'] else {})}

    @staticmethod
    def _spec(args, now):
        """The fields of args as the store takes them."""
        spec = {key: args[key] for key in FIELDS if key in args}
        if 'in_seconds' in args:
            if 'at' in spec:
                raise ValueError('invalid_time')
            spec['at'] = now + args['in_seconds']
        elif 'at' in spec:
            try:
                spec['at'] = datetime.fromisoformat(spec['at']).timestamp()
            except (ValueError, OverflowError, OSError):
                raise ValueError('invalid_time') from None
        return spec

    def call(self, name, args):
        server, action = self.controller.server, args['action']
        store = server.timed
        try:
            if not self.current():
                raise ValueError('run_cancelled')
            if store is None:
                raise ValueError('timed_unavailable')
            if action == 'list':
                page, after = paged([item for item in store.list() if item['state'] != 'done'], args)
                return {'items': [self._public(item) for item in page], 'next_offset': after, 'now': _local(store.clock())}
            spec = self._spec(args, store.clock())
            if action == 'add':
                if 'text' not in spec:
                    raise ValueError('text_required')
                return {'saved': self._public(server.add_timed(server.history.conversations.active, self.scope_id, **spec))}
            ident = args.get('id', '')
            if action == 'delete':
                return {'deleted': self._public(server.delete_timed(ident))}
            if action == 'run_now':
                job = server.run_timed(store.get(ident), ahead=True)
                return {'saved': self._public(store.get(ident)), 'work_id': job['job_id']}
            if action == 'snooze':
                item = store.snooze(ident, spec.get('at', store.clock() + SNOOZE))
            elif action == 'done':
                item = store.complete(ident)
            elif action == 'change':
                if not spec:
                    raise ValueError('nothing_to_change')
                item = server.change_timed(ident, spec, self.scope_id)
            else:
                item = server.change_timed(ident, {'state': 'on' if action == 'resume' else 'off'})
            return {'saved': self._public(item)}
        except ValueError as exc:
            return {'error': {'code': getattr(exc, 'code', str(exc))}}
