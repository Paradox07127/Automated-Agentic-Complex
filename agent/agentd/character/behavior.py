"""Behavior tick:the character's background activity and mood, from closed sets (C1 `activity`, `mood`), by the rules
below."""
import logging
import random
import secrets
import threading
import time

from character.character_state import TIRED
from infra.loop_failures import LoopFailures

LOG = logging.getLogger(__name__)

ACTIVITIES = ("idle", "relax", "fidget", "think", "wait", "react", "yawn", "sleep", "fly", "guard")
# Played once by the renderer, which then returns to the sustained activity; never sent while speaking.
ONE_SHOT = {"fidget", "react", "yawn"}
MOODS = ("normal", "happy", "sad", "surprised", "sleepy", "low")
TICK = 90.0  # seconds between ticks when nothing changes
POLL = 5.0  # seconds between local checks for a changed situation
RECORD_AGAIN = 1800.0  # seconds after which an unchanged behavior.ticked is recorded again
SLEEP_AFTER = 600.0  # AFK seconds before sleep
SLEEP_AFTER_TIRED = 300.0  # the same while her energy is under TIRED
FIDGET_AFTER = 180.0  # seconds of relax before a fidget
YAWN_GAP = 1800.0
YAWN_HOURS = (23, 0, 1, 2, 3, 4)
EVENT_FRESH = 60.0  # seconds a result may still cause a react, and the least gap between two session ends' reacts
SESSION_ENDS = {"session_done", "session_error", "session_failed"}  # a Claude or Codex session's turn ended
JOB_ENDS = {"job_done", "job_failed"}  # one of her own background jobs ended
HAPPY = {"dispatch_done", "session_done", "job_done"}
BUSY = {"running_tool", "thinking", "compacting", "subagent"}
FLY_AFTER = 150.0  # seconds her session has been busy without a break before she flies instead of thinks
FLY_LONGEST = 90.0  # seconds a fly lasts at most before she thinks again
FLY_GAP = 600.0  # seconds after a fly ended before she may fly again
NO_FLY = ("meeting", "fullscreen", "typing")  # situation flags of the no-interrupt zone
GUARD_TOOL_AFTER = 120.0  # seconds her session runs a tool without a break before she stands guard over it
GUARD_FOR = (30.0, 90.0)  # seconds such a guard lasts, uniform
GUARD_GAP = 900.0  # seconds after such a guard ended before a tool run may raise another
NEEDS_USER = ("awaiting_approval", "awaiting_input", "error")  # the user is needed: any guard gives way at once
# bundle id -> category; only the category reaches the model, never the app's window title.
CATEGORIES = {"com.microsoft.VSCode": "coding", "com.apple.dt.Xcode": "coding", "com.todesktop.230313mzl4w4u92": "coding",
              "com.jetbrains": "coding", "com.apple.Terminal": "terminal", "com.googlecode.iterm2": "terminal",
              "com.github.wez.wezterm": "terminal", "net.kovidgoyal.kitty": "terminal", "dev.warp.Warp-Stable": "terminal",
              "com.google.Chrome": "browsing", "com.apple.Safari": "browsing", "company.thebrowser.Browser": "browsing",
              "org.mozilla.firefox": "browsing", "com.anthropic.claudefordesktop": "assistant",
              "com.apple.finder": "files", "com.apple.Preview": "reading", "com.microsoft.Word": "writing",
              "com.apple.iWork.Pages": "writing", "notion.id": "writing", "com.spotify.client": "media",
              "com.apple.Music": "media", "us.zoom.xos": "meeting", "com.microsoft.teams2": "meeting",
              "com.figma.Desktop": "canvas", "com.apple.ScreenSharing": "remote_desktop"}
# The Windows helper's app_id, lower-cased: an exe name, or a packaged app's AUMID by its package name.
WINDOWS_CATEGORIES = {**dict.fromkeys(("code.exe", "cursor.exe", "devenv.exe", "idea64.exe", "pycharm64.exe", "webstorm64.exe",
                                       "rider64.exe", "clion64.exe", "goland64.exe", "sublime_text.exe"), "coding"),
                      **dict.fromkeys(("windowsterminal.exe", "microsoft.windowsterminal", "microsoft.windowsterminalpreview",
                                       "wezterm-gui.exe", "alacritty.exe", "warp.exe", "cmd.exe", "powershell.exe", "pwsh.exe"),
                                      "terminal"),
                      **dict.fromkeys(("chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "vivaldi.exe", "opera.exe",
                                       "thebrowsercompany.arc"), "browsing"),
                      **dict.fromkeys(("claude.exe", "claude"), "assistant"), "explorer.exe": "files",
                      **dict.fromkeys(("acrobat.exe", "acrord32.exe", "sumatrapdf.exe"), "reading"),
                      **dict.fromkeys(("winword.exe", "notion.exe"), "writing"),
                      **dict.fromkeys(("spotify.exe", "spotifyab.spotifymusic", "appleinc.applemusicwin", "vlc.exe"), "media"),
                      **dict.fromkeys(("zoom.exe", "ms-teams.exe", "msteams", "teams.exe"), "meeting"),
                      "figma.exe": "canvas", "mstsc.exe": "remote_desktop"}
# Last part of the app's LSApplicationCategoryType (C6 front.category) -> category, for bundles CATEGORIES lacks;
# any `games` or `*-games` is "game".
APP_CATEGORIES = {"developer-tools": "coding", "video": "media", "entertainment": "media", "music": "media",
                  "graphics-design": "canvas"}
CATEGORY_NAMES = {"coding": "coding", "terminal": "terminal", "browsing": "browsing the web",
                  "assistant": "using an AI assistant", "files": "organizing files", "reading": "reading documents",
                  "writing": "writing", "media": "music or video", "meeting": "meeting", "game": "gaming",
                  "other": "other", "canvas": "using a canvas", "remote_desktop": "using remote desktop"}
def category(window):
    bundle = (window or {}).get("bundle_id") or ""
    found = next((c for prefix, c in CATEGORIES.items() if bundle == prefix or bundle.startswith(prefix + ".")), None)
    found = found or WINDOWS_CATEGORIES.get(bundle.lower().split("!")[0].split("_")[0] if "!" in bundle else bundle.lower())
    if found:
        return found
    declared = (window or {}).get("category")
    kind = declared.rsplit(".", 1)[-1] if isinstance(declared, str) else ""
    return "game" if kind == "games" or kind.endswith("-games") else APP_CATEGORIES.get(kind, "other")


class Behavior:
    def __init__(self, observe, emit, clock=time.time, speaking=lambda: False, state=None, rng=None, routine=None):
        """observe() -> situation dict; emit(activity, mood) publishes it; speaking() -> bool;
        state: her CharacterState, None leaves it out; routine: her Routine, whose guard she shows and which
        hears the user's presence and app category."""
        self.observe, self.emit, self.clock, self.speaking = observe, emit, clock, speaking
        self.state = state
        self.rng, self.routine = rng or random.Random(), routine
        self._tool_since = None  # when the focus session started running a tool, while it does
        self._guard_until = None  # end of the guard a long tool run raised, while it holds
        self._guard_after = None  # clock time a tool run may raise another guard
        self.last = None  # the last emitted (activity, mood)
        self.sustained, self.sustained_since = None, None
        self.recent = []
        self._event = None  # (kind, ts) of a result not yet reacted to
        self._ended_at = {}  # "session" | "job" -> when the last such end that may react came
        self._fly_ended = None  # when her last fly ended
        self._yawned = None
        self._signature, self._ticked = None, None
        self._recorded, self._recorded_at = None, None  # the last behavior.ticked attrs on_decision took, and when
        self._lock = threading.Lock()
        self.on_decision = None  # callable(kind, attrs, key); whatever it raises is dropped

    def event(self, kind):
        """A result: dispatch_done | dispatch_failed | session_failed from an announce, session_done | session_error
        when the focus session ends, job_done | job_failed when one of her own jobs ends; session ends and job ends
        each react at most once per EVENT_FRESH."""
        with self._lock:
            now = self.clock()
            group = "session" if kind in SESSION_ENDS else "job" if kind in JOB_ENDS else None
            if group is not None:
                if group in self._ended_at and now - self._ended_at[group] < EVENT_FRESH:
                    return
                self._ended_at[group] = now
            self._event = (kind, now)
            if kind == "session_done" and self.routine is not None:
                self.routine.after_celebration(now)

    def run(self, stop, skip=lambda: False):
        """skip() -> True leaves this poll out (agentd's reset, an open character switch, or she is hidden)."""
        failures = LoopFailures(LOG)
        while not stop.wait(POLL):
            if skip():
                continue
            with failures("behavior.poll"):  # a failed tick leaves the current activity
                self.poll()

    def poll(self):
        situation = self.observe()
        now = self.clock()
        with self._lock:
            self._see(situation, now)
        signature = tuple(situation[k] for k in ("focus_state", "pending", "presence", "category")) + \
            (situation["hour"], situation.get("focus"), situation.get("own_job"), self._guard(situation, now),
             self._fly(situation, now))
        if signature != self._signature or self._ticked is None or now - self._ticked >= TICK or self._event:
            self._signature = signature
            self.tick(situation)

    def tick(self, situation=None):
        situation = situation or self.observe()
        with self._lock:
            now = self.clock()
            self._ticked = now
            self._see(situation, now)
            if self.state is not None:
                self.state.advance(now)
            if self._event and now - self._event[1] > EVENT_FRESH:
                self._event = None
            # sleep, wait, guard, fly and think have hard conditions
            hard = situation["presence"] == "afk" and situation["presence_s"] >= self._sleep_after() \
                or situation["pending"] or self._guard(situation, now) or situation["focus_state"] in BUSY \
                or situation.get("focus") or situation.get("own_job")
            rules = self._rules(situation, now)
            choice, reason = rules, "hard_rule" if hard else "rules"
            if not self._allowed(choice):
                choice, reason = self._rules(situation, now, one_shot=False), "repeat_one_shot"
            options = list(dict.fromkeys(c[0] for c in (rules, choice)))
            if choice[0] in ONE_SHOT and self.speaking():
                self._report(options, None, "speaking")
                return  # the renderer drops a one-shot that arrives mid-speech; decide again next tick
            self._apply(choice, now)
            self._report(options, choice, reason)

    def _report(self, options, choice, reason):
        if self.on_decision is None:
            return
        attrs = {"options": options, "chosen": choice and choice[0], "mood": choice and choice[1], "reason": reason}
        if self.state is not None:
            attrs["state"] = self.state.labels()
        now = self.clock()
        if attrs == self._recorded and now - self._recorded_at < RECORD_AGAIN:
            return
        try:
            self.on_decision("behavior.ticked", attrs, secrets.token_hex(8))
            self._recorded, self._recorded_at = attrs, now
        except Exception:  # a decision record never changes the tick
            pass

    def _tired(self):
        return self.state is not None and self.state.snapshot()["energy"] < TIRED

    def _sleep_after(self):
        return SLEEP_AFTER_TIRED if self._tired() else SLEEP_AFTER

    def _rules(self, situation, now, one_shot=True):
        # a sustained activity is happy while her mood is well above its baseline, else sleepy while her energy is
        # under SLEEPY, else low while her mood is well below its baseline; only a failure makes her sad
        mood = "normal" if self.state is None else self.state.mood_label("normal")
        if situation["presence"] == "afk" and situation["presence_s"] >= self._sleep_after():
            return "sleep", mood
        if one_shot and self._event:
            return "react", "happy" if self._event[0] in HAPPY else "sad"
        if situation["pending"]:
            return "wait", mood
        if self._guard(situation, now):
            return "guard", mood
        if self._fly(situation, now):
            return "fly", mood
        # focus: the user's own focus session (character.focus); own_job: one of her own background jobs is queued or running
        if situation["focus_state"] in BUSY or situation.get("focus") or situation.get("own_job"):
            return "think", mood
        if one_shot and (situation["hour"] in YAWN_HOURS or self._tired()) \
                and (self._yawned is None or now - self._yawned >= YAWN_GAP):
            return "yawn", "normal"
        if one_shot and self.sustained == "relax" and now - self.sustained_since >= FIDGET_AFTER:
            return "fidget", "normal"
        return ("relax" if situation["presence"] == "active" else "idle"), mood

    def _see(self, situation, now):
        """Follows the tool run that may raise a guard, ends any guard while the user is needed, and tells the routine
        what it reads off the situation."""
        state = situation["focus_state"]
        self._tool_since = (now if self._tool_since is None else self._tool_since) if state == "running_tool" else None
        if state in NEEDS_USER:
            self._guard_until = None
            if self.routine is not None:
                self.routine.yield_guard(now)
        elif self._guard_until is not None and now >= self._guard_until:
            self._guard_until = None
        elif self._guard_until is None and self._tool_since is not None and now - self._tool_since >= GUARD_TOOL_AFTER \
                and (self._guard_after is None or now >= self._guard_after) and situation["presence"] == "active" \
                and not any(situation.get(k) for k in NO_FLY):
            self._guard_until = now + self.rng.uniform(*GUARD_FOR)
            self._guard_after = self._guard_until + GUARD_GAP
        if self.routine is not None:
            self.routine.see(presence=situation["presence"], category=situation["category"])

    def _guard(self, situation, now):
        """Gaming, a long tool run (for GUARD_FOR) or her routine; the latter two never in the no-interrupt zone."""
        if situation["focus_state"] in NEEDS_USER or situation["presence"] != "active":
            return False
        if situation.get("scene") == "gaming":
            return True
        if any(situation.get(k) for k in NO_FLY):
            return False
        return self._guard_until is not None and now < self._guard_until \
            or self.routine is not None and self.routine.doing(now) == "guard"

    def _fly(self, situation, now):
        since = situation.get("busy_since")  # when the focus session last went busy
        if self.sustained == "fly":
            if now - self.sustained_since >= FLY_LONGEST:
                return False
        elif self._fly_ended is not None and now - self._fly_ended < FLY_GAP:
            return False
        return situation["focus_state"] in BUSY and since is not None and now - since >= FLY_AFTER \
            and situation["presence"] == "active" and not any(situation.get(k) for k in NO_FLY)

    def _allowed(self, choice):
        activity = choice[0]
        if activity in ONE_SHOT and self.last is not None and self.last[0] == activity:
            return False
        return activity != "fidget" or self.sustained == "relax"

    def _apply(self, choice, now):
        activity = choice[0]
        if activity == "react":
            self._event = None
        elif activity == "yawn":
            self._yawned = now
        elif activity == "fidget":
            self.sustained_since = now  # the next fidget waits another FIDGET_AFTER
        if activity not in ONE_SHOT and activity != self.sustained:
            if self.sustained == "fly":
                self._fly_ended = now
            self.sustained, self.sustained_since = activity, now
        if self.state is not None:
            self.state.on_event("activity", activity=activity)
        if choice != self.last:
            self.last = choice
            self.recent = (self.recent + [activity])[-3:]
            self.emit(*choice)
