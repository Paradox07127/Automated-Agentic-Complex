import hashlib

from brain.language import localized
from character_agent.services.dispatch_tool import DispatchTurn
from character_agent.services.focus_tool import FocusTurn
from character_agent.services.interactions import REFUSED, approved
from character_agent.services.reminders import ReminderTurn
from infra import plugins
from personal.schedules import validate_trigger
from tool_gateway.registry import ToolSource, paged, tool


SCHEDULE_ACTIONS = {
    'zh-Hans': {'enable': '启用计划任务：{}', 'disable': '停用计划任务：{}', 'edit': '修改计划任务：{}',
                'delete': '删除计划任务：{}', 'run_now': '立即运行计划任务：{}'},
    'en': {'enable': 'Enable schedule: {}', 'disable': 'Disable schedule: {}', 'edit': 'Edit schedule: {}',
           'delete': 'Delete schedule: {}', 'run_now': 'Run schedule now: {}'},
    'ja': {'enable': 'スケジュールを有効にする：{}', 'disable': 'スケジュールを無効にする：{}', 'edit': 'スケジュールを編集：{}',
           'delete': 'スケジュールを削除：{}', 'run_now': 'スケジュールを今すぐ実行：{}'},
}
CONTINUE_CARD = {
    'zh-Hans': '继续任务：{}（{}）', 'en': 'Continue task: {} ({})', 'ja': 'タスクを続ける：{}（{}）',
}
CREATES = ('background_start', 'schedule_propose')
# The schedule fields a card's action relies on; a change to any while it waits voids the approval.
SCHEDULE_SHOWN = ('title', 'instruction', 'trigger', 'enabled', 'conversation_id', 'scope_id')


def _when(trigger):
    if trigger['kind'] == 'session_done':
        return ' '.join(['session_done', trigger.get('target') or '*', trigger.get('project') or '*'])
    days = trigger['weekdays'] if trigger['kind'] == 'daily' else [trigger['weekday']]
    return f"{trigger['kind']} {trigger['at']} ({','.join(map(str, days))})"


class OrchestrationTurn(ToolSource):
    def __init__(self, controller, text, config, character_id, scope_id, source_run_id, *, utterance=None, live_offer=None):
        self.live_offer = live_offer
        self.controller, self.text, self.config = controller, text, dict(config)
        self.character_id, self.scope_id, self.source_run_id = character_id, scope_id, source_run_id
        self.current = lambda: False
        self.spawned = []
        self._writes = {}
        self.parts = (ReminderTurn(controller, source_run_id), FocusTurn(controller),
                      DispatchTurn(controller, text if utterance is None else utterance, source_run_id, character_id))

    def open(self, current):
        self.current = current
        for part in self.parts: part.open(current)

    def tool_definitions(self):
        c = self.controller
        tools = self.catalog(jobs=c.jobs is not None, dispatch=plugins.on('personal_agent'))
        if self.live_offer:
            tools.append(tool("desktop_live", "Propose the current user message for a live walkthrough, annotation "
                              "or changing shared view. Only the user's own message goes to the protected panel "
                              "for review. No new request until the user accepts. Do not repeat the task elsewhere."))
        return tools

    @staticmethod
    def catalog(*, jobs=True, dispatch=True):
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
        base = [*ReminderTurn.tool_definitions(), *FocusTurn.tool_definitions(), *(DispatchTurn.tool_definitions() if dispatch else [])]
        if not jobs:
            return base
        return [*base,
            tool('schedule_propose', 'Propose a recurring background task that you run yourself at a set local time or each time a dispatched session ends. '
                 'To notify the user at a time use reminder_create; a wish without a timetable is a memory of kind agreement. '
                 'Saved disabled, unless enabled asks the user on a card to turn it on now.',
                 {**schedule, 'enabled': {'type': 'boolean'}},
                 ('title', 'instruction', 'trigger')),
            tool('schedules_list', 'Read a bounded page of saved local schedules with their trigger and enabled state, when the user asks what is scheduled. '
                 'Read-only: change one with schedule_update. Follow next_offset for more.', page),
            tool('schedule_update', 'Enable, disable, edit, delete or run now one saved schedule. '
                 'Every call shows the user a confirmation card and changes nothing until they allow it; until the result comes back say only that you asked. '
                 'edit takes at least one of title, instruction and trigger; other actions take none.',
                 {'schedule_id': {**ident, 'description': 'The schedule\'s schedule_id.'},
                  'action': {'type': 'string', 'enum': ['enable', 'disable', 'edit', 'delete', 'run_now']}, **schedule},
                 ('schedule_id', 'action')),
            tool('background_start', 'Run an authorized part of the current request in the background while you keep talking with the user: '
                 'work that writes files, takes several tool steps or more than about 20 seconds. The same character and kernel own it. '
                 'It inherits the current file scope and cannot widen permission or start nested jobs. '
                 'Returns the job id with state queued: it has not run yet, so check background_status before reporting a result.',
                 {'title': {'type': 'string', 'maxLength': 200, 'description': 'Short name the user sees in the task list.'},
                  'instruction': {**text, 'description': 'Self-contained instructions: what to do, which material to use, and the expected output.'}}, ('title', 'instruction')),
            tool('background_status', 'Read a bounded page of background jobs with state, result summary and files, '
                 'when the user asks how a job is going or to find the job_id or task_id to continue or cancel. '
                 'Filter states (e.g. queued and running) to find older active work. succeeded means the job is finished.',
                 {**page,'states':{'type':'array','items':{'type':'string','enum':['queued','running','succeeded','failed','cancelled','interrupted']},'maxItems':6,
                  'description':'Only jobs in these states; omit for all.'}}),
            tool('background_cancel', 'Cancel only the background job the user names in the current message (by its title or id, '
                 'or a plain "stop it" when exactly one job is active); take job_id from background_start or background_status. '
                 'New chat alone never cancels a job. Returns whether the job was cancelled.', {'job_id': ident}, ('job_id',)),
            tool('task_continue', 'Continue earlier work only when the user explicitly asks to continue a previous task or background job. '
                 'Find it first in the task index or background_status, then pass its task_id or job_id; the current user message is its new instruction. '
                 'Shows the user a confirmation card first and continues nothing until they allow it (otherwise error user_declined, approval_expired when the card went unanswered, or user_dismissed). '
                 'The continuation is queued in the background with the same task, file scope and checkpoint; '
                 'queued is not completed. Use it instead of a new task_plan or background_start for the same work.',
                 {'task_id': {**ident, 'description': 'The earlier task; give this or job_id.'}, 'job_id': {**ident, 'description': 'The earlier background job; give this or task_id.'}}),
        ]

    def call(self, name, args, tool_call_id=None):
        part = next((part for part in self.parts if name in [t['name'] for t in part.tool_definitions()]), None)
        if part is not None:
            value = part.call(name, args)
        elif name in CREATES:
            key = hashlib.sha256(repr([self.source_run_id, name, args]).encode()).hexdigest()
            value = self._writes.get(key) or self._dispatch(name, args)
            if 'error' not in value:
                self._writes[key] = value
        else:
            value = self._dispatch(name, args)
        return self.controller.knowledge().sanitize(value, part='orchestration')

    def _dispatch(self, name, args):
        c = self.controller
        if not self.current(): return {'error': {'code': 'run_cancelled'}}
        try:
            if name == 'desktop_live':
                return self.live_offer()
            if name in ('schedule_propose', 'schedules_list', 'schedule_update'):
                store = c.server.schedules_store()
                if store is None:
                    raise ValueError('no_schedules')
                if name == 'schedule_propose':
                    enabled = bool(args.get('enabled'))
                    history = c.server.history
                    conversation_id = history.conversations.active if history else None
                    if enabled:
                        validate_trigger(args['trigger'])
                        if not args['title'].strip() or not args['instruction'].strip():
                            raise ValueError('invalid_schedule')
                        c.server.schedule_context(conversation_id, self.scope_id)
                        language = c.semantic.reply()
                        title = localized(SCHEDULE_ACTIONS, language)['enable'].format(args['title'])
                        if (outcome := self._approved(title, args, language)) != 'allowed':
                            return {'error': {'code': REFUSED[outcome]}}
                        c.server.schedule_context(conversation_id, self.scope_id)
                    item = store.add(args['title'], args['instruction'], args['trigger'], enabled=False,
                        created_from='agent_proposal', conversation_id=conversation_id, scope_id=self.scope_id)
                    if enabled:
                        item = store.update(item['schedule_id'], {'enabled': True})
                        return {'schedule': item, 'message': 'Enabled after user confirmation.'}
                    return {'schedule': item, 'message': 'Saved disabled; it runs only after the user enables it on the schedules page.'}
                if name == 'schedule_update':
                    return self._schedule_update(store, args)
                page, after = paged(store.list(), args)
                return {'schedules': page, 'next_offset': after}
            if name == 'background_status':
                page, after = paged(c.jobs.store.list(states=args.get('states') or None), args)
                for record in page:
                    result = record.get('result')
                    if result:
                        record['result'] = {'reply': (result.get('reply') or '')[:4000],
                            'reply_truncated': len(result.get('reply') or '') > 4000, 'error': result.get('error'),
                            'task_id': result.get('task_id'),
                            'artifacts': [{k: a.get(k) for k in ('path', 'absolute_path', 'version')}
                                          for a in (result.get('validation') or {}).get('artifacts', [])[:12]]}
                return {'jobs': page, 'next_offset': after}
            if name == 'background_start':
                job = c.submit_job(args['title'], self.text, args['instruction'], self.scope_id,
                    config=self.config, character_id=self.character_id, source_run_id=self.source_run_id,
                    valid=self.current)
                self.spawned.append(job['job_id'])
                return job
            if name == 'background_cancel':
                job = c.jobs.store.get(args['job_id'])
                if job is None:
                    raise ValueError('unknown_job')
                return {'job_id': args['job_id'], 'cancelled': c.jobs.cancel(args['job_id'])}
            if name == 'task_continue':
                if not args.get('task_id') and not args.get('job_id'):
                    raise ValueError('continue_target_required')
                job_id = args.get('job_id') or (c._job_tasks().get(args['task_id']) or {}).get('job_id')
                if job_id:
                    target = c.jobs.store.get(job_id)
                    if target is None:
                        raise ValueError('unknown_job')
                else:
                    target = c.server.tasks.get(args['task_id'])
                    if target is None:
                        raise ValueError('unknown_task')
                language = c.semantic.reply()
                if (outcome := self._approved(localized(CONTINUE_CARD, language).format(target['title'], self.text), args, language)) != 'allowed':
                    return {'error': {'code': REFUSED[outcome]}}
                job = c.job_runner.resume_job(job_id, text=self.text) if job_id else c.job_runner.adopt_task(
                    args['task_id'], self.text, self.text,
                    config=self.config, character_id=self.character_id, source_run_id=self.source_run_id, valid=self.current)
                self.spawned.append(job['job_id'])
                return {k: job[k] for k in ('job_id', 'run_id', 'state')}
        except ValueError as exc:
            return {'error': {'code': str(exc)}}

    def _approved(self, title, args, language):
        return approved(self.controller.interactions, self.source_run_id, title, dict(args), valid=self.current,
                        character_id=self.character_id, scope_id=self.scope_id, language=language)

    def _schedule_update(self, store, args):
        c, ident, action = self.controller, args['schedule_id'], args['action']
        changes = {k: args[k] for k in ('title', 'instruction', 'trigger') if k in args}
        if (action == 'edit') != bool(changes):
            raise ValueError('invalid_schedule_update')
        item = store.get(ident)
        if item is None:
            raise ValueError('unknown_schedule')
        label = item['title']
        if action == 'edit':
            if 'trigger' in changes:
                changes['trigger'] = validate_trigger(changes['trigger'])
            shown = lambda key, value: _when(value) if key == 'trigger' else value
            label += ' (' + '; '.join(f'{shown(k, item[k])} → {shown(k, v)}' for k, v in changes.items()) + ')'
        language = c.semantic.reply()
        title = localized(SCHEDULE_ACTIONS, language)[action].format(label)
        if (outcome := self._approved(title, args, language)) != 'allowed':
            return {'error': {'code': REFUSED[outcome]}}
        if action == 'enable':
            c.server.schedule_context(item['conversation_id'], item['scope_id'])
        if action in ('enable', 'disable'):
            changes = {'enabled': action == 'enable'}
        saved = store.get(ident)
        if saved is None:
            raise ValueError('unknown_schedule')
        if any(saved[key] != item[key] for key in SCHEDULE_SHOWN):
            raise ValueError('schedule_changed')
        if action == 'delete':
            store.delete(ident)
            return {'schedule': None, 'deleted': True}
        if action == 'run_now':
            job = c.server._submit_schedule(store, store.run_now(ident), manual=True)
            return {'schedule': store.get(ident), 'job_id': job['job_id']}
        return {'schedule': store.update(ident, changes, expected={key: item[key] for key in SCHEDULE_SHOWN})}
