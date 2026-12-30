import datetime
import threading

from character.behavior import Behavior
from character.gate import GROUPS
from character.letters import Letters
from character.signals import Signals
from character.thoughts import Thoughts
from character_agent.services.coding_sessions import turn_at
from character_agent.services.worklog_digest import project
from daemon.named_sessions import named_sessions
from infra import plugins
from infra.localtime import midnight
from personal.rituals import Rituals

CHAT_TURNS = 2  # of the chat with the user, that a line of her own is worded with


def start_thoughts(server):
    """What she says on her own, and what gives her a reason to."""
    def work_allowed(row):
        return not server.observation_paused() and server.kept_allowed(row["requires"])

    def work(cwds):
        if not plugins.on("daily_brief"):
            return ""
        projects = {project(cwd) for cwd in cwds} - {None}
        today = server.worklog.day(datetime.date.fromtimestamp(server.clock()).isoformat())
        if today is None or not today["headline"] or not work_allowed(today):
            return ""
        body = today["body"]
        lines = [f"- {p['project']}: {p['summary']}" for p in body.get("projects", []) if p["project"] in projects][:2]
        lines.append(f"Today so far: {today['headline']}")
        lines += [f"Still open: {loop}" for loop in body.get("open_loops", [])[:2]]
        return "\n".join(lines)[:400]

    def said_today(group):
        return server.proactive_log.count([kind for kind, of in GROUPS.items() if of == group] or [group], midnight(server.clock()))

    def greeting():
        scripted = server._scripted_line("greeting_back") or server.recorded_line("greeting")
        return scripted and scripted[1]

    server.gate.said_today = said_today
    server.thoughts = Thoughts(server.gate, server._proactive_publish, server.character_agent.semantic,
                               scene=server.activity, context=server._attention_context,
                               sessions=lambda: named_sessions(server),
                               consent=lambda: server.attention is not None and server.screen_text_allowed(),
                               egress=server.egress, work=work, log=server.proactive_log, user=server.user_title,
                               busy=lambda: server._talking() or server.spatial.dancing(),
                               stay=lambda: server.attention.dwell() if server.attention is not None else None,
                               glance=lambda: server.glance_over if server.glance(None, None) is None else None,
                               greeting=greeting, clock=server.clock,
                               known=lambda: server.character_agent.knowledge().known(),
                               tasks=lambda: server.character_agent.observations.tasks(),
                               loaded=lambda: server.character is not None,
                               chat=lambda: server.history.exchanges(server.character, CHAT_TURNS),
                               feeling=server.mood.feeling)
    server.thoughts.on_decision = server._decision
    server.signals = Signals(server.gate, server.thoughts, server.registry, sessions=server.sessions,
                             presence=lambda: server.user_now.snapshot()["presence"],
                             allowed=server._signals_allowed,
                             read_turn=lambda ident, until: turn_at(server, ident, until),
                             pending=server.broker.pending, clock=server.clock,
                             worklog=server.worklog if plugins.on("daily_brief") else None,
                             semantic=server.character_agent.semantic, language=server.word_language,
                             egress=server.egress,
                             work_allowed=work_allowed,
                             look=lambda app: server.spatial.computer_use(
                                 app, server.attention.front_window(app) if server.attention else None))


def start(server, store_db):
    server.rituals = Rituals(store_db, memory=server.memory, character=lambda: server.character)
    server.letters = Letters(store_db, server.inbox.letters)
    if plugins.on("light_ai"):
        start_thoughts(server)
        if server.character_agent.observations is not None:
            server.character_agent.observations.on_tasks = server.thoughts.followed
    server.behavior = Behavior(server.show_body, server._decision, routine=server.spatial.director.routine,
                               mood=server.mood)
    server.spatial.director.behavior, server.spatial.director.facts = server.behavior, server.situation
    server.behavior.first_face = server.failure_face
    server.character_agent.semantic.on_usage = server._decision
    server.spatial_thread = threading.Thread(target=server.spatial.run, args=(server._stopped,),
                                             daemon=True)
    server.spatial_thread.start()
    threading.Thread(target=server.presence_feed.run, args=(server._stopped,), daemon=True).start()
    threading.Thread(target=server.user_now.run, args=(server._stopped,), daemon=True).start()
