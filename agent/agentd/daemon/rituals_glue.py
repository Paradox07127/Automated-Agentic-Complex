"""Taps, gifts, rituals, proactive feedback and the gates they share."""
import datetime
import secrets

from brain.language import localized
from brain import persona
from brain.persona import BASE_LANGUAGE, cue
from daemon.constants import FEEDBACK
from personal.rituals import GREETING, TAP, TAPS, TEMPLATES, pick_line
from sessions import day_summary, threads
from voice.speech import TEXT_LANGUAGES
from infra.localtime import wall

# the renderer's touch regions; left and right are hers
TAP_REGION_TEXT = {
    "head_top": "the top of your head",
    "head": "your head",
    "face": "your face",
    "cheek_l": "your left cheek",
    "cheek_r": "your right cheek",
    "hair": "your hair",
    "accessory": "an accessory you wear",
    "chest": "your chest",
    "waist": "your waist",
    "arm": "your arm",
    "hand_l": "your left hand",
    "hand_r": "your right hand",
    "leg": "your leg",
    "skirt": "your skirt hem",
    "body": "your body",
}
# by reply language code: one gift, several; the model hears it and the chat shows it as the user's turn
GIFT_TEXT = {"zh-Hans": ("（送了你一份礼物）", "（送了你 {count} 份礼物）"), "en": ("(gave you a gift)", "(gave you {count} gifts)"),
             "ja": ("（プレゼントを贈った）", "（プレゼントを {count} 個贈った）")}


class RitualsGlueMixin:
    def _scripted_line(self, event):
        """None when this card has no matching translation."""
        if self.character is None:
            return None
        card = self.characters.load_card(self.character)
        language = self.reply_language_now() or BASE_LANGUAGE
        title = None if self.memory is None else self.memory.title()
        own = persona.localized(card, language).get("user_title", "")
        if title is not None and len(own) >= 2:
            # the card's lines spell its own title; they call the user by the name in memory instead
            card = {**card, "lines": {event: [{code: text.replace(own, title) for code, text in entry.items()}
                                              for entry in card.get("lines", {}).get(event, [])]}}
        text = pick_line(card, event, language, self._last_scripted.get((self.character, event)))
        return (event, text) if text is not None else None

    def tap(self, count=1, region=None):
        lane = self._line_lane()
        with self._slot_lock, self._switch_lock:
            if self.switch is not None:
                return 409, {"error": "switching"}
            if self.spatial.dancing():
                self.gate.report("tap", "P1", "dancing")
                return 200, {"kind": None}
            if self.live.active():
                return 200, {"kind": None}
            picked = scripted = None
            if self.mouth is None or not lane:
                picked = self.rituals.pick() if self.rituals is not None else None
                if picked:
                    event = "greeting_morning" if picked[0] == "morning" else picked[0]
                    scripted = self._scripted_line(event)
                    if scripted is None:
                        picked = None  # the ritual waits for a model; this click gets a tap line
                if not picked and region in ("cheek_l", "cheek_r"):
                    scripted = self._scripted_line("cheek_pinch") or self._scripted_line("tap")
                elif not picked:
                    event = "head_pat" if region in ("head", "head_top", "hair") else "tap"
                    scripted = self._scripted_line(event)
                if scripted is None:  # no line: she reacts to the click without speaking
                    return 200, {"kind": None}
            if self.resetting or self.busy() or self._live_lines:
                speaking = self._mouth_lock.locked() or self._streaming_lines > 0 or (self.speech is not None and self.speech.busy())
                working = not speaking and (bool(self._live_lines) or
                                            self.character_agent is not None and self.character_agent.busy())
                return 409, {"error": "busy", "while": "working" if working else "speaking"}
            if scripted is None and self.rituals is not None:
                picked = self.rituals.pick(language=self.reply_language_code())
            if picked is None:
                facts, aim = TAP if count == 1 else TAPS
                line_id = secrets.token_hex(6)
                place = TAP_REGION_TEXT[region] if region is not None else "you"
                facts = facts.format(count=count, place=place, user_title=self.user_title())
                if self.start_line(line_id, cue("tap", facts, aim, region=region, count=count),
                                   reason={"code": "tap"}, source="tap", scripted=scripted) is False:
                    return 409, {"error": "busy", "while": "dancing"}
                return 202, {"line_id": line_id, "kind": "tap"}
            kind, data = picked
            facts, aim = TEMPLATES[kind]
            line_id = secrets.token_hex(6)
            self.rituals.begin(kind, line_id)  # before the line: it may settle before start_line returns
            if self.start_line(line_id, cue(kind, facts.format(**data, user_title=self.user_title()), aim),
                               reason={"code": "ritual", "kind": kind}, source="ritual", scripted=scripted,
                               material=f"Today so far: {data['arc']}" if kind == "report" else None) is False:
                self.rituals.settled(line_id, "cancelled")  # left pending for the next tap
                return 409, {"error": "busy", "while": "dancing"}
        return 202, {"line_id": line_id, "kind": kind}

    def greet(self):
        lane = self._line_lane()
        with self._slot_lock, self._switch_lock:
            if self.switch is not None:
                return 409, {"error": "switching"}
            scripted = self._scripted_line("greeting_morning")
            if scripted is None and (self.mouth is None or not lane):
                return (503, {"error": "no_llm"}) if self.mouth is None else (200, {"line_id": None})
            if self.spatial.dancing() or self._occupied():
                return 409, {"error": "busy"}
            facts, aim = GREETING
            line_id = secrets.token_hex(6)
            if self.start_line(line_id, cue("first_meeting", facts.format(user_title=self.user_title()), aim),
                               reason={"code": "ritual", "kind": "greeting"}, source="ritual",
                               scripted=scripted) is False:
                return 409, {"error": "busy", "while": "dancing"}
        return 202, {"line_id": line_id}

    def gift(self, body):
        if len(body.get("action_id", "").encode()) > 64:
            return 400, {"error": "invalid_payload"}
        with self._slot_lock:
            if self._gift_pending is None:
                self._gift_pending = {"gift_id": secrets.token_hex(6), "count": 0, "action_ids": []}
            gift = self._gift_pending
            gift["count"] += 1
            if "action_id" in body:
                gift["action_ids"].append(body["action_id"])
            gift_id = gift["gift_id"]
        self._gift_due()
        return 202, {"gift_id": gift_id}

    def _gift_due(self):
        if self._gift_pending is None:  # _line_lane stats every local backend's path
            return
        lane = self._line_lane()
        with self._slot_lock:
            with self._switch_lock:
                with self._turn_lock:
                    if self._gift_pending is None or self.closing or self._occupied():
                        return
                    scripted = None
                    if self.mouth is None or not lane:
                        scripted = self._scripted_line("gift")
                        if scripted is None:
                            self._gift_pending = None
                            return
                    gift = self._gift_pending
                    one, many = localized(GIFT_TEXT, self.reply_language_code())
                    text = one if gift["count"] == 1 else many.format(count=gift["count"])
                    if self.start_line(secrets.token_hex(6), text, source="gift", gift=gift, scripted=scripted) is not False:
                        self._gift_pending = None

    def ritual_check(self):
        if self.rituals is None:
            return
        with self._ritual_lock:
            if not self.avatar["visible"]:
                self._ritual_kinds = None  # the shell may hold any cue, so the next check sends one
                return
            kinds = self.rituals.pending()
            if kinds == self._ritual_kinds:
                return
            self._ritual_kinds, self._ritual_since = kinds, self.clock()
            self.feed.publish("pending", {"kinds": kinds, "since": wall(self._ritual_since)})

    def _day_read(self, read):
        """root None once external session activity is not allowed through the whole read."""
        own = [] if self.sessions is None else [s.to_dict() for s in list(self.sessions.sessions.values())]
        if self.external_session_activity_allowed():
            result = read(self.ledger_root, own)
            if self.external_session_activity_allowed():
                return result
        return read(None, own)

    def day_segments(self, day):
        return self._day_read(lambda root, own: day_summary.segments(root, day, own))

    def day_session_summary(self, day):
        from daemon.main import named_sessions  # daemon.main imports this module
        return self._day_read(lambda root, own: day_summary.summarize(
            root, day, named_sessions(self) if root is not None else {"sessions": []}, own))

    def day_arc(self, day):
        """What the user worked on: the permitted day summary, else the episodes, whose text needs page_text."""
        summary = self.worklog.day(day) if self.worklog is not None and self.character_agent else None
        if summary is not None and summary["state"] == "completed" \
                and self.character_agent._permitted("days", summary):
            body = summary["body"]
            parts = [summary["headline"]] + [f"{p['project']}: {p['summary']}" if p["project"] else p["summary"]
                                             for p in body.get("projects", [])]
            if body.get("open_loops"):
                parts.append("Still open: " + ", ".join(body["open_loops"]))
            return ". ".join(part.rstrip("。.") for part in parts)[:threads.ARC_CHARS]
        if self.episodes is None or not self.page_text_allowed():
            return None
        date = datetime.date.fromisoformat(day)
        start, end = (datetime.datetime.combine(d, datetime.time()).timestamp()
                      for d in (date, date + datetime.timedelta(days=1)))
        return threads.day_arc(self.episodes.between(start, end, character_id=self.character))

    def _proactive_publish(self, event, data):
        if event == "thought" and self.proactive_log is not None:
            self.proactive_log.shown(data["id"], "thought", data["reason"], data.get("session_id"), data["text"],
                                     data.get("offer"), data.get("reply"),
                                     datetime.datetime.fromisoformat(data["at"]).timestamp())
        item = self.feed.publish(event, data)
        if event != "thought":
            return item
        # a thought she cannot say now stays text; it is not queued
        with self._announce_lock:
            if self.speech is not None and not self._text_only("proactive") and not self.closing \
                    and not self.spatial.dancing() and not self._occupied():
                agent = self.character_agent
                language = (agent.semantic.reply() if agent is not None else None) or self.reply_language_code()
                self._voice_announcement(item["seq"], data["text"], event, TEXT_LANGUAGES[language or "zh-Hans"])
        return item

    def _log_proactive_line(self, line_id, text, reason):
        if self.proactive_log is not None:
            scene = self.activity()
            subject = scene and (scene.get("subject") or scene.get("focus_id"))
            self.proactive_log.shown(line_id, "line", (reason or {}).get("kind", "comment"), subject,
                                     text, None, None, self.clock())

    def _proactive_voiced(self, line_id, text, reason):
        """The gate counts a proactive line only once it is voiced or all shown."""
        self._log_proactive_line(line_id, text, reason)
        if self.proactive is not None:
            self.proactive.voiced(line_id)
        self.gate.commit()

    def feedback(self, line_id, value):
        """The first explicit vote wins; retries cannot relabel or reward twice."""
        with self._feedback_lock:
            if self.resetting or value not in FEEDBACK:
                return False
            if line_id in self._proactive_lines:
                channel = "line"
                if line_id in self._feedback_seen:
                    return True
                self._feedback_seen.intersection_update(self._proactive_lines)
                self._feedback_seen.add(line_id)
            else:
                entry = self.proactive_log and self.proactive_log.entry(line_id)
                if not entry or entry[0] != "thought":
                    return False
                channel = "thought"
                if entry[1] in FEEDBACK:
                    return True
            self._decision("proactive.feedback", {"line_id": line_id, "value": value}, line_id)
            if self.proactive is not None:
                self.proactive.feedback(line_id, value, channel)
            if self.proactive_log is not None:
                self.proactive_log.feedback(line_id, value, self.clock())
            if self.state is not None and value == "useful":
                self.state.on_event("feedback_useful")
            return True

    def polls_paused(self):
        """Quiet mutes only her speech: her body goes on, and it settles here once it is over."""
        self._quiet_due()
        return self.resetting or self.switch is not None

    def _text_only(self, source):
        """A line or announcement of source is shown, not voiced."""
        self._quiet_due()
        return not self.character_voice_enabled or self.muted or not self.avatar["visible"] and source not in ("text", "voice", "gift") \
            or source in ("ritual", "tap") and (self.gate.meeting or self.gate.meeting_manual)

    def busy(self):
        return self._mouth_lock.locked() or self._streaming_lines > 0 or (self.speech is not None and self.speech.busy()) or \
            (self.character_agent is not None and self.character_agent.busy())
