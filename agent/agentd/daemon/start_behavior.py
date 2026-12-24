import datetime
import threading

from character.behavior import Behavior
from character.judge import Judge
from character.proactive import Proactive
from character.signals import Signals
from character.thoughts import Thoughts
from character_agent.services.worklog_digest import project
from daemon.named_sessions import named_sessions
from infra import plugins
from personal.rituals import Rituals
from personal.worklog import work_row_allowed


def thought_work(server, allowed, cwds):
    projects = {project(cwd) for cwd in cwds} - {None}
    today = server.worklog.day(datetime.date.fromtimestamp(server.clock()).isoformat())
    if today is None or not today["headline"] or not allowed(today):
        return ""
    body = today["body"]
    lines = [f"- {p['project']}: {p['summary']}" for p in body.get("projects", []) if p["project"] in projects][:2]
    lines.append(f"Today so far: {today['headline']}")
    lines += [f"Still open: {loop}" for loop in body.get("open_loops", [])[:2]]
    return "\n".join(lines)[:400]


def start(server, store_db):
    light, awareness = plugins.on("light_ai"), plugins.on("screen_awareness")
    server.rituals = Rituals(store_db, memory=server.memory, character=lambda: server.character,
                             lock=store_db.lock,
                             summary=lambda day: server.day_session_summary(day) if plugins.on("daily_brief") else None,
                             arc=lambda day: server.day_arc(day) if plugins.on("daily_brief") else None,
                             on_change=server.ritual_check)

    def work(cwds):
        return thought_work(server, lambda row: work_row_allowed(server, row), cwds) if plugins.on("daily_brief") else ""

    if awareness and light:
        from character_agent.services.semantic import SemanticJudge
        server.proactive = Proactive(server.attention, server.gate, server.feed.publish,
                                     lambda: server.live.active() or server.busy(),
                                     judge=Judge(SemanticJudge(server.character_agent.semantic, "proactive_decide")),
                                     activity=server.activity,
                                     claim=lambda *args, **kwargs: server.claim_line(*args, **kwargs, own=True),
                                     sessions=lambda: named_sessions(server),
                                     log=server.proactive_log, user=server.user_title,
                                     language=server.word_language, work=work)

    if light:
        server.thoughts = Thoughts(server.gate, server._proactive_publish, server.character_agent.semantic,
                                   scene=server.activity, context=server._attention_context,
                                   sessions=lambda: named_sessions(server),
                                   consent=server.page_text_allowed,
                                   egress=server.egress, work=work, log=server.proactive_log, user=server.user_title)
        server.thoughts.on_decision = server._decision

    if server.proactive is not None:
        def followed(known, made):
            server.thoughts.followed(known, made)
            server.proactive.followed(known, made)
        server.character_agent.observations.on_tasks = followed
        server.proactive.judge.on_decision = server._proactive_judged

    if light:
        server.signals = Signals(server.gate, server.thoughts, server.registry, sessions=server.sessions,
                                 presence=lambda: server.user_now.snapshot()["presence"],
                                 allowed=lambda row: server.attention is not None and server._signals_allowed(row),
                                 pending=server.broker.pending, clock=server.clock,
                                 worklog=server.worklog if plugins.on("daily_brief") else None,
                                 semantic=server.character_agent.semantic, language=server.word_language,
                                 egress=server.egress,
                                 work_allowed=lambda row: work_row_allowed(server, row),
                                 look=lambda app: server.spatial.computer_use(
                                     app, server.attention.front_window(app) if server.attention else None))
    server.behavior = Behavior(server.registry.set_activity, server._decision, routine=server.spatial.director.routine,
                               state=server.state_view)
    server.spatial.director.behavior, server.spatial.director.facts = server.behavior, server.situation
    if server.character_agent is not None:
        server.character_agent.semantic.on_usage = server._decision
    server.spatial_thread = threading.Thread(target=server.spatial.run, args=(server._stopped,),
                                             daemon=True)
    server.spatial_thread.start()
    threading.Thread(target=server.presence_feed.run, args=(server._stopped,), daemon=True).start()
    threading.Thread(target=server.user_now.run, args=(server._stopped,), daemon=True).start()
