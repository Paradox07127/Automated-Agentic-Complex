import datetime
import os
import re
import time

from observation import activity
from character.behavior import category
from character.thoughts import session_names
from infra.localtime import local_time, midnight
from daemon.constants import VIEW_FRESH, RAW_KINDS
from daemon.named_sessions import session_judge
from observation import user_state
from observation.privacy import saved_value
from observation.summary import digest
from observation.timeline import READS, SEGMENT_S
from observation.user_now import ABSENT
from api.views import _window_id

RECALL = re.compile(r"刚才(那|的)?(个)?(网)?页|上一页|之前(那|的)(个)?(网)?页")
USER_KINDS = RAW_KINDS + ("prompt",)
APPROVAL_RECENT = 600.0  # seconds a decided or retired card stays in the mouth's context
APPROVAL_SHOWN = 3
APPROVAL_RESULTS = {"allow": "approved", "allow_session": "approved (and the same kind for this session)", "deny": "denied",
                    "native": "answered in the agent's own dialog", "expired": "expired unanswered",
                    "tool_event": "handled on the agent's side", "agent_stopped": "withdrawn, the session stopped",
                    "session_ended": "withdrawn, the session ended"}
SOURCES = {"prompt": "a prompt to an AI", "search": "a search box", "field": "an input field"}
FRONT_WINDOW_CHARS = 3000
RECENT_SCREEN = 3600.0  # seconds back her chat looks for the last summary
SINCE_CHARS = 1500
# Scene facts other lines of the context say.
WINDOW_FACTS = re.compile(r"The foreground window is .* in front for \d+ s$|The browser's current page is ", re.S)
TOLD_FACTS = re.compile(r"The user is at the computer|Keyboard input keeps going$|The foreground window is the terminal session |"
                        r"The browser page .* is the service session |\".*\" in the window title matches |"
                        r"The window text shows the working directory ", re.S)
INTERRUPTED = "The user cut off your last line: answer what they say now, without repeating the cut-off line."


def _clock(ts):
    return datetime.datetime.fromtimestamp(ts).strftime("%H:%M")


def _consented(record, page, typed):
    """A timeline record without what the page_text and typed_text switches keep from her chat, as _now() does."""
    target, text = record["target"], record["text"]
    if not page and record["kind"] not in READS:
        record = {**record, "window_title": None, "url_host": None}
        target = target and {"value": target["value"]} if record["kind"] == "text_input" else None
        text = None if record["kind"] == "selection" else text
    if not typed:
        target = target and {**target, "value": None}
        text = None if record["kind"] == "text_input" else text
    return {**record, "target": target, "text": text}


class ContextMixin:
    _scene = None
    _presence = None  # (presence, clock time) of user_now's presence as situation() first saw it

    def situation(self):
        """States, counts and an app category only, never titles or text."""
        window = self.attention.focus() if self.attention is not None else None
        declared = self.attention.app_category(window) if window is not None else None
        if declared is not None:
            window = {**window, "category": declared}
        focus = self.registry.body_focus()
        scene, user, now = self._scene, self.user_now.snapshot(), self.clock()
        presence = {"present": "active", "unknown": "unknown"}.get(user["presence"], "afk")
        if self._presence is None or self._presence[0] != presence:
            self._presence = (presence, now)
        since = user["absence"]["since"] if presence == "afk" else self._presence[1]
        jobs = getattr(self.character_agent, "jobs", None)
        return {"hour": datetime.datetime.now().hour, "focus_state": focus["state"],
                "pending": len(self.broker.pending()), "presence": presence,
                "presence_s": now - since, "category": category(window),
                "focus": self.focus.running(), "busy_since": focus["busy_since"], "tool_since": focus["tool_since"],
                "own_job": bool(jobs and jobs.store.list(states=("queued", "running"), limit=1)),
                "scene": scene and scene["activity"], "meeting": user["doing"] in ("meeting", "sharing"),
                "typing": user["typing"]}

    def spatial_situation(self):
        scene = self._scene = self.activity()
        if self.thoughts is not None:
            self.thoughts.observe(scene)
        run = self.attention.dwell() if self.attention is not None else None
        window_id = run[2].get("window_id") if run is not None else None
        focus = self.registry.body_focus()
        trace, user = self._turn_trace, self.user_now.snapshot()
        situation = {"fullscreen": self.gate.fullscreen, "user_speaking": self.gate.user_speaking,
                "speaking": self.busy() or bool(self._live_lines),
                "voicing": self.speech is not None and self.speech.busy(), "line_id": trace and trace["turn_id"],
                "voice_started": trace is not None and self._played_turn == trace["turn_id"],
                "typing": user["typing"], "music": user["flags"]["music"], "absence": user["absence"] and dict(user["absence"]),
                "session": focus["session"], "needs_user": focus["needs_user"],
                "state": focus["state"], "related": scene["related_session_ids"] if scene is not None else [],
                "window_id": window_id if _window_id(window_id) else None, "activity": scene and scene["activity"],
                "idle_s": self.attention.idle_s() if self.attention is not None else None}
        if trace is not None and not trace["done"] and self._traced(trace):
            situation["turn_trace"] = (trace["trace_id"], trace["turn_id"], self._trace_epoch())
        situation["may_turn"] = not self.closing and not self.resetting and not situation["fullscreen"] \
            and not self.gate.dnd and user["stage"] == "normal" and user["presence"] not in ABSENT \
            and user["doing"] not in ("meeting", "sharing") \
            and saved_value(self.privacy_config, 'render_facing_mode') == 'auto'
        return situation

    def context(self, said=None, look=None, refused=None, used=None, now=None, directives=None, quoted=None):
        """quoted: a list that takes the text read from the user's window, selection and pages instead of the answer."""
        if used is not None:
            used.append(("sessions", None))
        now = now or datetime.datetime.now().astimezone()
        shared = self.external_session_activity_allowed()
        snapshot, shows = session_judge(self) if shared else (self.registry.snapshot(), None)
        titles = self.registry.titles() if shared and self.consent.snapshot()[0]["typed_text"] else None
        names = session_names(snapshot["sessions"], titles) if shared else {}
        sessions = "; ".join(f"{names[s['display_session']]} {s['effective_state']}"
                             for s in snapshot["sessions"][:8]) \
            if shared else str(len(snapshot["sessions"]))
        shown = snapshot['focus']['display_session']
        focus = f"{names.get(shown, 'her own work' if str(shown).startswith('role:') else 'none')} " if shared else ""
        interrupted = INTERRUPTED if self.speech is not None and self.speech.interrupted() else ""
        if directives is not None and interrupted:
            directives.append(interrupted)
            interrupted = ""
        waiting = len(self.broker.pending())
        lines = (f"Local time: {local_time(now)}", snapshot["sessions"] and f"Sessions: {sessions}",
                 snapshot["focus"]["state"] != "idle" and f"Focus: {focus}{snapshot['focus']['state']}",
                 self._approvals_context(snapshot, titles, shows) if shared else waiting and f"Pending approvals: {waiting}",
                 interrupted,
                 self._attention_context(said, look, refused, used, directives=directives, quoted=quoted))
        return "\n".join(line for line in lines if line)

    def _approvals_context(self, snapshot, titles, shown):
        """titles: None without typed_text; shown(card): not of a session the user hides."""
        def card(r, limit):
            if r["kind"] == "dispatch":
                d = r["dispatch"] or {}
                where = os.path.basename(d.get("cwd") or "") or "?"
                return f"dispatch for {d.get('target')} to do \"{(d.get('prompt') or '')[:limit]}\" in {where}"
            return f"{names[r['display_session']]} wants {r['tool_name']}: {(r['tool_summary'] or '')[:limit]}"

        pending = [r for r in self.broker.pending() if r["kind"] == "dispatch" or shown(r)]
        ended = [r for r in self.broker.recent(APPROVAL_RECENT) if r["kind"] == "dispatch" or shown(r)][-APPROVAL_SHOWN:]
        names = session_names(snapshot["sessions"] + pending + ended, titles)
        text = "Pending approvals ({}): {}".format(len(pending), "; ".join(
            card(r, 200) + (" (dangerous)" if r["dangerous"] else "") for r in pending)) if pending else ""
        if ended:
            now = time.time()
            failures = [o for o in snapshot["outcomes"] if o["kind"] == "tool_failure"]
            lines = []
            for r in ended:
                result = APPROVAL_RESULTS.get(r["decision"] if r["ended_by"] == "card" else r["ended_by"], "withdrawn")
                at = now - r["ago_s"]
                failed = r["decision"] in ("allow", "allow_session") and any(
                    o["display_session"] == r["display_session"] and o.get("tool_name") == r["tool_name"]
                    and o["ts"] >= at for o in failures)
                lines.append(f"{card(r, 80)}: {result}{', then failed to run' if failed else ''}, "
                             f"{round(r['ago_s'] / 60)} min ago")
            text += f"\nRecent approvals: {'; '.join(lines)}"
        return text.lstrip("\n")

    def activity(self):
        if self.attention is None:
            return None
        correction = self.correction
        inputs = activity.snapshot(self.attention, self.registry, self.capture, self.sessions,
                                   self.user_now.snapshot(), self.gate.fullscreen)
        service = getattr(self.character_agent, "observations", None)
        understanding = service.understanding() if service else None
        inputs["interpreted"] = activity.interpreted(understanding, service.get, inputs["now"]) if service else []
        scene = activity.assemble(inputs, correction=correction)
        if understanding is not None:
            scene = {**scene, "understanding": understanding}
        if correction is not None and not scene["corrected"] and self.correction is correction:
            self.correction = None
        now = inputs["now"]
        self.user_now.activity(now, activity.DOING.get(scene["activity"], "idle"))
        with self._state_lock:  # a forget_user_state() meanwhile would be undone by update()
            kinds = USER_KINDS if self.external_session_activity_allowed() else RAW_KINDS
            events = self.attention.recent_events(now - user_state.ERROR_WINDOW, kinds=kinds)
            derived = user_state.derive(events, inputs, scene, now)
            current = self.user_state.update(derived, now, at_once=scene["corrected"],
                                             absence=self.user_now.snapshot()["absence"])
        before = current["before_away"]
        return {**scene, **self._consented_state(current),
                "before_away": before and {**self._consented_state(before), "ts": before["ts"]}, "now": self._now()}

    def _now(self):
        """Without page_text no title, page, target or selected text; typed text only with typed_text."""
        if self.timeline is None or self.observation_paused():
            return None
        now = self.timeline.now()
        page, typed = self.page_text_allowed(), self.consent.snapshot()[0]["typed_text"]
        if page and typed:
            return now
        if not page:
            now = {**now, "window": None, "artifact": None, "url_host": None,
                   "actions": [{**a, "target": None, "text": None if a["kind"] == "selection" else a["text"]}
                               for a in now["actions"]]}
        if not typed:
            now = {**now, "actions": [{**a, "text": None if a["kind"] == "text_input" else a["text"]} for a in now["actions"]]}
        return now

    def recent_screen(self):
        """The last ten-minute summary and, from the records, what was done since; "" when nothing may be read. Only of
        the time this character was there."""
        if self.timeline is None or self.observation_paused():
            return ""
        since = max(self.clock() - RECENT_SCREEN, self.character_since)
        last = next(iter(self.timeline.summaries(since, limit=1)), None)
        if last is not None:
            since = last["segment"] + SEGMENT_S
        page, typed = self.page_text_allowed(), self.consent.snapshot()[0]["typed_text"]
        records = [_consented(record, page, typed) for s in self.timeline.segments(since)
                   for record in self.timeline.records(s["segment"]) if record["ts"] >= since]
        parts = [] if last is None else [f"Summary of the ten minutes from {_clock(last['segment'])}:\n{last['text']}"]
        if records:
            parts.append(f"{'Since then' if parts else 'Lately'}:\n{digest(records, SINCE_CHARS)}")
        return "\n".join(parts)

    def forget_user_state(self):
        with self._state_lock:
            self.user_state.clear()

    def _consented_state(self, current):
        page, typed = self.page_text_allowed(), self.consent.snapshot()[0]["typed_text"]
        return {"mode": current["mode"], "stuck": current["stuck"],
                "thread": current["thread"] if page else None, "on_mind": current["on_mind"] if typed else None,
                "blocker": current["blocker"] if typed else None}

    def _attention_context(self, said=None, look=None, refused=None, used=None, directives=None, quoted=None):
        self.sync_privacy()
        read = [] if quoted is None else quoted
        note = used.append if used is not None else lambda _: None
        front = self.capture.window_text() if self.capture is not None else None
        text = self._screen_context(said, note, front, read, directives=directives) if self.attention is not None else ""
        if refused is not None:
            text += f"\nCould not see the user's window this time (reason: {refused})"
        elif look is not None:
            seen = self.capture.observation(look) or {"status": "unknown", "reason": None, "text": None}
            if seen["status"] == "cancelled" and seen["reason"] == "controls_read":
                pass
            elif seen["status"] == "ready" and seen["text"]:
                read.append(f"\nThe user's window, just looked at: {seen['text']}")
                note(("view", look))
            else:
                why = "timeout" if seen["status"] == "pending" else seen["reason"] or seen["status"]
                text += f"\nCould not see the user's window this time (reason: {why})"
        else:
            view = self.capture.view() if self.capture is not None else None
            if view and datetime.datetime.now().timestamp() - view["ts"] <= VIEW_FRESH:
                read.append(f"\nThe user's window, just looked at: {view['text']}")
                note(("view", view["request_id"]))
        if front:
            read.append(f"\nText in the user's front window ({front['app']} \"{front['title'] or ''}\"; a preview, knowledge_read of its observation has all of it): {front['text'][:FRONT_WINDOW_CHARS]}")
            note(("window_text", None))
        return text if quoted is not None else text + "".join(read)

    def _screen_context(self, said, note, front, read, directives=None):
        """front: the front window, whose title and text the caller adds, or None; read takes the text read from the screen."""
        scene = self.activity()
        current = scene["now"] if scene["now"] is not None and scene["now"]["basis"] else None
        text = f"Scene: {scene['activity']}"
        if self.page_text_allowed():  # facts carry window titles
            named = front or current and current["app"]
            text += "".join(f"; {fact}" for fact in scene["facts"]
                            if not TOLD_FACTS.match(fact) and not (named and WINDOW_FACTS.match(fact)))
        note(("activity", None))
        text += f"\nUser's mode: {scene['mode']}"
        text += ", stuck" if scene["stuck"] else ""
        text += f", working on: {scene['thread']}" if scene["thread"] else ""
        if scene["on_mind"]:
            mind = scene["on_mind"]
            text += (f"; recently typed: \"{mind['text']}\" ({SOURCES[mind['source']]}, "
                     + (f"{minutes} min ago" if (minutes := round((self.attention.clock() - mind['ts']) / 60)) else "just now") + ")")
        text += f"; stuck on: \"{scene['blocker']}\"" if scene["blocker"] else ""
        if scene["mode"] == "relaxing":
            relax_note = "The user is relaxing: keep to light topics and don't bring up work, code or to-dos; answer as usual if they ask about work."
            if directives is not None:
                directives.append(relax_note)
            else:
                text += "\n" + relax_note
        selection = self.attention.latest_selection() if self.page_text_allowed() else None
        if current is not None:
            window = "the front window below" if front and front["app"] == current["app"] else \
                current["app"] + (f' "{current["artifact"]}"' if current["artifact"] else "") if current["app"] else None
            where = window and f"{window} since {_clock(current['since'])}"
            actions = "; ".join(
                _clock(a["ts"]) + f" {a['kind']}" + (f" {a['keys']}" if a["keys"] else "")
                + (f" on {a['target']}" if a["target"] else "") + (f" in {a['app']}" if a["app"] != current["app"] else "")
                + (f': "{a["text"]}"' if a["text"] else "") for a in current["actions"]
                if not (selection and a["kind"] == "selection" and a["text"] and selection["text"].startswith(a["text"])))
            if where or actions:
                text += "\nNow: " + "; ".join(p for p in (where, actions and f"latest actions: {actions}") if p)
        today, clock_now = midnight(), datetime.datetime.now().timestamp()
        summary = self.attention.summary(today, clock_now, "app")
        top = ", ".join(f"{i['key']} {round(i['seconds'] / 60)} min" for i in summary["items"][:5])
        text += f"\nActive today: {round(summary['active_s'] / 60)} min; most used: {top}" if summary["items"] else ""
        # a user who muted breaks is not told how long they have sat there
        runs = [] if "break" in self.gate.muted else self.attention.afk_runs(today, clock_now)
        away = [run for run in runs if run[2] == "afk"]
        if away:
            start, end, _ = away[-1]
            text += f"\nAt the computer for {round((clock_now - end) / 60)} min since a break of {round((end - start) / 60)} min."
        elif runs:
            text += f"\nAt the computer for {round((clock_now - runs[0][0]) / 60)} min today."
        if selection:
            read.append(f"\nText the user selected in {selection['url_host'] or 'the browser'}: {selection['text'][:500]}")
            note(("selection", None))
        if self.page_text_allowed():
            page = self.attention.current_page()
            if page:
                shown = page["text"][:1500]
                if front and " ".join(shown.split()) in " ".join(front["text"][:FRONT_WINDOW_CHARS].split()):
                    text += f"\nThe front window shows a web page of {page['url_host'] or 'the browser'}."
                else:
                    read.append(f"\nWeb page the user is reading ({page['url_host'] or 'browser'} \"{page['title'] or ''}\"): {shown}")
                note(("page", None))
            page = self.attention.recent_page() if said and RECALL.search(said) else None
            if page:
                read.append(f"\nWeb page the user read at {datetime.datetime.fromtimestamp(page['ts']):%H:%M} "
                            f"({page['url_host'] or 'browser'} \"{page['title'] or ''}\"): {page['text'][:1500]}")
                note(("page", None))
        return text
