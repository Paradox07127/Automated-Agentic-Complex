"""Run-scoped focus-session tools over the daemon's Focus, the same session POST/GET/DELETE /focus serve."""
from datetime import datetime
import math

from character.focus import MINUTES
from tool_gateway.registry import tool
from character_agent.services.workspace import _validate_arguments
from infra import plugins


class FocusTurn:
    def __init__(self, controller):
        self.controller = controller
        self.current = lambda: False

    def open(self, current):
        self.current = current

    @staticmethod
    def tool_definitions():
        """None while light_ai is off."""
        if not plugins.on('light_ai'):
            return []
        return [
            tool('focus_start', 'Start a focus session in which you keep the user company while they work: until it ends only urgent '
                 'notices reach them, and at its end you suggest a break with a short recap. Use it when the user asks you to '
                 'focus with them or keep them company for a number of minutes (e.g. "陪我专注 25 分钟", "focus with me for 25 minutes", '
                 '"25分集中に付き合って"); ask for the length if they gave none. Never start one on your own. Fails with focus_running '
                 'when one already runs.',
                 {'minutes': {'type': 'integer', 'minimum': MINUTES.start, 'maximum': MINUTES.stop - 1,
                              'description': 'The session length in minutes.'}}, ('minutes',)),
            tool('focus_status', 'Read the running focus session: its length, start, end and remaining_minutes, or focus null when none runs. '
                 'Use it when the user asks how much focus time is left or whether a session is running.', {}),
            tool('focus_stop', 'End the running focus session now, with its recap. If the user says they are done, want to stop, or '
                 'want to leave it there (e.g. "我做完了", "不做了", "就到这吧", "I\'m done", "終わった"), call it right away, however much time is '
                 'left: do not ask whether they are sure or whether to end it early, and do not offer to let it run on. Do not call it otherwise. Fails with no_focus when none runs.', {}),
        ]

    def call(self, name, args, _tool_call_id=None):
        try:
            definitions = {t['name']: t['input_schema'] for t in self.tool_definitions()}
            if name not in definitions:
                raise ValueError('unknown_focus_tool')
            _validate_arguments(args, definitions[name])
            if not self.current():
                raise ValueError('run_cancelled')
            server = self.controller.server
            if name == 'focus_start':
                return {'focus': self._public(server.focus_start(args['minutes']), server.clock())}
            if name == 'focus_stop':
                if not server.focus_stop():
                    raise ValueError('no_focus')
                return {'focus': None, 'stopped': True}
            return {'focus': self._public(server.focus.public(), server.clock())}
        except ValueError as exc:
            return {'error': {'code': str(exc)}}

    @staticmethod
    def _public(focus, now):
        if focus is None:
            return None
        local = lambda ts: datetime.fromtimestamp(ts).astimezone().isoformat()
        return {'minutes': focus['minutes'], 'started_at': local(focus['started_at']), 'until': local(focus['until']),
                'remaining_minutes': max(0, math.ceil((focus['until'] - now) / 60))}
