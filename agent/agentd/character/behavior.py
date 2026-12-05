"""Behavior: her mood, the results she reacts to, and the label of what her body does, which her face, bubble and desktop
presence show (C1 `activity`, `mood`, closed sets). The Director (character/director.py) decides the activity."""
import secrets
import threading
import time

ACTIVITIES = ("idle", "relax", "fidget", "think", "wait", "react", "yawn", "sleep", "fly", "guard")
MOODS = ("normal", "happy", "sad", "surprised", "sleepy", "low")
RECORD_AGAIN = 1800.0  # seconds after which an unchanged behavior.ticked is recorded again
EVENT_FRESH = 60.0  # seconds a result may still cause a react, and the least gap between two session ends' reacts
SESSION_ENDS = {"session_done", "session_error", "session_failed"}  # a Claude or Codex session's turn ended
JOB_ENDS = {"job_done", "job_failed"}  # one of her own background jobs ended
HAPPY = {"dispatch_done", "session_done", "job_done"}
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
    def __init__(self, emit, clock=time.time, state=None, routine=None):
        """emit(activity, mood) publishes the label; state: her CharacterState, None leaves it out; routine: her Routine,
        which a session's done offers a tea break."""
        self.emit, self.clock, self.state, self.routine = emit, clock, state, routine
        self._event = None  # (kind, ts) of a result not yet reacted to
        self._ended_at = {}  # "session" | "job" -> when the last such end that may react came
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

    def reaction(self, now):
        """The mood of the react a result still fresh calls for, happy or sad, taken; None for none."""
        with self._lock:
            event, self._event = self._event, None
            if event is None or now - event[1] > EVENT_FRESH:
                return None
            return "happy" if event[0] in HAPPY else "sad"

    def mood(self):
        """Her sustained mood: happy while her mood is well above its baseline, else sleepy while her energy is under
        SLEEPY, else low while her mood is well below its baseline, else normal; only a failure's react is sad."""
        if self.state is None:
            return "normal"
        self.state.advance(self.clock())
        return self.state.mood_label("normal")

    def show(self, activity, mood, reason, cause, previous):
        """The Director's activity, as it changes: her state hears it, her face and bubble get it with mood, and
        behavior.ticked records it with reason (hard_rule or rules), its cause and the activity before."""
        with self._lock:
            if self.state is not None:
                self.state.on_event("activity", activity=activity)
            self.emit(activity, mood)
            self._report({"options": [activity], "chosen": activity, "mood": mood, "reason": reason, "cause": cause,
                          "previous": previous})

    def _report(self, attrs):
        if self.on_decision is None:
            return
        if self.state is not None:
            attrs["state"] = self.state.labels()
        now = self.clock()
        if attrs == self._recorded and now - self._recorded_at < RECORD_AGAIN:
            return
        try:
            self.on_decision("behavior.ticked", attrs, secrets.token_hex(8))
            self._recorded, self._recorded_at = attrs, now
        except Exception:  # a decision record never changes the activity
            pass
