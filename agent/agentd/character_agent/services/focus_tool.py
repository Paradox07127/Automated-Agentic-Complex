from datetime import datetime
import math

from character.focus import MINUTES
from tool_gateway.registry import tool
from infra import plugins


LENGTH = {'type': 'integer', 'minimum': MINUTES.start, 'maximum': MINUTES.stop - 1}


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
                 '"25分集中に付き合って"); ask for the length if they gave none. When they ask for several rounds with breaks (e.g. "专注 25 分钟'
                 '休息 5 分钟来 4 轮", "four rounds of 25 with 5-minute breaks"), start it once with rounds: it goes on by itself, you tell '
                 'them when each round and each break is over, and in a break the other notices reach them too. Never start one on your own. Fails with focus_running when one already runs.',
                 {'minutes': {**LENGTH, 'description': 'The length of a round in minutes.'},
                  'rounds': {'type': 'integer', 'minimum': 1, 'description': 'How many rounds. Default: 1, with no break after it.'},
                  'break_minutes': {**LENGTH, 'description': 'The length of the break between two rounds in minutes. Default: 5.'}},
                 ('minutes',)),
            tool('focus_extend', 'Add minutes to the round or the break of the focus session that runs now; the rounds after it keep their '
                 'length. Use it when the user asks for more time (e.g. "再加 10 分钟", "10 more minutes", "あと10分"). Fails with no_focus '
                 'when none runs.', {'minutes': {**LENGTH, 'description': 'How many minutes to add.'}}, ('minutes',)),
            tool('focus_skip_break', 'End the break of the focus session now and begin its next round. Use it when the user wants to go on '
                 'without resting (e.g. "不休息了，继续", "skip the break", "休憩はいい"). Fails with no_break when no break runs.', {}),
            tool('focus_status', 'Read the running focus session, or focus null when none runs: state, focus in a round and break between two; '
                 'the round, or the one before the break, of rounds; started_at, until and remaining_minutes of the round or break that runs '
                 'now, added minutes included; minutes and break_minutes, the planned lengths. '
                 'Use it when the user asks how much focus time is left or whether a session is running.', {}),
            tool('focus_stop', 'End the running focus session now, with its recap and all rounds to come. If the user says they are done, want to stop, or '
                 'want to leave it there (e.g. "我做完了", "不做了", "就到这吧", "I\'m done", "終わった"), call it right away, however much time is '
                 'left: do not ask whether they are sure or whether to end it early, and do not offer to let it run on. Do not call it otherwise. Fails with no_focus when none runs.', {}),
        ]

    def call(self, name, args):
        try:
            if not self.current():
                raise ValueError('run_cancelled')
            server = self.controller.server
            if name == 'focus_start':
                return {'focus': self._public(server.focus_start(**args), server.clock())}
            if name == 'focus_extend':
                return {'focus': self._public(server.focus_extend(args['minutes']), server.clock())}
            if name == 'focus_skip_break':
                return {'focus': self._public(server.focus_skip_break(), server.clock())}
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
        return {'state': 'break' if focus['resting'] else 'focus', **{key: focus[key] for key in ('round', 'rounds', 'minutes', 'break_minutes')},
                'started_at': local(focus['started_at']), 'until': local(focus['until']),
                'remaining_minutes': max(0, math.ceil((focus['until'] - now) / 60))}
