"""Run-scoped reminder tools backed by the product's persistent reminder store."""
from datetime import datetime
import hashlib

from character_agent.services.workspace import _validate_arguments
from personal.commitments import occurrence
from tool_gateway.registry import paged, tool


class ReminderTurn:
    def __init__(self, controller, source_run_id):
        self.controller, self.run_id = controller, source_run_id
        self.current = lambda: False

    def open(self, current):
        self.current = current

    @staticmethod
    def tool_definitions():
        due = {'type': 'string', 'minLength': 20, 'maxLength': 64,
               'description': 'Future ISO 8601 date and time with an explicit UTC offset, e.g. 2026-11-18T09:00:00+08:00. Ask the user if their date/time is ambiguous.'}
        due_in = {'type': 'integer', 'minimum': 1, 'maximum': 366 * 86400,
                  'description': 'Seconds from now, counted on the program\'s clock when it gets this call; '
                                 'prefer it to due_at for any "in N seconds/minutes/hours" request.'}
        trigger = {'type': 'object', 'additionalProperties': False, 'required': ['kind'],
                   'description': 'Instead of due_at: session_done fires when a Claude or Codex session finishes (agent omitted: either; session_id: only that one); approval_waiting fires when an approval has waited minutes. Missed if it has not fired within 24 h.',
                   'properties': {'kind': {'type': 'string', 'enum': ['session_done', 'approval_waiting']},
                                  'agent': {'type': 'string', 'enum': ['claude', 'codex']},
                                  'session_id': {'type': 'string', 'minLength': 1, 'maxLength': 128},
                                  'minutes': {'type': 'integer', 'minimum': 1, 'maximum': 1440}}}
        return [
            tool('reminders_list', 'Read the user\'s saved reminders with id, text, local due time, repeat or trigger, status and current revision, plus the current local time. '
                 'Use it when the user asks what reminders they have, and before reminder_update, which needs the id and revision; active_only (default true) hides finished and cancelled ones. '
                 'A fulfilled status never proves the user heard it or finished the underlying task.',
                 {'offset': {'type': 'integer', 'minimum': 0, 'maximum': 10000},
                  'limit': {'type': 'integer', 'minimum': 1, 'maximum': 20},
                  'active_only': {'type': 'boolean', 'description': 'Only armed or triggered reminders; defaults to true.'}}),
            tool('reminder_create', 'Save a reminder that notifies the user later; '
                 'for work you should do on a schedule use schedule_propose, for a long-term objective goal_create. '
                 'Timing, exactly one of: due_in_seconds when the user says how long from now ("in 90 seconds", "in 2 hours"); '
                 'due_at for a clock time or date, plus repeat daily or weekdays (Mon-Fri) at that local time when repeating; '
                 'or trigger for when a session finishes or an approval has waited. Returns the saved id and exact time.',
                 {'text': {'type': 'string', 'minLength': 1, 'maxLength': 500, 'description': 'What to remind about.'}, 'due_at': due,
                  'due_in_seconds': due_in,
                  'repeat': {'type': 'string', 'enum': ['daily', 'weekdays'], 'description': 'For repeating reminders.'}, 'trigger': trigger},
                 ('text',)),
            tool('reminder_update', 'Cancel, reschedule, complete or snooze a saved reminder, with its id and current revision from reminders_list. '
                 'For reschedule and snooze give exactly one of the new due_at or due_in_seconds: snooze moves only this occurrence of a repeating reminder, '
                 'reschedule moves its series too. This changes only the reminder, not the underlying task.',
                 {'reminder_id': {'type': 'string', 'minLength': 1, 'maxLength': 128},
                  'expected_revision': {'type': 'integer', 'minimum': 1, 'description': 'The reminder\'s current revision from reminders_list.'},
                  'action': {'type': 'string', 'enum': ['cancel', 'reschedule', 'complete', 'snooze']},
                  'due_at': {**due, 'description': 'reschedule and snooze only: the new time. ' + due['description']},
                  'due_in_seconds': {**due_in, 'description': 'reschedule and snooze only: the new time. ' + due_in['description']}},
                 ('reminder_id', 'expected_revision', 'action')),
        ]

    @staticmethod
    def _time(value, now):
        if not isinstance(value, str):
            raise ValueError('invalid_reminder_time')
        try:
            when = datetime.fromisoformat(value.replace('Z', '+00:00'))
        except ValueError:
            raise ValueError('invalid_reminder_time') from None
        if when.tzinfo is None:
            raise ValueError('reminder_timezone_required')
        due = when.timestamp()
        if not now < due <= now + 366 * 86400:
            raise ValueError('reminder_time_out_of_range')
        return due

    @staticmethod
    def _trigger(value, repeat):
        """The store's trigger: session_done with agent (None: either) and an optional session_id, or
        approval_waiting with minutes; a trigger never repeats."""
        if repeat is None and value['kind'] == 'session_done' and 'minutes' not in value:
            return {'kind': 'session_done', 'agent': value.get('agent'),
                    **({'session_id': value['session_id']} if 'session_id' in value else {})}
        if repeat is None and value['kind'] == 'approval_waiting' and set(value) == {'kind', 'minutes'}:
            return {'kind': 'approval_waiting', 'minutes': value['minutes']}
        raise ValueError('invalid_reminder_trigger')

    @staticmethod
    def _public(item):
        return {**item, 'due_at_iso': None if item['due_at'] is None else
                datetime.fromtimestamp(item['due_at']).astimezone().isoformat(),
                'delivery_evidence': 'not_confirmed' if item['seen_at'] is None else 'card_shown',
                'underlying_task_completed': None}

    def call(self, name, args, _tool_call_id=None):
        try:
            definitions = {t['name']: t['input_schema'] for t in self.tool_definitions()}
            if name not in definitions:
                raise ValueError('unknown_reminder_tool')
            _validate_arguments(args, definitions[name])
            store = self.controller.server.commitments
            if store is None:
                raise ValueError('reminders_unavailable')
            with store.lock:
                if not self.current():
                    raise ValueError('run_cancelled')
                if name == 'reminders_list':
                    page, after = paged(store.list(('armed', 'triggered') if args.get('active_only', True) else None), args)
                    return {'items': [self._public(i) for i in page],
                            'next_offset': after,
                            'now': datetime.fromtimestamp(store.clock()).astimezone().isoformat()}
                if name == 'reminder_create':
                    if not args['text'].strip():
                        raise ValueError('reminder_instruction_required')
                    if sum(k in args for k in ('due_at', 'due_in_seconds', 'trigger')) != 1:
                        raise ValueError('reminder_time_or_trigger_required')
                    trigger = self._trigger(args['trigger'], args.get('repeat')) if 'trigger' in args else None
                    now, relative = store.clock(), args.get('due_in_seconds')
                    due = None if trigger else now + relative if relative is not None else self._time(args['due_at'], now)
                    if args.get('repeat'):
                        due = occurrence(due, args['repeat'], now)
                    # A retry of a relative request names the same reminder though the clock has moved on.
                    identity = [self.run_id, name, args['text'], due if relative is None else {'in': relative},
                                args.get('repeat'), trigger]
                    key = hashlib.sha256(repr(identity).encode()).hexdigest()
                    item = store.add(args['text'], due, self.run_id, repeat=args.get('repeat'), trigger=trigger,
                                     request_key=key, due_in=relative)
                    action = 'added'
                else:
                    ident = args['reminder_id']
                    key = hashlib.sha256(repr([self.run_id, name, ident, args['action'], args['expected_revision'],
                                               args.get('due_at'), args.get('due_in_seconds')]).encode()).hexdigest()
                    if args['action'] in ('cancel', 'complete') and ('due_at' in args or 'due_in_seconds' in args):
                        raise ValueError('unexpected_reminder_time')
                    if args['action'] == 'cancel':
                        item = store.cancel(ident, expected_revision=args['expected_revision'], request_key=key)
                        action = 'cancelled'
                    elif args['action'] == 'complete':
                        item = store.complete(ident, expected_revision=args['expected_revision'], request_key=key)
                        action = 'completed'
                    else:
                        if 'due_at' in args and 'due_in_seconds' in args:
                            raise ValueError('invalid_reminder_time')
                        now = store.clock()
                        due = now + args['due_in_seconds'] if 'due_in_seconds' in args else self._time(args.get('due_at'), now)
                        current = store._get(ident)
                        # A snooze is one occurrence and may land on any day; a reschedule moves the series.
                        if args['action'] == 'reschedule' and current and current['repeat']:
                            due = occurrence(due, current['repeat'], now)
                        move = store.postpone if args['action'] == 'snooze' else store.snooze
                        item = move(ident, due, expected_revision=args['expected_revision'], request_key=key,
                                    due_in=args.get('due_in_seconds'))
                        action = 'snoozed'
                receipt_revision = item['revision']
                latest = store._get(item['id'])
                if latest is None:
                    raise ValueError('reminder_deleted')
                if latest['revision'] == receipt_revision:
                    self.controller.server.feed.publish('commitment', {'action': action, 'commitment': latest})
            return {'reminder': self._public(latest), 'write_receipt_revision': receipt_revision,
                    'authority': 'model_proposed', 'saved': True}
        except (ValueError, OverflowError, OSError) as exc:
            return {'error': {'code': str(exc)}}
