from character_agent.services.focus_tool import FocusTurn
from character_agent.services.reminders import ReminderTurn
from character_agent.services.work import WorkTurn
from tool_gateway.registry import ToolSource, paged, tool


CREATES = ('work_start', 'schedule_create')


class OrchestrationTurn(ToolSource):
    def __init__(self, controller, text, config, character_id, scope_id, source_run_id, *, utterance=None, live_offer=None):
        self.live_offer = live_offer
        self.controller, self.scope_id = controller, scope_id
        self.current = lambda: False
        self._made = {}  # what this run started, by the call that did: the harness may send a call again
        work = WorkTurn(controller, text, text if utterance is None else utterance, config, character_id, scope_id, source_run_id)
        self.spawned, self.parts = work.spawned, (ReminderTurn(controller, source_run_id), FocusTurn(controller), work)

    def open(self, current):
        self.current = current
        for part in self.parts: part.open(current)

    def tool_definitions(self):
        tools = self.catalog(jobs=self.controller.jobs is not None)
        if self.live_offer:
            tools.append(tool("desktop_live", "Propose the current user message for a live walkthrough, annotation "
                              "or changing shared view. Only the user's own message goes to the protected panel "
                              "for review. No new request until the user accepts. Do not repeat the task elsewhere."))
        return tools

    @staticmethod
    def catalog(*, jobs=True):
        text = {'type': 'string', 'minLength': 1, 'maxLength': 2000}
        ident = {'type': 'string', 'minLength': 1, 'maxLength': 128}
        page = {'offset': {'type': 'integer', 'minimum': 0, 'maximum': 90}, 'limit': {'type': 'integer', 'minimum': 1, 'maximum': 10}}
        schedule = {'title': {'type': 'string', 'minLength': 1, 'maxLength': 200, 'description': 'Short name shown on the schedules page.'},
                  'instruction': {**text, 'description': 'What each run should do, complete enough to work without this conversation.'},
                  'trigger': {'type': 'object', 'additionalProperties': False, 'required': ['kind'],
                      'description': 'System local time. daily needs at and weekdays, weekly needs weekday and at. session_done: when a Claude Code or Codex session you dispatched ends, never one the user started.',
                      'properties': {
                      'kind': {'type': 'string', 'enum': ['daily', 'weekly', 'session_done']},
                      'at': {'type': 'string', 'description': '24-hour HH:MM.'},
                      'weekdays': {'type': 'array', 'minItems': 1, 'maxItems': 7, 'description': 'Monday=1 ... Sunday=7.',
                          'items': {'type': 'integer', 'minimum': 1, 'maximum': 7}},
                      'weekday': {'type': 'integer', 'minimum': 1, 'maximum': 7, 'description': 'Monday=1.'},
                      'target': {'type': 'string', 'enum': ['claude', 'codex'], 'description': 'session_done: omit for either.'},
                      'project': {'type': 'string', 'description': 'session_done: project folder name; omit for any.'}}}}
        base = [*ReminderTurn.tool_definitions(), *FocusTurn.tool_definitions()]
        if not jobs:
            return base
        return [*base, *WorkTurn.tool_definitions(),
            tool('schedule_create', 'Save a recurring task that you run yourself in the background at a set local time or each time a dispatched session '
                 'ends. It is on at once. To notify the user at a time use reminder_create; a wish without a timetable is a memory of kind agreement.',
                 schedule, ('title', 'instruction', 'trigger')),
            tool('schedules_list', 'Read a bounded page of saved local schedules with their trigger and enabled state, when the user asks what is scheduled. '
                 'Read-only: change one with schedule_update. Follow next_offset for more.', page),
            tool('schedule_update', 'Enable, disable, edit, delete or run now one saved schedule, at once, as the user asked. '
                 'edit takes at least one of title, instruction and trigger; other actions take none. '
                 'delete returns what was deleted: schedule_create puts it back if the user wants it again.',
                 {'schedule_id': {**ident, 'description': 'The schedule\'s schedule_id.'},
                  'action': {'type': 'string', 'enum': ['enable', 'disable', 'edit', 'delete', 'run_now']}, **schedule},
                 ('schedule_id', 'action')),
        ]

    def call(self, name, args, tool_call_id=None):
        key = repr((name, args)) if name in CREATES else None
        value = self._made.get(key)
        if value is None:
            part = next((part for part in self.parts if name in [t['name'] for t in part.tool_definitions()]), self)
            value = part._dispatch(name, args) if part is self else part.call(name, args)
            if key and 'error' not in value:
                self._made[key] = value
        return self.controller.knowledge().sanitize(value, part='orchestration')

    def _dispatch(self, name, args):
        if not self.current(): return {'error': {'code': 'run_cancelled'}}
        try:
            if name == 'desktop_live':
                return self.live_offer()
            store = self.controller.server.schedules_store()
            if store is None:
                raise ValueError('no_schedules')
            if name == 'schedule_create':
                return self._schedule_create(store, args)
            if name == 'schedule_update':
                return self._schedule_update(store, args)
            page, after = paged(store.list(), args)
            return {'schedules': page, 'next_offset': after}
        except ValueError as exc:
            return {'error': {'code': str(exc)}}

    def _schedule_create(self, store, args):
        server = self.controller.server
        conversation_id = server.history.conversations.active
        server.schedule_context(conversation_id, self.scope_id)
        return {'schedule': store.add(args['title'], args['instruction'], args['trigger'], enabled=True, created_from='agent_proposal',
                                      conversation_id=conversation_id, scope_id=self.scope_id)}

    def _schedule_update(self, store, args):
        server, ident, action = self.controller.server, args['schedule_id'], args['action']
        changes = {k: args[k] for k in ('title', 'instruction', 'trigger') if k in args}
        if (action == 'edit') != bool(changes):
            raise ValueError('invalid_schedule_update')
        item = store.get(ident)
        if item is None:
            raise ValueError('unknown_schedule')
        if action == 'delete':
            store.delete(ident)
            return {'deleted': item}
        if action == 'run_now':
            job = server._submit_schedule(store, store.run_now(ident), manual=True)
            return {'schedule': store.get(ident), 'work_id': job['job_id']}
        if action == 'enable':
            server.schedule_context(item['conversation_id'], item['scope_id'])
        return {'schedule': store.update(ident, changes or {'enabled': action == 'enable'})}
