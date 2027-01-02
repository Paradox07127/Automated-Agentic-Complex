from contextlib import suppress
from datetime import datetime

from tool_gateway.registry import tool
from infra import plugins
from play.dailies import Refused, picked

PAGE = 'Features, Game Dailies'
# What the model is to tell the user; the codes are those a play.dailies.Game raises.
WHY = {
    'endfield': {
        'no_folder': 'The user has not picked the folder of MaaEnd yet, and may not have MaaEnd at all: this app does not bring it. They download it '
                     f'with the button in {PAGE}, unpack it, open it once to set up a configuration, and pick its folder on that page.',
        'not_found': f'The picked folder holds no MaaEnd: the user picks it again in {PAGE}.',
        'no_configs': 'MaaEnd has no configuration yet: the user opens it once and sets one up.',
        'unreadable': 'The files of MaaEnd (its settings or its history) cannot be read.',
        'no_config': f'MaaEnd has several configurations and the user has not picked one: {PAGE}.',
        'config_gone': f'MaaEnd no longer has the picked configuration: the user picks another in {PAGE}.',
        'web_off': 'The web service of MaaEnd is off, so it cannot be followed or stopped from here: the user turns it on in the settings of MaaEnd.',
        'already_open': 'MaaEnd is open already: the user closes it first, then asks again.',
        'open_failed': 'The system could not open MaaEnd.',
        'not_described': 'This MaaEnd describes its tasks in a way you cannot read: the user changes them in MaaEnd itself.',
        'no_task': 'It has no such task; these are the ones it has. The user adds others in MaaEnd.',
        'own_value': 'Only the user fills this in, in MaaEnd; you do not know what it holds.'},
    'arknights': {
        'no_program': f'No maa-cli was found: the user installs it as the manual says, or picks its file in {PAGE}.',
        'not_found': f'The picked maa-cli file is gone or cannot run: the user picks it again in {PAGE}.',
        'not_maa': f'The picked file does not answer as maa-cli does: the user picks it again in {PAGE}.',
        'no_core': 'maa-cli has no MaaCore yet: the user runs "maa install" once in a terminal.',
        'config_gone': f'maa-cli no longer has the picked task list: the user picks another in {PAGE}.',
        'no_playcover': f'maa-cli cannot reach the Bilibili server\'s game in PlayCover: the user picks another place of the game in {PAGE}.',
        'list_refused': 'maa-cli refuses to run the task list or the connection: "maa run <list> --dry-run" in a terminal says why.',
        'nothing_today': 'By its own conditions the picked task list has nothing to do now.',
        'open_failed': 'The system could not run maa-cli.',
        'own_list': "The user runs a task list of their own, which they change in its file; you can change the standard dailies only.",
        'always_on': 'Starting the game cannot be left out.'}}
ANY = {'running': 'A run of this game is under way; stop it first.',
       'not_running': 'You follow no run now.',
       'no_task': 'It has no such task; these are the ones it has.',
       'no_option': 'The task has no such option as it is set now: it may stand under a choice that is not made. This is how it is set.',
       'bad_value': 'The option does not take this.'}


GAME = {'type': 'string', 'enum': ['endfield', 'arknights']}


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
            {'action': {'type': 'string', 'enum': ['start', 'status', 'stop']}, 'game': GAME}, ('action',)), tool(
            'game_dailies_setup', 'What the daily tasks of the user\'s games (see game_dailies) consist of, and changing it: which tasks are on, what '
            'each does and how it is set. Without task: every task of the configuration that runs. With task alone: what it does, its options as they '
            'are set, and what each takes. With on or options as well: changes them, for all later runs, and answers with what each was and is now. '
            'Read a task before you change or explain it; do not go by memory, for the programs change often. Change only what the user asked to '
            'change, and ask when it is not clear which task or option they mean. Before you turn on something that uses up, sells, breaks down or '
            'throws away what they own, sanity potions included, ask once unless they named it. An option with filled_in_by_user holds something of '
            'theirs you do not see. One with more_choices has others besides those shown: give the word the user used as the value, and the refusal lists those that match. '
            'MaaEnd has to be closed for a change, and no run under way. Then tell what changed, by its name; '
            'with cannot_start, also what is still missing before it can run.',
            {'game': GAME, 'task': {'type': 'string', 'description': 'Its "task" in the list.'}, 'on': {'type': 'boolean'},
             'options': {'type': 'array', 'minItems': 1, 'description': 'In order: one that stands under another comes after it.', 'items': {
                 'type': 'object', 'properties': {'option': {'type': 'string'}, 'values': {'type': 'array', 'items': {'type': 'string'}, 'description':
                     '"on" or "off", the value of one choice or, with at_least and at_most, of each of that many, or one number.'}},
                 'required': ['option', 'values'], 'additionalProperties': False}}})]

    def call(self, name, args):
        return self._setup(args) if name == 'game_dailies_setup' else self._run(args)

    def _setup(self, args):
        game = args.get('game') or picked(self.controller.server.memory)
        change = {key: args[key] for key in ('on', 'options') if key in args}
        try:
            if not self.current():
                raise ValueError('run_cancelled')
            if not change:
                answer = self.controller.server.dailies[game].setup(args.get('task'))
            elif 'task' not in args:
                raise Refused('no_task', **self.controller.server.dailies[game].setup())
            else:
                answer = self.controller.server.dailies[game].change(args['task'], **change)
                self.controller.server.feed.publish('settings_changed', {'keys': ['dailies']})
            problem = self.controller.server.dailies[game].public()['problem']
            return {'game': game, **answer, **({'cannot_start': WHY[game][problem]} if problem else {})}
        except ValueError as error:
            return self._refused(game, error)

    def _run(self, args):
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
                for name in asked:
                    with suppress(ValueError):  # it ended just now
                        games[name].stop()
            elif action == 'start':
                game = args.get('game') or picked(self.controller.server.memory)
                asked = [game]
                games[game].start()
            return {'runs': {name: self._told(games[name]) for name in asked}}
        except ValueError as error:
            return self._refused(game, error)

    def _refused(self, game, error):
        code = str(error)
        why = WHY.get(game, {}).get(code) or ANY.get(code)
        return {'error': {'code': code, **({'game': game} if game else {}), **({'message': why} if why else {}), **(error.detail if isinstance(error, Refused) else {}),
                          **({'configurations': self.controller.server.dailies[game].public()['configs']} if code in ('no_config', 'config_gone') else {})}}

    @staticmethod
    def _told(game):
        run = game.newest()
        return run and {**run, **({'at': datetime.fromtimestamp(run['at']).isoformat(timespec='minutes')} if 'at' in run else {})}
