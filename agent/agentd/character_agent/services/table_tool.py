from api import play
from infra import plugins
from tool_gateway.registry import tool

GAMES = ('twenty_one', 'dou_dizhu')
WHY = {'no_game': 'No game is on the table.',
       'character_hidden': 'You are hidden from the desktop, so there is no table: the user shows you first.'}


class CardTableTurn:
    def __init__(self, controller):
        self.server = controller.server
        self.current = lambda: False

    def open(self, current):
        self.current = current

    @staticmethod
    def tool_definitions():
        if not plugins.on('card_game'):
            return []
        return [tool(
            'card_table', 'The card table on the desktop, where you and the user play. deal: begins a new game, when the user asks to play or to play '
            'again; what you leave out stays as in the last game. It ends a game under way unfinished, so ask first unless the user said so. '
            'leave: you both get up from the table, when the user has had enough. The table opens and closes by itself after the call; where the '
            'art of the table is not downloaded yet, the app asks the user to get it instead. You cannot draw, play or buy with this.',
            {'action': {'type': 'string', 'enum': ['deal', 'leave']}, 'game': {'type': 'string', 'enum': list(GAMES)},
             'level': {'type': 'string', 'enum': ['easy', 'hard']},
             'players': {'type': 'integer', 'minimum': 2, 'maximum': 4, 'description': 'Of twenty-one, you and the user counted.'}}, ('action',))]

    def call(self, name, args):
        if not self.current():
            return {'error': {'code': 'run_cancelled'}}
        if args['action'] == 'deal':
            dealt = {**(getattr(self.server, 'card_dealt', None) or {'game': GAMES[0], 'level': 'easy', 'players': 2}),
                     **{key: args[key] for key in ('game', 'level', 'players') if key in args}}
            return {'dealt': dealt} if play.begin(self.server, **dealt) else self._refused('character_hidden')
        table = self.server.card_table
        game = table and table.game  # the one they get up from: the user may begin another meanwhile
        if game is None:
            return self._refused('no_game')
        play.leave_table(self.server, 'leave', game)
        return {'left': True}

    @staticmethod
    def _refused(code):
        return {'error': {'code': code, 'message': WHY[code]}}
