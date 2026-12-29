from datetime import datetime

from tool_gateway.registry import tool
from infra import plugins
from play.dailies import picked

PAGE = 'Features, Game Dailies'
# What the model is to tell the user; the codes are those a play.dailies.Game raises.
WHY = {
    'endfield': {
        'no_folder': f'The user has not picked the folder of MaaEnd yet: {PAGE}.',
        'not_found': f'The picked folder holds no MaaEnd: the user picks it again in {PAGE}.',
        'no_configs': 'MaaEnd has no configuration yet: the user opens it once and sets one up.',
        'unreadable': 'The files of MaaEnd (its settings or its history) cannot be read.',
        'no_config': f'MaaEnd has several configurations and the user has not picked one: {PAGE}.',
        'config_gone': f'MaaEnd no longer has the picked configuration: the user picks another in {PAGE}.',
        'web_off': 'The web service of MaaEnd is off, so it cannot be followed or stopped from here: the user turns it on in the settings of MaaEnd.',
        'already_open': 'MaaEnd is open already: the user closes it first, then asks again.',
        'open_failed': 'The system could not open MaaEnd.'},
    'arknights': {
        'no_program': f'No maa-cli was found: the user installs it as the manual says, or picks its file in {PAGE}.',
        'not_found': f'The picked maa-cli file is gone or cannot run: the user picks it again in {PAGE}.',
        'not_maa': f'The picked file does not answer as maa-cli does: the user picks it again in {PAGE}.',
        'no_core': 'maa-cli has no MaaCore yet: the user runs "maa install" once in a terminal.',
        'config_gone': f'maa-cli no longer has the picked task list: the user picks another in {PAGE}.',
        'no_playcover': f'maa-cli cannot reach the Bilibili server\'s game in PlayCover: the user picks another place of the game in {PAGE}.',
        'list_refused': 'maa-cli refuses to run the task list or the connection: "maa run <list> --dry-run" in a terminal says why.',
        'nothing_today': 'By its own conditions the picked task list has nothing to do now.',
        'open_failed': 'The system could not run maa-cli.'}}
ANY = {'running': 'A run of this game is under way; stop it first.',
       'not_running': 'You follow no run now.'}


class DailiesTurn:
    def __init__(self, controller):
        self.controller = controller
        self.current = lambda: False

    def open(self, current):
        self.current = current

    @staticmethod
    def tool_definitions():
        if not plugins.on('game_dailies'):
            return []
        return [tool(
            'game_dailies', "The daily tasks of the user's games: endfield (Arknights: Endfield), done by MaaEnd, and arknights (Arknights), done by "
            'maa-cli, both programs of the user\'s own. Leave game out when the user names none: start then takes the game they picked in the settings. start '
            'runs only when the user asks for it now (e.g. "帮我清日常", "do my dailies", "日課をやって"); it cannot be set for later. status: how far each game is, task by task, or how '
            'its last run ended and when. stop asks a run to stop: say that it has stopped only once a status says state stopped, until then that you '
            'have asked. When a run ends the user is told without you, so do not wait for it or ask again and again. Tell only what the result says: '
            'unknown means that nobody knows, not_begun that no task began, and why a task failed is only in the log of the program.',
            {'action': {'type': 'string', 'enum': ['start', 'status', 'stop']}, 'game': {'type': 'string', 'enum': ['endfield', 'arknights']}},
            ('action',))]

    def call(self, name, args):
        games, action = self.controller.server.dailies, args['action']
        asked = [args['game']] if 'game' in args else list(games)
        game = None
        try:
            if not self.current():
                raise ValueError('run_cancelled')
            if action == 'stop':
                asked = [name for name in asked if games[name].current()]
                if not asked:
                    raise ValueError('not_running')
                for game in asked:
                    games[game].stop()
            elif action == 'start':
                game = args.get('game') or picked(self.controller.server.memory)
                asked = [game]
                games[game].start()
            return {'runs': {name: self._told(games[name]) for name in asked}}
        except ValueError as error:
            code = str(error)
            why = ANY.get(code) or WHY.get(game, {}).get(code)
            return {'error': {'code': code, **({'game': game} if game else {}), **({'message': why} if why else {}),
                              **({'configurations': games[game].public()['configs']} if code in ('no_config', 'config_gone') else {})}}

    @staticmethod
    def _told(game):
        run = game.newest()
        return run and {**run, **({'at': datetime.fromtimestamp(run['at']).isoformat(timespec='minutes')} if 'at' in run else {})}
