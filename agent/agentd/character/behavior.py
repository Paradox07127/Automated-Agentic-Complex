"""Behavior: her mood, the results she reacts to, and the label of what her body does, which her face, bubble and desktop
presence show (C1 `activity`, `mood`, closed sets). The Director (character/director.py) decides the activity."""
import logging
import secrets
import threading
import time

LOG = logging.getLogger(__name__)
ACTIVITIES = ("idle", "relax", "fidget", "think", "wait", "react", "yawn", "sleep", "fly", "guard")
# How a pack's clip name ends when it starts a chain that points with the arm held out forward at shoulder height; no
# pack table marks a point. The Director's guide level plays the first such clip the loaded pack has, as its chain runs.
POINTS = ("_state_pointfront_start", "_state_point3_start", "_state_pointsword_start")
RECORD_AGAIN = 1800.0  # seconds after which an unchanged behavior.ticked is recorded again
EVENT_FRESH = 60.0  # seconds a result may still cause a react
HAPPY = {"dispatch_done", "session_done", "job_done"}
# (category, macOS bundle ids, Windows app ids) of one app or family; only the category reaches the model, never the
# app's window title. A bundle id also matches the ids under it (`com.jetbrains` covers `com.jetbrains.pycharm`). A
# Windows app id is the helper's app_id lower-cased: an exe name, or a packaged app's AUMID by its package name.
APPS = (
    ("coding", ("com.microsoft.VSCode", "com.microsoft.VSCodeInsiders"), ("code.exe", "code - insiders.exe")),
    ("coding", ("com.todesktop.230313mzl4w4u92",), ("cursor.exe",)),
    ("coding", ("com.exafunction.windsurf",), ("windsurf.exe",)),
    ("coding", ("dev.zed.Zed",), ("zed.exe",)),
    ("coding", ("com.apple.dt.Xcode",), ()),
    ("coding", (), ("devenv.exe",)),
    ("coding", ("com.jetbrains", "com.google.android.studio"),
     ("idea64.exe", "pycharm64.exe", "webstorm64.exe", "rider64.exe", "clion64.exe", "goland64.exe", "phpstorm64.exe",
      "rustrover64.exe", "datagrip64.exe", "studio64.exe")),
    ("coding", ("com.sublimetext.4", "com.sublimetext.3"), ("sublime_text.exe",)),
    ("terminal", ("com.apple.Terminal", "com.googlecode.iterm2"),
     ("windowsterminal.exe", "microsoft.windowsterminal", "microsoft.windowsterminalpreview", "cmd.exe", "powershell.exe",
      "pwsh.exe")),
    ("terminal", ("com.github.wez.wezterm",), ("wezterm-gui.exe",)),
    ("terminal", ("net.kovidgoyal.kitty", "com.mitchellh.ghostty", "org.alacritty"), ("alacritty.exe",)),
    ("terminal", ("dev.warp.Warp-Stable",), ("warp.exe",)),
    ("browsing", ("com.google.Chrome",), ("chrome.exe",)),
    ("browsing", ("com.microsoft.edgemac",), ("msedge.exe",)),
    ("browsing", ("org.mozilla.firefox",), ("firefox.exe",)),
    ("browsing", ("company.thebrowser.Browser", "company.thebrowser.dia"), ("thebrowsercompany.arc", "arc.exe")),
    ("browsing", ("com.brave.Browser",), ("brave.exe",)),
    ("browsing", ("com.vivaldi.Vivaldi",), ("vivaldi.exe",)),
    ("browsing", ("com.operasoftware.Opera",), ("opera.exe",)),
    ("browsing", ("com.apple.Safari",), ()),
    ("browsing", (), ("360se.exe", "360chrome.exe", "qqbrowser.exe", "sogouexplorer.exe")),
    ("assistant", ("com.anthropic.claudefordesktop",), ("claude.exe", "claude")),
    ("assistant", ("com.openai.chat",), ("chatgpt.exe",)),
    ("assistant", ("com.openai.codex",), ("codex.exe",)),
    ("writing", ("com.microsoft.Word",), ("winword.exe",)),
    ("writing", ("com.apple.iWork.Pages", "com.kingsoft.wpsoffice.mac"), ("wps.exe",)),
    ("writing", ("notion.id",), ("notion.exe",)),
    ("writing", ("md.obsidian",), ("obsidian.exe",)),
    ("writing", ("com.apple.Notes", "com.apple.TextEdit"), ("notepad.exe", "microsoft.windowsnotepad")),
    ("writing", ("com.evernote.Evernote",), ("evernote.exe",)),
    ("writing", ("com.microsoft.onenote.mac",), ("onenote.exe",)),
    ("writing", ("abnerworks.Typora",), ("typora.exe",)),
    ("writing", ("net.shinyfrog.bear",), ()),
    ("spreadsheet", ("com.microsoft.Excel", "com.apple.iWork.Numbers"), ("excel.exe", "et.exe")),
    ("spreadsheet", ("com.microsoft.Powerpoint", "com.apple.iWork.Keynote"), ("powerpnt.exe", "wpp.exe")),
    ("chat", ("com.tencent.xinWeChat",), ("wechat.exe", "weixin.exe")),
    ("chat", ("com.tencent.qq",), ("qq.exe",)),
    ("chat", ("com.tencent.WeWorkMac",), ("wxwork.exe",)),
    ("chat", ("com.alibaba.DingTalkMac",), ("dingtalk.exe",)),
    ("chat", ("com.bytedance.macos.feishu", "com.electron.lark"), ("feishu.exe", "lark.exe")),
    ("chat", ("com.tinyspeck.slackmacgap",), ("slack.exe",)),
    ("chat", ("com.hnc.Discord",), ("discord.exe",)),
    ("chat", ("ru.keepcoder.Telegram", "org.telegram.desktop"), ("telegram.exe",)),
    ("chat", ("net.whatsapp.WhatsApp",), ("whatsapp.exe",)),
    ("chat", ("com.apple.MobileSMS",), ()),
    ("chat", ("com.apple.mail", "com.microsoft.Outlook"), ("outlook.exe", "olk.exe")),
    ("chat", ("org.mozilla.thunderbird",), ("thunderbird.exe",)),
    ("meeting", ("us.zoom.xos",), ("zoom.exe",)),
    ("meeting", ("com.microsoft.teams2", "com.microsoft.teams"), ("ms-teams.exe", "msteams", "teams.exe")),
    ("meeting", ("com.tencent.meeting",), ("wemeetapp.exe",)),
    ("meeting", ("com.apple.FaceTime", "Cisco-Systems.Spark"), ("webex.exe",)),
    ("canvas", ("com.figma.Desktop",), ("figma.exe",)),
    ("canvas", ("com.bohemiancoding.sketch3",), ()),
    ("canvas", ("com.adobe.Photoshop",), ("photoshop.exe",)),
    ("canvas", ("com.adobe.illustrator",), ("illustrator.exe",)),
    ("canvas", ("com.adobe.PremierePro",), ("adobe premiere pro.exe",)),
    ("canvas", ("com.adobe.AfterEffects",), ("afterfx.exe",)),
    ("canvas", ("org.blenderfoundation.blender",), ("blender.exe",)),
    ("canvas", ("com.lemon.lvpro",), ("jianyingpro.exe",)),
    ("canvas", ("com.lemon.lvoverseas",), ("capcut.exe",)),
    ("canvas", ("com.apple.FinalCut", "com.blackmagic-design.DaVinciResolve"), ("resolve.exe",)),
    ("canvas", ("com.apple.logic10", "com.apple.garageband10"), ()),
    ("canvas", ("org.kde.krita",), ("krita.exe",)),
    ("files", ("com.apple.finder",), ("explorer.exe",)),
    ("system", ("com.apple.systempreferences",), ("systemsettings.exe", "windows.immersivecontrolpanel")),
    ("system", ("com.apple.ActivityMonitor",), ("taskmgr.exe",)),
    ("system", ("com.apple.DiskUtility", "com.apple.Console"), ()),
    ("reading", ("com.apple.Preview",), ("sumatrapdf.exe",)),
    ("reading", ("com.adobe.Acrobat.Pro", "com.adobe.Reader"), ("acrobat.exe", "acrord32.exe")),
    ("reading", ("com.apple.iBooksX",), ()),
    ("reading", ("com.amazon.Kindle",), ("kindle.exe",)),
    ("video", ("io.mpv",), ("mpv.exe",)),
    ("video", ("com.colliderli.iina",), ()),
    ("video", (), ("potplayermini64.exe",)),
    ("video", ("org.videolan.vlc",), ("vlc.exe",)),
    ("video", ("com.apple.QuickTimePlayerX", "com.apple.TV", "com.firecore.infuse"), ()),
    ("media", ("com.spotify.client",), ("spotify.exe", "spotifyab.spotifymusic")),
    ("media", ("com.apple.Music",), ("appleinc.applemusicwin",)),
    ("media", ("com.netease.163music",), ("cloudmusic.exe",)),
    ("media", ("com.tencent.QQMusicMac",), ("qqmusic.exe",)),
    ("remote_desktop", ("com.apple.ScreenSharing", "com.microsoft.rdc.macos"), ("mstsc.exe",)),
)
CATEGORIES = {bundle: kind for kind, bundles, _ in APPS for bundle in bundles}
WINDOWS_CATEGORIES = {app_id: kind for kind, _, app_ids in APPS for app_id in app_ids}
# System popups that take the front without the user choosing them (notifications, Universal Control, the Windows
# shell's notification and quick settings hosts), by bundle id or Windows app id as in APPS.
OVERLAYS = {"com.apple.notificationcenterui", "com.apple.UserNotificationCenter", "com.apple.universalcontrol",
            "com.apple.controlcenter", "shellexperiencehost.exe", "microsoft.windows.shellexperiencehost",
            "shellhost.exe"}
# Last part of the app's LSApplicationCategoryType (C6 front.category) -> category, for bundles CATEGORIES lacks;
# any `games` or `*-games` is "game".
APP_CATEGORIES = {"developer-tools": "coding", "video": "media", "entertainment": "media", "music": "media",
                  "graphics-design": "canvas", "photography": "canvas", "social-networking": "chat",
                  "utilities": "system", "reference": "reading", "books": "reading", "news": "reading"}
CATEGORY_NAMES = {"coding": "coding", "terminal": "terminal", "browsing": "browsing the web",
                  "assistant": "using an AI assistant", "files": "organizing files", "reading": "reading documents",
                  "writing": "writing", "media": "music", "video": "video", "meeting": "meeting", "game": "gaming",
                  "chat": "chatting", "spreadsheet": "spreadsheets or slides", "system": "system tools",
                  "other": "other", "canvas": "using a canvas", "remote_desktop": "using remote desktop"}


def _windows_id(bundle):
    return bundle.lower().split("!")[0].split("_")[0] if "!" in bundle else bundle.lower()


def category(window):
    bundle = (window or {}).get("bundle_id") or ""
    found = next((c for prefix, c in CATEGORIES.items() if bundle == prefix or bundle.startswith(prefix + ".")), None)
    found = found or WINDOWS_CATEGORIES.get(_windows_id(bundle))
    if found:
        return found
    declared = (window or {}).get("category")
    kind = declared.rsplit(".", 1)[-1] if isinstance(declared, str) else ""
    return "game" if kind == "games" or kind.endswith("-games") else APP_CATEGORIES.get(kind, "other")


def overlay(window):
    """Whether window belongs to a system popup of OVERLAYS."""
    bundle = (window or {}).get("bundle_id") or ""
    return bundle in OVERLAYS or _windows_id(bundle) in OVERLAYS


class Behavior:
    def __init__(self, emit, clock=time.time, state=None, routine=None):
        """emit(activity, mood) publishes the label; state: her CharacterState, None leaves it out; routine: her Routine,
        which a session's done offers a tea break."""
        self.emit, self.clock, self.state, self.routine = emit, clock, state, routine
        self._events = []  # (kind, ts) of each result not yet reacted to, oldest first
        self._recorded, self._recorded_at = None, None  # the last behavior.ticked attrs on_decision took, and when
        self._lock = threading.Lock()
        self.on_decision = None  # callable(kind, attrs, key); whatever it raises is dropped

    def event(self, kind):
        """A result: dispatch_done | dispatch_failed | session_failed from an announce, session_done | session_error
        when the focus session ends, job_done | job_failed when one of her own jobs ends; each call is one end and
        calls for its own react."""
        with self._lock:
            now = self.clock()
            self._events.append((kind, now))
            if kind == "session_done" and self.routine is not None:
                self.routine.after_celebration(now)

    def reaction(self, now):
        """The mood of the react the oldest result still fresh calls for, happy or sad, taken; None for none."""
        with self._lock:
            self._events = [e for e in self._events if now - e[1] <= EVENT_FRESH]
            if not self._events:
                return None
            kind, _ = self._events.pop(0)
            return "happy" if kind in HAPPY else "sad"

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
            self._report({"chosen": activity, "mood": mood, "reason": reason, "cause": cause,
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
            LOG.warning("behavior.ticked not recorded", exc_info=True)
