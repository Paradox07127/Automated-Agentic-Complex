"""Dispatch one foreground reply in order, off the WebSocket reader. A new user turn revokes this lease."""
import dataclasses
import json
import logging
import queue
import re
import secrets
import subprocess
import threading
import time
from pathlib import PureWindowsPath
from urllib.parse import urlsplit

from infra import plugins
from infra.platform.launch import applications, launch
from live import editor, lookup, sites, tables
from live.commands import ACTIONS, Command, MAX_LINES
from live.desktop import (Action, Desktop, Refused, FORMATS, background_request, canonical, check_intent, controls, copies_title, title_transfer, draft_field, explicit_result,
                          edit_anchor, edit_changes, family, focused_field, format_controls, format_requested, insertion_verified, mentioned, named, peak_target,
                          resolve, same_document_after_edit, same_edit, same_review, same_selection, says, shows, switch_verified, toggle_verified, under, visible,
                          window_title)
from live.effects import Effects, save_key
from live.geometry import projection, unchanged
from live.guidance import Practice, announcement, done, narrated, progress
from live.journal import Journal
from live.intent import app_names, proposed_homepage, search_for
from brain.request_bounds import NAVIGATION, forbids_save, outside
from live.record import DISPATCHING, PLANNED, UNKNOWN, Step
from live.steps import ClickSteps, page_advanced, page_changed
from live.provider import Say

LOG = logging.getLogger(__name__)
CONTINUATIONS = 40  # new views one request may ask the model about
STILL = {"move": 1.0, "key": 1.5, "click": 1.5, "drag": 1.5, "wheel": 1.5}  # s the user is still after each input before she looks again
HANDOVER = 20  # s of the user's own input in a row after which the request is theirs
AFTER_INPUT = ("Earlier commands may already have taken effect. Use this picture to decide what to do next. "
               "Do not repeat those actions blindly.")
_ASIDE = object()  # queued when the user's own input makes her step aside
# Speak only a local observation. The model may predict the desired outcome before the app receives any input.
_MESSAGES = {
    "lookup_disabled": ("没有可用的查询方式。请在设置里开启电脑操作或配置网页搜索。", "Enable computer control or configure web search in Settings.", "設定でパソコン操作かウェブ検索を有効にしてください。"),
    "need_location": ("想查哪个城市？请把城市和问题一起发给我。", "Please include the city in your question.", "都市名を添えてもう一度質問してください。"),
    "lookup_empty": ("还没读到能核对的最新结果。请把结果页切到前台再问我。", "I couldn’t verify a current result. Bring the results forward and ask again.", "最新の結果を確認できませんでした。結果を手前に表示してもう一度聞いてください。"),
    "search_disabled": ("搜索已关闭。你可以直接提供网页地址。", "Search is off. You can give me the web address.", "検索がオフです。ウェブのアドレスを教えてください。"),
    "response_timeout": ("这次回复超时了，我已停下。你可以继续提问。", "I stopped after the reply timed out. You can ask again.", "応答が遅れたため停止しました。もう一度質問できます。"),
    "response_incomplete": ("这次回复没说完就被截断了。请换个更简短的说法再问一次。", "This reply was cut off before it finished. Please ask again more briefly.", "返答が途中で切れました。もっと短く言い直してください。"),
    "frame_timeout": ("画面传送超时了，请重新显示目标窗口。", "The picture timed out. Bring the target window forward again.", "画面の送信がタイムアウトしました。対象のウィンドウを再表示してください。"),
    "audio_reconnect": ("这句语音没有收到，请再说一遍或改用文字。", "That audio didn't arrive. Say it again or use text.", "今の音声を受け取れませんでした。もう一度話すか文字で入力してください。"),
    "audio_timeout": ("语音识别超时了，请重新说一遍。", "Transcription timed out. Please say that again.", "音声認識がタイムアウトしました。もう一度話してください。"),
    "transcription_failed": ("我没听清，请重新说一遍。", "I couldn't hear that clearly. Please try again.", "聞き取れませんでした。もう一度話してください。"),
    "search_unavailable": ("目前无法核对搜索结果，还没有打开网站。", "I couldn't verify the search results. I haven't opened a site.", "検索結果を確認できないためサイトを開いていません。"),
    "page_loaded": ("浏览器显示了已确认地址的首页和标题。", "The browser showed the requested homepage and its title.", "指定したホームページとタイトルをブラウザーで確認しました。"),
    "browser_verified": ("已核对网页变化。", "I verified the page changed.", "ページの変化を確認しました。"),
    "browser_failed": ("网页没有执行这一步。", "The page couldn't perform that step.", "ページで操作できませんでした。"),
    "unconfirmed": ("已发出浏览器操作，还没确认结果。", "I couldn't confirm the browser action.", "ブラウザーの操作結果を確認できませんでした。"),
    "browser": ("浏览器已接收操作。", "The browser accepted the action.", "ブラウザーが操作を受け付けました。"),
    "website": ("已把网址交给默认浏览器。", "I sent the address to your default browser.", "既定のブラウザーにアドレスを渡しました。"),
    "search": ("已在默认浏览器发起搜索，请核对结果。", "I started a search in your browser. Check the results.", "既定のブラウザーで検索を開始しました。結果をご確認ください。"),
    "app": ("已请系统打开应用。", "I asked the system to open the app.", "アプリの起動を要求しました。"),
    "app_missing": ("没找到这个应用，请说出安装时的名称。", "I couldn't find that installed app. What's its full name?", "アプリが見つかりません。正式名を教えてください。"),
    "blocked": ("目标在隐私设置的限制范围内。", "Privacy settings block this destination.", "プライバシー設定で制限されています。"),
    "launch_failed": ("系统没能打开它。", "The system couldn't open it.", "開けませんでした。"),
    "composition_active": ("你还在选字，我先停下了。", "I paused while you're composing text.", "入力の変換中なので止めました。"),
    "corrected": ("已核对你改过的文字，后面的操作先停下了。", "I checked your corrected text and paused the remaining steps.", "修正した文字を確認し、続きの操作は止めました。"),
    "desktop_busy": ("另一项任务正在操作电脑，我先停下了。", "Another task is using the desktop. I've paused.", "別のタスクが操作中なので止めました。"),
    "manual": ("编辑器可能会自动改动格式。我把原文放在协作栏了，还没有写入。", "The editor may reformat this. The text is in the panel. I didn't insert it.", "自動整形される可能性があるので、入力せずパネルに原文を置きました。"),
    "background": ("任务已交给后台，进度可以在任务页查看。", "I queued it. Follow progress in Tasks.", "バックグラウンドで受け付けました。進捗はタスクで確認できます。"),
    "background_off": ("请先开启个人助理并设置后台任务模型。", "Enable the personal assistant and set a background model first.", "パーソナルアシスタントをオンにして、バックグラウンド用のモデルを設定してください。"),
    "job_done": ("后台任务有结果了，请到任务页查看。", "Your result is ready in Tasks.", "タスクに結果が届きました。"),
    "job_failed": ("后台任务没完成，原因在任务页里。", "The background task didn't finish. See Tasks for details.", "バックグラウンド処理は完了しませんでした。タスクで理由を確認できます。"),
    "queued": ("做完手上这件就来（在等 {n} 件）", "I'll get to it after this one ({n} waiting).",
               "今の作業が終わったらやります（{n} 件待ち）"),
    "job_waiting": ("后台任务需要你确认，请看任务页。", "The background task needs your input in Tasks.", "タスクに確認が必要です。"),
    "chart_uncertain": ("我没能核实图表和最高柱，先停在这里。请放大图表并指明标题。", "I couldn't verify the tallest bar, so I stopped. Zoom in and name the chart.", "グラフの一番高い棒を確認できず、操作を止めました。拡大してタイトルを指定してください。"),
    "table_uncertain": ("没能核对表格的行列。请放大目标区域或提供原文。", "I couldn't verify the rows and columns. Zoom in or share the text.", "行と列を確認できません。表を拡大するか、原文を共有してください。"),
    "table_image": ("只能从画面估读，数字还没有核实。", "I can only estimate from the picture. I haven't verified the numbers.", "画像からの読み取りです。数字は未確認です。"),
    "editor_required": ("我现在只能指导。请在可信的编辑器窗口打开本机用户设置，并启用设置审阅扩展。", "I can only guide you. Open local user settings in a trusted window with Settings Review enabled.", "案内のみできます。信頼済みのウィンドウで設定確認の拡張機能を有効にしてユーザー設定を開いてください。"),
    "editor_timeout": ("编辑器里的设置审阅扩展没有及时回应，我没有改动设置。请确认编辑器没有卡住，再试一次。", "The Settings Review extension in your editor didn't answer in time. I changed nothing. Check the editor isn't busy and try again.", "エディターの設定確認拡張機能が時間内に応答しませんでした。設定は変更していません。エディターが止まっていないか確認して、もう一度お試しください。"),
    "editor_invalid": ("没有可核对的设置改动。请检查设置名称、类型和相关扩展。", "I couldn't validate this change. Check the setting names, types and installed extensions.", "設定名、種類、拡張機能を確認してください。変更していません。"),
    "editor_changed": ("设置文件或选区有变化，已停止。请检查编辑器。", "The settings or selection changed. I stopped. Check the editor.", "設定や選択範囲が変わったため停止しました。エディターを確認してください。"),
    "editor_uncertain": ("未能确认保存结果，请在编辑器里检查。我不会重复提交。", "I couldn't verify the save. Check the editor. I won't submit it again.", "保存結果を確認できません。再実行せずに停止しました。エディターで確認してください。"),
    "editor_saved": ("已保存并核对你确认的设置，其余配置值未变。", "I verified the approved settings on disk. Other settings are unchanged.", "確認した設定を保存し、ほかの設定値が変わっていないことを確認しました。"),
    "outside_target": ("目标不在当前可操作的窗口里。", "The target is outside the active window.", "操作できるウィンドウの外です。"),
    "disabled": ("这个控件现在不能操作。", "That control is disabled.", "この項目は今は操作できません。"),
    "draft": ("左窗标题已经填入右窗草稿，核对过了，没有发送。", "I checked the right draft. It has the left title and is unsent.", "左のタイトルを右の下書きに入れて確認しました。送信していません。"),
    "source": ("请把来源窗口放在左侧，右侧打开空白草稿并保持在前台。", "Keep one visible source on the left and an empty draft in front on the right.", "左に参照元を一つ、右の手前に空の下書きを開いてください。"),
    "target_changed": ("窗口或选区变了，我停下了。", "The window or selection changed. I've stopped.", "ウィンドウか選択範囲が変わったので止めました。"),
    "voice_target": ("录音时没能确认操作目标。请先选好目标，再说一次。",
                     "I couldn't confirm the target while you spoke. Select it and try again.",
                     "録音中に操作対象を確認できませんでした。対象を選んでもう一度話してください。"),
    "stale_snapshot": ("画面已经变化，请重新指明位置。", "The view changed. Please point it out again.", "画面が変わりました。もう一度指定してください。"),
    "verified": ("已经核对好了。", "I checked the result.", "結果を確認しました。"),
    "already": ("这里已经是你要的状态了。", "It's already set that way.", "すでに設定されています。"),
    "sent": ("操作已发出，还没能核实结果。", "I sent the input but couldn't verify the result.", "操作しましたが、結果は未確認です。"),
    "ambiguous": ("有几个可能的位置，请再指明一下。", "Which of these did you mean?", "どの項目のことですか？"),
    "not_found": ("没找到这个控件，我先停下了。", "I couldn't locate that control, so I stopped.", "項目が見つからないので止めました。"),
    "focus": ("我读不到选区，请检查编辑器的辅助功能并选中要改的文字。", "I can't read the selection. Check editor accessibility and select the text.", "選択範囲が読めません。エディターのアクセシビリティを確認して、文字を選択してください。"),
    "format_save": ("选中部分的格式已核对，保存结果还需确认。", "I verified the formatting and requested a save.", "選択範囲の書式を確認して、保存を指示しました。"),
    "format": ("选中部分的格式已经核对好了。", "I verified the formatting on your selection.", "選択範囲の書式を確認しました。"),
    "save_sent": ("已核对修改内容，保存结果还需确认。", "I verified the edit. Saving is still unconfirmed.", "変更は確認しました。保存結果は未確認です。"),
    "shown": ("位置已经标出来了。", "I marked the location.", "場所を示しました。"),
    "input_monitor_unavailable": ("没能确认键鼠接管权限，我先停下了。请检查系统的输入监控权限。",
                                  "I stopped because I couldn't detect your input. Check input monitoring permissions.",
                                  "操作の引き継ぎを確認できないため停止しました。入力監視の権限を確認してください。"),
    "pointer_moved": ("鼠标移动了，请重新确认目标。", "The pointer moved. Please confirm the target again.", "ポインターが動きました。対象を再確認してください。"),
    "user_paused": ("你接手了，我先停在这儿。", "I'll leave it to you.", "ここでお任せします。"),
    "user_typing": ("你在打字，我先等着；这一步还没做。", "You're typing, so I'm waiting; I haven't done this step yet.",
                    "入力中なので待っています。この操作はまだしていません。"),
    "computer_use_off": ("请先在设置里开启电脑操作。", "Turn on computer control in Settings first.", "設定でパソコン操作をオンにしてください。"),
    "browser_awareness_off": ("网页导航需要浏览器扩展和设置中的屏幕感知。当前屏幕感知已关闭。",
                              "Web navigation needs the browser extension and Screen Awareness. Screen Awareness is off in Settings.",
                              "ウェブ操作にはブラウザー拡張機能と画面認識が必要です。設定で画面認識がオフになっています。"),
    "browser_driver_required": ("这个网页需要浏览器连接，我可以先指给你看。", "This page needs a browser connection. I can point things out.", "ブラウザー接続が必要です。場所は案内できます。"),
    "review": ("请在协作栏确认这一步。", "Please review this step in the panel.", "パネルでこの操作を確認してください。"),
    "declined": ("这一步没有执行。", "I skipped this step.", "この操作は行いませんでした。"),
    "duplicate": ("上一步可能已经执行，我没有重复操作。请核对当前结果。", "I skipped a possible repeat. Please check the last step.",
                  "重複の可能性があるため操作を止めました。前の結果を確認してください。"),
    "unknown_result": ("上一步有没有生效我确认不了，先不重复操作。你看一眼后再告诉我。",
                       "I can't confirm whether the last step took effect, so I won't repeat it. Take a look and tell me.",
                       "前の操作が反映されたか確認できないので、繰り返しません。確認してから教えてください。"),
    "missing_steps": ("还有步骤没有完成，请核对当前内容。", "Some requested steps are still missing. Please check the current content.", "未完了の手順があります。内容を確認してください。"),
    "step_limit": ("这次连续操作的步数到上限了，我先停下。请核对当前画面，需要的话让我继续。",
                   "I reached the step limit for one request and stopped. Check the window and ask me to continue if needed.",
                   "一度に続けられる手順の上限に達したので止めました。画面を確認し、必要なら続きを依頼してください。"),
    "not_saved": ("已核对编辑结果，还没有保存。", "I verified the edit. It has not been saved.", "編集を確認しました。まだ保存していません。"),
    "read_only": ("我没动手。请再说清楚要我做什么。", "I didn't act. What would you like me to do?", "操作していません。もう一度お願いします。"),
    "invalid": ("我没能解析这一步，已暂停操作。", "I couldn't understand this step, so I stopped.", "この操作を判断できないので止めました。"),
    "unavailable": ("现在没法继续操作，请检查目标窗口和权限。", "I stopped. Check the window and permissions.", "対象ウィンドウと権限を確認してください。"),
}


def _pick(texts, language):
    """The Chinese, English or Japanese one of texts, in that order, for language."""
    return texts[{"en": 1, "ja": 2}.get(language, 0)]


def message(code, language, expected=""):
    if code == "verified" and expected:
        return _pick((f"我核对过了，窗口显示「{expected}」。", f'The window now shows “{expected}”.',
                      f"「{expected}」と表示されています。"), language)
    return _pick(_MESSAGES.get(code, _MESSAGES["unavailable"]), language)


class Turn:
    def __init__(self, owner, live, mode, frame, goal, *, destination=None, spoken=False, journal=None, granted=False,
                 handoff=False, many=False):
        self.owner, self.live = owner, live
        self.mode, self.goal = mode, goal
        # The router said act (granted) or handoff: these stand in for the verbs and the background phrase in goal.
        self.granted, self.handoff = granted, handoff
        self.many = many  # the router called it a task of several steps: it goes on until the model says it is done
        self.journal = journal or Journal(owner.trace)
        self.effects = Effects(goal) if goal and mode == "act" and not destination else None
        self.destination = destination
        self.context = "editor" if goal and not destination and not handoff and not background_request(goal) and \
            editor.eligible(goal) else None
        if not self.context and goal and mode in ("guide", "ask") and frame and frame["pid"] and tables.requested(goal):
            self.context = "table"
        if goal and mode == "act" and not self.context and self.effects and (self.effects.styles or self.effects.edit) and \
                re.search(r"选区|选中|选段|选择的|選択|題名|\b(?:selected|selection|highlighted)\b", outside(goal), re.I) and \
                not re.search(r"点击|另存为|保存为|全选|\b(?:click|select all|save as|submit|send)\b", outside(goal), re.I):
            self.context = "selection"
        self._prepared_for = None
        self.bar_request = False
        self.bars = []
        self.bar_guard = None
        self.read_started = None
        self.read_done = threading.Event()
        self.read_id = secrets.token_hex(12)
        self.lines = []
        self.landing = None
        self.browser = None
        self.browser_done = threading.Event()
        self.issued = False
        self.reading_launch = self.may_lookup = False
        self.readback_source = None
        self.browser_ok = self.browser_sent = None
        self.browser_changed = False
        if destination and destination.kind == "browser" and live.browser:
            identity, observed = live.browser
            if owner._clock() - observed < 2:
                self.browser = identity
        self.voice_input = goal is None
        self.voice = mode == "act" and (self.voice_input or spoken)
        self._anchor = live.voice_anchor if self.voice else None
        self.revision = live.revision
        self.frame = frame
        self.first_seq = live.last[0] if live.last else None
        self.started = self.journal.started
        self.cancelled = threading.Event()
        self.monitored = threading.Event()
        self.quiet_until = 0
        self.yields = False  # in the model's command loop, where the user's own input makes her step aside, not stop
        self.asked = False  # its goal went to the model as a request for commands
        self.aside = None  # monotonic time the user's current run of input began
        self._still = 0  # monotonic time she may look again
        self._input = (-1, 0.0)  # newest frame sequence and wall time at the user's last input
        self._fresh = -1  # a line made on a picture before this sequence is from before she stepped aside
        self._paused = None  # the write the user's input cut before its read-back, to read on the picture she resumes on
        self._edited = None  # (edit anchor, view) of the last verified fill or insert, the document a save goes to
        self.monitor_ready = False
        self.transcribed = threading.Event()
        self.reviewed = threading.Event()
        self.practice = None
        self.attempted = threading.Event()
        self.review_id = None
        self.review_text = None
        self.corrected = False
        self.input_id = secrets.token_hex(12)
        self.approved = False
        self.queue = queue.Queue(MAX_LINES + 2)
        self.desktop = None
        self.receipts = []
        self.sent = set()
        self.task = live.task
        self._steps = {}  # id(receipt) -> key of its write in live.record
        self.clicks = ClickSteps(goal) if goal and mode == "act" else None
        self.delivered = set()
        self.expected = ""
        self.result = None
        self.manual = None
        self._mouse = self._pen = None
        self._waiting = None
        self._last_action = (0, 0.0)  # latest accepted sequence and wall time at native dispatch
        self._last_rect = self._before_dispatch = None
        self._spoken = self._marked = self._missed_mark = False
        self._progress = 0
        self._continued = 0
        self._unread = 0  # replies in a row that held a line the parser could not read and verified no step
        self._done = []  # (kind, title) of each verified step, for the bar
        self._told = None  # a verified step's line, spoken only once another step follows
        self._told_at = None

    def start(self):
        threading.Thread(target=self._run, name="live-commands", daemon=True).start()

    def carry(self, turn):
        """Before start: take up turn, cut on the same request by a lost connection. Its receipts go to the model with
        the request, and what it sent and did counts as this turn's."""
        self.receipts = [dict(r) for r in turn.receipts]
        self.sent, self.clicks, self.effects, self._done = set(turn.sent), turn.clicks, turn.effects, list(turn._done)
        self.voice, self._anchor, self._edited, self._continued = turn.voice, turn._anchor, turn._edited, turn._continued
        self._progress = sum(r.get("sent") is True and bool(r.get("verified")) for r in self.receipts)

    def current(self):
        return self.live.turn is self and not self.cancelled.is_set() and not self.live.done.is_set() and \
            not self.owner._paused()

    def cancel(self, reason="revoked"):
        self.journal.step("end", "cancelled", reason=reason, dispatched=sum(r.get("sent") is True for r in self.receipts),
                          verified=sum(r.get("verified") is True for r in self.receipts))
        with self.owner._lock:
            self._release()
            self.cancelled.set()
        self.monitored.set()
        self.read_done.set()
        self.transcribed.set()
        self.reviewed.set()
        self.browser_done.set()
        if self.landing:
            self.landing.done.set()
        self.attempted.set()
        if self.desktop:
            self.desktop.cancel()
        try:
            self.queue.put_nowait(None)
        except queue.Full:
            pass

    def submit(self, event):
        # A reply in a picture-free context carries no picture's sequence.
        if self.aside is not None or event.seq < self._fresh and not (event.seq == -1 and self.context in ("selection", "editor")):
            return
        if isinstance(event, Command):
            if event.response and event.line and event.op in ACTIONS:
                identity = event.response, event.line
                if identity in self.delivered:
                    return
                self.delivered.add(identity)
            self.journal.step("command", "failed" if event.failure else "ok", op=event.op,
                              line=event.line, reason=event.failure, seq=event.seq)
        try:
            self.queue.put_nowait(event)
        except queue.Full:
            # The event reader holds the session lock. Release the active turn as well as the worker.
            if self.live.turn is self:
                self.owner._interrupt(self.live, reason="queue_full")
                self.owner._notice(self.live, "interrupted")

    def step_aside(self, kind):
        """Under the owner's lock: the user's own input of kind ("move", "key", "click", "drag", "wheel"). The rest of the
        reply is dropped and she waits until they are still. False once their input has gone on for HANDOVER s."""
        now = time.monotonic()
        if self.aside is None:
            self.aside = now
            self.journal.step("aside", input=kind)
            self.live.session.cut(self.revision)
            # The worker takes lines without the owner's lock.
            while True:
                try:
                    self.queue.get_nowait()
                except queue.Empty:
                    break
            self.queue.put_nowait(_ASIDE)
        elif now - self.aside > HANDOVER:
            return False
        self._still = max(self._still, now + STILL[kind])
        self._input = (self.live.high_water, time.time())
        return True

    def _show(self, callback):
        with self.owner._lock:
            if not self.current():
                raise Refused("interrupted")
            return callback(self.live.reactor)

    def _speak(self, text, final=False):
        self._spoken = True
        self._parts.append(text)
        self._show(lambda r: r.say(Say(text, final, self.live.high_water, self.revision)))

    def _narrate(self, kind, text, step):
        # A local line, never part of what the model receives.
        with self.owner._lock:
            if not self.current():
                return
            self.live.reactor.say(Say(text, True, self.live.high_water, self.revision))
        self.journal.step("narrate", kind=kind, step=step)

    def _tell(self):
        """Another step follows: say what the last verified step did, at most one such line per 2.5 s."""
        told, self._told = self._told, None
        now = self.owner._clock()
        if told and (self._told_at is None or now - self._told_at >= 2.5):
            self._told_at = now
            self._narrate("progress", *told)

    def _named(self, action, view):
        """The step's kind and its control's own title in the native view, never the text it types."""
        kind = action.params["action"]
        if kind == "key":
            return narrated(kind, action.title)
        ident = view.get("focused") if kind == "insert_text" else action.params.get("element_id")
        match = next((c for c in controls(view) if (c.id == ident if ident else action.rect and c.rect == action.rect)), None)
        title = match.label if match else ""
        text = action.params.get("text")
        return narrated(kind, "" if text and text in title else title)

    def _record(self, entry, **values):
        if values.get("verified") and not entry.get("verified"):
            self.journal.elapsed("submit_to_verified")
        entry.update(values)
        self.journal.step("receipt", **{key: entry[key] for key in ("op", "sent", "verified", "reason") if key in entry})
        self.live.session.feedback(self.revision, [dict(e) for e in self.receipts])

    def _review(self, action, command, frame):
        # Authorize only the proposed operation. Never re-resolve it on a different control after a panel click.
        name = _pick({
            "insert_text": ("替换选区或在光标处输入", "Replace selection or insert", "選択範囲を置換または入力"),
            "set_value": ("填写并替换原内容", "Replace field contents", "入力欄の内容を置換"),
            "key": ("按键", "Press keys", "キーを押す"), "drag": ("拖动", "Drag", "ドラッグ"),
            "right_click": ("右键点击", "Right-click", "右クリック"), "double_click": ("双击", "Double-click", "ダブルクリック"),
        }.get(action.params["action"], ("点击", "Click", "クリック")), self.owner._language())
        editable = action.params.get("text")
        value = action.title if editable is None else ""
        before = self.desktop.view
        p = action.params
        if p["action"] in ("click", "double_click", "right_click"):
            # Name the native control under the point, never the model's own words for it.
            smallest = under(before, family(before), (p["x"], p["y"]), self.goal)[1]
            native = next(filter(None, says(smallest[0])), "") if len(smallest) == 1 else ""
            value = "  ".join(filter(None, (native, f'({p["x"]:.0f}, {p["y"]:.0f})')))
        label = f"{name}  {value}" if value else name
        if p["action"] == "drag":
            label += f'  ({p["x"]:.0f}, {p["y"]:.0f}) → ({p["to_x"]:.0f}, {p["to_y"]:.0f})'
        title = window_title(before)
        if title:
            label = title + "\n" + label
        self._approve(label, editable)
        self.desktop.close()
        self.desktop = Desktop(self.owner._controller(), frame, self.current, journal=self.journal)
        self.desktop.acquire()
        after = self.desktop.view
        if not same_review(before, after, action) or \
                resolve(command, frame, after, self.goal) != action:
            raise Refused("target_changed")

        if editable is not None and self.review_text != editable:
            # The user changed just this value. Rebind only that argument, with no authority over later steps.
            self.corrected = True
            corrected = Command(command.op, (*command.args[:-1], self.review_text), command.seq, command.revision)
            try:
                return resolve(corrected, frame, after, self.goal)
            except Refused as exc:
                if exc.code == "manual":
                    self.manual = self.review_text
                raise
        return action

    def _approve(self, label, editable=None):
        with self.owner._lock:
            if not self.current():
                raise Refused("interrupted")
            self.review_id = secrets.token_hex(12)
            self.review_text = editable
            self.approved = False
            self.reviewed.clear()
            self.monitor_ready = False
            self.monitored.clear()
            self.journal.reviewing = time.monotonic()
            self.owner._notice(self.live, "review", token=self.review_id, label=label,
                               **({"proposal": editable} if editable is not None else {}))
        try:
            if not self.reviewed.wait(45) or not self.approved or not self.current():
                raise Refused("declined")
        finally:
            self.journal.reviewed()
        self._wait_for_monitor()

    def _wait_for_monitor(self):
        # The host must be listening for physical takeover even on routes that never observe an AX window.
        self.monitored.wait(3)
        if not self.current():
            raise Refused("interrupted")
        if not self.monitor_ready:
            raise Refused("input_monitor_unavailable")

    def _quiet(self):
        while (remaining := self.quiet_until - time.monotonic()) > 0:
            if self.cancelled.wait(remaining):
                raise Refused("interrupted")
        if not self.current():
            raise Refused("interrupted")
        if self.aside is not None:
            raise Refused("pointer_moved")

    def _handoff(self):
        if self.mode != "act" or self.receipts:
            raise Refused("read_only")
        if self.goal is None:
            self.transcribed.wait(10)
        if not (self.handoff or background_request(self.goal)):
            raise Refused("read_only")
        controller = self.owner._controller()
        if not controller or not plugins.on("personal_agent") or controller.jobs is None:
            raise Refused("background_off")
        label = _pick(("将这段请求交给后台任务模型", "Send this request to your background model", "バックグラウンド用のモデルに依頼"),
                      self.owner._language())
        self._approve(f"{label}\n{self.goal}")
        try:
            # No model-authored assignment, screenshots, folder grant, conversation history or desktop lease.
            job = controller.submit_job(self.goal[:200], self.goal, self.goal, conversation_id=None,
                                        valid=self.current)
        except ValueError:
            raise Refused("background_off") from None
        self.owner._track(self.live, controller, job["job_id"])
        self.result = "background"

    def _practice(self):
        # Keep the read-only lease alive. A real click or keystroke wakes this check once, never a moving clock.
        with self.owner._lock:
            if not self.current():
                return
            self.live.reactor.end()
            self.owner._notice(self.live, "practice", token=self.input_id)
        if not self.attempted.wait(60) or not self.current():
            return
        outcome = self.practice.result(self.desktop.observe(), self.owner._language())
        if outcome:
            verified, text = outcome
            self.receipts.append({"op": "format", "format": self.practice.kind, "actor": "user",
                                  "planned": True, "sent": False, "verified": verified})
            self._show(lambda r: r.interrupt())
            self._speak(text, final=True)

    def _copy_title(self, frame, receipt):
        # The right editor stays in front. The source lease is read-only and does not share a snapshot
        # or text with the model. Neither a title from OCR nor any model-supplied string is trusted.
        source = frame.get("left")
        if not source or not frame.get("focus") or self.sent:
            raise Refused("source")
        previous = draft_field(self.desktop.view, self.goal)
        left = Desktop(self.owner._controller(), source, self.current, read_only=True, journal=self.journal)
        try:
            left.acquire()
            title = window_title(left.view)
            if left.view.get("truncated") or not title or len(title) > 120 or any(c in title for c in ("\n", "\r", "…", "\x00")):
                raise Refused("source")
            if previous.value and previous.value != title:
                raise Refused("source")
            current = self.desktop.observe()
            if draft_field(current, self.goal) != previous or not same_edit(self._initial, current):
                raise Refused("target_changed")
            latest = left.observe()
            if latest.get("truncated") or title != window_title(latest):
                raise Refused("target_changed")
            self._record(receipt, source_verified=True)
            return Action({"action": "set_value", "element_id": previous.id, "text": title},
                          previous.rect, previous.label, already=previous.value == title)
        finally:
            left.close()

    def _measure_bars(self):
        if self.bar_request or self.context or not self.clicks or not self.clicks.point_first or not re.search(
                r"最高.{0,6}柱|柱.{0,8}最高|\b(?:highest|tallest)\s+(?:vertical\s+)?bar\b|(?:最も|一番)高い棒", outside(self.goal), re.I):
            return
        self.bar_request = True
        if not self._can_read():
            raise Refused("chart_uncertain")
        self.read_started = time.monotonic()
        self.owner._publish("live.read", dict(session_id=self.live.session_id, seq=self.first_seq,
                                               token=self.read_id, measure="bars"))

    def _same_pointer(self, frame, x, y):
        transform = projection(frame, x, y, input_point=True)
        if not transform:
            return False
        ox, oy, sx, sy = transform
        bounds = frame.get("focus") or frame["bounds"]
        return self._same_picture(frame, dict(x=ox + x * sx - bounds["x"], y=oy + y * sy - bounds["y"]))

    def _same_picture(self, frame, params):
        with self.owner._lock:
            last = self.live.last
            return self.current() and last and frame["seq"] in self.live.frames and \
                unchanged(frame, self.live.frames[last[0]], params)

    def _action(self, command, frame):
        op = command.op
        receipt = {"op": op, "planned": True, "sent": False, "verified": False, "actor": None}
        self.receipts.append(receipt)
        if self.mode != "act" or not self.desktop:
            raise Refused("read_only")
        old = self.desktop.view
        preflight = old if self._prepared_for is command else None
        self._prepared_for = None
        check_intent(command, self.goal, self.granted)
        # A masked secret from the goal is a placeholder, never the user's literal.
        if op in ("fill", "insert") and "[已遮蔽:" in str(command.args[-1] if command.args else ""):
            raise Refused("blocked")
        if not self.current():
            raise Refused("interrupted")
        if self.voice and not self.sent:
            if self._anchor is None:
                raise Refused("voice_target")
            if edit_anchor(self._initial) != self._anchor:
                raise Refused("target_changed")
        final_save = save_key(command) and self.effects and self.effects.save and not self.effects.saved
        if self.result == "verified" and not final_save or len(self.receipts) > MAX_LINES:
            raise Refused("invalid")
        if self.clicks is None:
            self.clicks = ClickSteps(self.goal)
        if op == "click" and forbids_save(self.goal) and canonical(command.args[-1]) not in self.clicks.requested:
            raise Refused("read_only")
        if self.clicks.point_first:
            if self.bar_request and not self.sent and (not self.bar_guard or not self._can_read() or
                                                        not self._same_picture(self.frame, self.bar_guard)):
                raise Refused("chart_uncertain")
            order = self.clicks.point_first
            if not self._marked or op != "click" or len(command.args) != 1 or self.clicks.completed >= len(order) or \
                    canonical(command.args[0]) != order[self.clicks.completed]:
                raise Refused("missing_steps")
        copying = copies_title(self.goal)
        if copying:
            if op not in ("fill", "insert"):
                raise Refused("read_only")
            receipt["op"] = "fill"
            action = self._copy_title(frame, receipt)
        else:
            try:
                action = resolve(command, frame, old, self.goal)
            except Refused as exc:
                # After a verified expansion, a named control may mount on the next paint. Only
                # resolve an explicitly requested, not-yet-sent step. Never retry an input.
                prior = self.receipts[-2] if len(self.receipts) > 1 else None
                if exc.code in ("not_found", "disabled") and prior and prior["sent"] and prior["verified"] and \
                        op == "click" and len(command.args) == 1 and (op, canonical(command.args[0])) not in self.sent and \
                        self.owner._new_picture(self, self._last_action, .8):
                    latest = self.desktop.observe()
                    if not same_edit(old, latest):
                        raise Refused("target_changed") from None
                    action = resolve(command, frame, latest, self.goal)
                    if action.title not in self.goal:
                        raise Refused("target_changed") from None
                    old = latest
                elif exc.code == "manual":
                    # No synthesis or automatic paste. A copyable preview may only contain the user's literal.
                    if command.args[-1] not in self.goal:
                        raise Refused("read_only") from None
                    self.manual = command.args[-1]
                    raise
                else:
                    if exc.code == "ambiguous" and op == "click":
                        candidates = [c for c in named(old, command.args[-1]) if c.rect]
                        if len(candidates) > 1:
                            self._show(lambda r: r.candidates(frame, candidates))
                    raise
            if "x" in action.params and not self._same_picture(frame, action.params):
                raise Refused("stale_snapshot")
            if op in ACTIONS:
                # A selection can drift without a keyboard or mouse event, e.g. an editor finishing a refresh.
                latest = preflight or self.desktop.observe()
                if not same_edit(old, latest):
                    rebound = bool(save_key(command) and self.effects and self.effects.edited and
                                   same_document_after_edit(old, latest))
                    if not rebound and op == "click" and len(command.args) == 1 and len(self.receipts) > 1:
                        rebound = self.clicks.focus_returned_to_page(self.receipts[-2], self._before_dispatch,
                                                                    old, latest, action)
                    self.journal.step("preflight", "ok" if rebound else "blocked",
                                      changed=edit_changes(old, latest), rebound=rebound)
                    if not rebound:
                        raise Refused("target_changed")
                refreshed = resolve(command, frame, latest, self.goal)
                if refreshed != action:
                    raise Refused("target_changed")
                old = latest
        # A save goes to the document of the verified edit, never to one the user switched to while she waited.
        if save_key(command) and self._edited and edit_anchor(old)[:3] != self._edited[0] and \
                not same_document_after_edit(self._edited[1], old):
            raise Refused("target_changed")
        button = op == "click" and bool(action.title)
        if button and self.clicks.until and shows(old, self.clicks.until) and not (
                self.clicks.past_until() and canonical(action.title) == self.clicks.requested[self.clicks.repeated + 1]):
            # The text the user's "until" names already shows: another press would go past it. The press the user
            # asked for after it is the one it lets start.
            self.clicks.applied(action, True)
            self._record(receipt, verified=True, reason="already")
            self.result = "already"
            return
        if button:
            # A press the fresh picture showed had no effect, or one that never went out, is not the step before this one.
            prior = next((r for r in reversed(self.receipts[:-1])
                          if r.get("reason") != "no_effect" and r.get("sent") is not False), None)
            self.clicks.check(action, old, prior)
        if action.toggle:
            receipt["format"], receipt["on"] = action.toggle
        if action.toggle and not same_selection(self._initial, old):
            raise Refused("focus")
        if action.rect:
            # For an immediate action the pointer leads, her unit flies only after dispatch.
            # A guide or review can point for as long as the user needs it.
            self._show(lambda r: r.target(frame, action.rect, action.title, pointing=action.review or action.already))
        if action.already:
            self._record(receipt, verified=True, reason="already")
            if button:
                self.clicks.applied(action, True)
            self.result = "sent" if self.sent else "already"
            return
        # A replay or a late duplicate is never another grant, even if a receipt was lost.
        identity = (op, canonical(action.title) if action.title else command.args)
        # A scroll writes nothing: the same scroll again moves the view on.
        scroll = action.params["action"] == "scroll"
        if not button and not scroll and identity in self.sent:
            raise Refused("duplicate")
        self._tell()
        reviewed = action.review
        if action.review:
            action = self._review(action, command, frame)
            if action.already:
                self._record(receipt, verified=True, reason="already")
                self.result = "already"
                return
            old = self.desktop.view
        if not self.current():
            raise Refused("interrupted")
        first = not self.sent

        def still_shown():
            # The picture a click at a point was placed on, and the chart a first write relies on, are still shown.
            if "x" in action.params and not self._same_picture(frame, action.params):
                raise Refused("stale_snapshot") from None
            if first and self.bar_guard and (not self._can_read() or not self._same_picture(self.frame, self.bar_guard)):
                raise Refused("chart_uncertain") from None

        still_shown()
        key = self._steps[id(receipt)] = self._begin(action)
        if not scroll:
            self.sent.add(identity)
        step = self._named(action, old)
        if first and not reviewed and step:
            self._narrate("announce", announcement(step, self.owner._language()), len(self.receipts))
        start = time.monotonic()
        if first:
            self.live.timings.elapsed("submit_to_first_action", self.started, seq=command.seq, turn=self.revision)
        self._record(receipt, sent=None, reason="pending")
        self._before_dispatch = old
        self._last_rect = action.rect
        try:
            after = self._send(action, key)
        except Refused as exc:
            if exc.code != "pointer_moved":
                # Nothing was typed: the same write may go once it is asked for again.
                if exc.dispatched is False:
                    self.sent.discard(identity)
                raise
            # Only this explicit host refusal proves that no native call began. A timeout, a drag,
            # a post-dispatch pause or a lost reply must never reach this branch.
            self._record(receipt, sent=False, reason=exc.code)
            if self.corrected or copying:
                raise
            try:
                self._quiet()
                latest = self.desktop.observe()
                if not same_review(old, latest, action) or resolve(command, frame, latest, self.goal) != action:
                    raise Refused("target_changed") from None
                still_shown()
                self.live.timings.note(self.revision, "retries")
                self._before_dispatch = old = latest
                key = self._steps[id(receipt)] = self._begin(action)
            except Refused:
                # Nothing went out: the same write may go once it is asked for again.
                self.sent.discard(identity)
                raise
            self._record(receipt, sent=None, reason="pending")
            try:
                after = self._send(action, key)
            except Refused as exc:
                if exc.dispatched is False:
                    self.sent.discard(identity)
                raise
        if self.cancelled.is_set():
            # The helper answered after the cancel: its answer may only confirm this write.
            if key and after.get("action_id") and after.get("verified") is True:
                self.live.record.settle_late(key, {"action_id": after["action_id"]})
            raise Refused("interrupted")
        self.live.timings.elapsed("action_to_readback", start, seq=command.seq, turn=self.revision)
        if not after.get("action_id"):
            self._settle(key, "lose")
            raise Refused("unverified")
        self._settle(key, "accept", evidence={"action_id": after["action_id"]})
        # Preserve a native acceptance even if the target disappears during a second read.
        receipt.update(sent=True, actor="assistant", reason="dispatched")
        navigation = button and canonical(action.title) in NAVIGATION
        # A press reads back nothing of its own: in a task of many steps, the window moving on shows it took effect.
        moves_on = self.many and button and not navigation and not action.toggle and action.switch is None
        def matches(view):
            if navigation:
                return page_advanced(old, view, action.title)
            if moves_on:
                return after.get("verified") is True or page_changed(old, view)
            if action.toggle:
                return toggle_verified(action, old, view)
            if action.switch is not None:
                return switch_verified(action, view)
            if copying:
                field = draft_field(view, self.goal)
                return field.id == action.params["element_id"] and field.rect == action.rect and field.value == action.params["text"]
            if op == "insert":
                return after.get("verified") is True or insertion_verified(old, view, action.params["text"])
            if op == "fill":
                return after.get("verified") is True or any(c.id == action.params["element_id"] and c.rect == action.rect
                    and c.value == action.params["text"].replace("\n", "\\n") for c in controls(view))
            return after.get("verified") is True

        required = copying or navigation or action.toggle or action.switch is not None or op in ("fill", "insert")
        if after.get("user_acted"):
            self._record(receipt, sent=True, actor="assistant", reason="user_paused")
            # Read once more on the picture she resumes on, when the user's input made her step aside.
            self._paused = (receipt, key, action, old, button, navigation, required, matches, step, command, identity)
            raise Refused("user_paused")
        # A native dispatch can be acknowledged well before the effect is readable.
        if action.rect:
            # Consecutive requested controls can settle faster than one flight. Retain her gaze
            # and the press strokes at each step, and send the unit for the last named button.
            more = (button or op in ("fill", "insert")) and self.clicks.another_button_follows(action.title if button else None)
            self._show(lambda r: r.pressed(frame, action.rect, action.params, dispatch=not more))
        if after.get("readback_pending"):
            if after.get("verified") is True:
                self._settle(key, "verify", evidence={"reason": "readback_pending"})
            self._record(receipt, sent=True, actor="assistant", verified=after.get("verified") is True, reason="readback_pending")
            self.result = self._reported_action(command)
            raise Refused("readback_pending")
        verified = matches(after)
        if (required or moves_on) and not verified:
            verified = self._read_effect(matches, .45)
        if button:
            self.clicks.applied(action, verified, bool(navigation and verified), old)
        if verified and op in ("fill", "insert"):
            self._edited = (edit_anchor(self.desktop.view)[:3], self.desktop.view)
        if verified:
            self._settle(key, "verify", evidence={"reason": "readback"})
        self._record(receipt, sent=True, actor="assistant", verified=verified,
                     reason="readback" if verified else "dispatched")
        if verified and action.rect:
            self._show(lambda r: r.confirmed(frame, action.rect))
        self._show(lambda r: r.fade_actions())
        if verified and step:
            self._told = (done(step, self.owner._language()), len(self.receipts))
            if not action.toggle:
                self._done.append(step)
        if verified and (action.toggle or step):
            with self.owner._lock:
                if self.current():
                    self.owner._notice(self.live, "acting", token=self.input_id,
                                       hint=progress(self.receipts, self.owner._language(), self._done))
        self.result = self._verified_result(command, copying) if verified else self._reported_action(command)
        if required and not verified:
            # Never retry a write or continue past text whose insertion was not confirmed.
            raise Refused("unverified")

    def _begin(self, action):
        """Plan and begin this write in the session's record. Returns its key; None for a scroll, which writes nothing."""
        if action.params["action"] == "scroll":
            return None
        target = self.desktop.target
        step = Step.of(action, (target["pid"], target["window_id"]))
        with self.owner._lock:
            if not self.current():
                raise Refused("interrupted")
            record = self.live.record
            key = record.plan(self.task, dataclasses.replace(step, occurrence=record.occurrence(self.task, step)))
            reason = record.begin(key)
        if reason:
            raise Refused("unknown_result" if reason in (UNKNOWN, "blocked") else "duplicate")
        return key

    def _settle(self, key, event, reason=None, evidence=None):
        # Once the turn is cancelled, the cancel has settled its writes.
        if key is None:
            return
        with self.owner._lock:
            if not self.cancelled.is_set():
                self.live.record.settle(key, event, reason, evidence)

    def _release(self):
        """Under the owner's lock: a write of this turn still being sent ends unknown; one not begun is cancelled. One the
        native side accepted stays accepted: it was sent, so it is not sent again and holds nothing else back."""
        keys = set(self._steps.values())
        for entry in self.live.record.steps(self.task):
            if entry.key in keys and entry.state == PLANNED:
                self.live.record.settle(entry.key, "cancel")
            elif entry.key in keys and entry.state == DISPATCHING:
                self.live.record.settle(entry.key, "lose")

    def _send(self, action, key):
        try:
            with self.owner._lock:
                if not self.current():
                    raise Refused("interrupted")
                self._last_action = (self.live.high_water, time.time())
            return self.desktop.perform(action)
        except Refused as exc:
            # Only the shell's own refusal before its native call proves that no input began.
            if exc.dispatched is False:
                self._settle(key, "fail_before_dispatch", exc.code)
            else:
                self._settle(key, "lose")
            raise

    def _read_effect(self, matches, timeout):
        """A step number or single character can change below the capture threshold.
        Verify once after a paint even without a picture. A genuinely later picture may
        justify one more read within the original deadline. Never repeat the input."""
        started = time.monotonic()
        try:
            fresh = self.owner._new_picture(self, self._last_action, min(timeout, 2 / self.live.fps))
            if not self.current():
                raise Refused("interrupted")
            self.live.timings.note(self.revision, "retries")
            if matches(self.desktop.observe()):
                return True
            remaining = timeout - (time.monotonic() - started)
            after = (fresh["seq"], fresh["captured_at"]) if fresh else self._last_action
            if remaining > 0 and self.owner._new_picture(self, after, remaining) and self.current():
                self.live.timings.note(self.revision, "retries")
                return matches(self.desktop.observe())
            return False
        finally:
            self.journal.elapsed("verification_wait", started)

    def _verified_result(self, command, copying):
        """The result of a verified write: a copied draft, the user's corrected value, else what the action reports."""
        if copying:
            return "draft"
        if self.corrected:
            return "corrected"
        return self._reported_action(command)

    def _reported_action(self, command):
        if save_key(command):
            edits = self.receipts[:-1]
            if edits and all(r["verified"] for r in edits):
                if all("format" in r for r in edits):
                    return "format_save"
                if all(r["op"] in ("fill", "insert") for r in edits):
                    return "save_sent"
        return "sent"

    def _reached(self):
        """The text the user's "until" names shows after a verified write: the request is complete, whatever the model
        still sends. With a press asked for after it, the request ends with that press instead."""
        until = self.clicks.until if self.clicks and not self.clicks.past_until() else None
        if not until or self.result == "verified" or not self.desktop or not self.receipts or \
                not self.receipts[-1].get("verified") or not shows(self.desktop.view, until):
            return False
        self._check(until, shows)
        return True

    def _check(self, expected, visible=visible):
        if self.clicks and self.clicks.missing():
            raise Refused("missing_steps")
        if self.result == "already":
            if expected is not None:
                if not visible(self.desktop.view, expected):
                    raise Refused("unverified")
                self.expected = expected
            return
        if not self.desktop or not self.receipts or self.receipts[-1]["sent"] is not True:
            raise Refused("read_only")
        if not visible(self.desktop.view, expected):
            if not self._read_effect(lambda view: visible(view, expected), .8):
                raise Refused("unverified")
        if visible(self._initial, expected) or visible(self._before_dispatch, expected):
            raise Refused("unverified")
        if not self.receipts[-1]["verified"]:
            self._settle(self._steps.get(id(self.receipts[-1])), "verify", evidence={"reason": "target_readback"})
        self._record(self.receipts[-1], verified=True, reason="target_readback")
        self.result = "verified"
        self.expected = expected
        if self._last_rect:
            self._show(lambda r: r.confirmed(self.frame, self._last_rect))

    def _handle(self, command):
        op, args = command.op, command.args
        if command.seq == -1 and self.mode in ("ask", "guide") and op == "say":
            self._speak(args[0])
            return
        frame = self.live.frames.get(command.seq)
        if command.seq == -1 and self.context in ("selection", "editor"):
            frame = self.frame
        # A busy 60 Hz view can evict a reply's source before its last line. Geometry changes invalidate
        # the whole turn. Only non-coordinate operations with an independent native check can outlive it.
        if frame is None and self.first_seq is not None and self.first_seq <= command.seq <= self.live.high_water and (
                op in ("say", "format", "insert", "key", "check", "handoff") or
                op in ("click", "fill") and len(args) == 1):
            frame = self.frame
        if frame is None or self._waiting is not None:
            raise Refused("stale_snapshot")
        if self.context == "selection" and op not in ("insert", "format", "say") and not save_key(command):
            raise Refused("invalid")
        if op == "skipped" and self.mode != "act":
            self._missed_mark = True
            return
        if op in ("settings", "table", "uncertain", "site", "tool") or self.context == "editor" and op not in ("say", "check", "wait"):
            raise Refused("invalid")
        if op == "invalid" or self._pen and op not in ("stroke", "lift", "release") or \
                self._mouse and op not in ("move", "up", "release"):
            raise Refused("invalid")
        if self.mode != "act" and op in ("check", "wait"):
            self.journal.step("ignored", reason="read_only_check")
            return
        if op == "say":
            # A speculative completion statement cannot outrun the native readback.
            if not self.receipts and self.mode != "act":
                self._speak(args[0])
            elif not self.receipts and self.mode == "act":
                # Never play a model's unsubstantiated success announcement as the result of a write.
                self._answer = message("read_only", self.owner._language())
                if re.search(r"请先|需要|缺少|未提供|未安装|不支持|无法|没法|看不到|未找到|找不到|请选择|请提供|请确认|"
                             r"\b(?:cannot|can't|need|please select|please provide|unable|missing|unavailable|which)\b|必要|できません|ください", args[0], re.I) and not re.search(
                                 r"完成了|已(?:经|保存|发送|执行)|成功|\b(?:done|saved|completed|sent)\b|完了|保存しました", args[0], re.I):
                    self._answer = args[0]
        elif op == "check":
            if self.many or self.clicks and self.clicks.until and not self.clicks.done():
                # _reached() ends an "until" by the text the user named, and a task of many steps ends when the model
                # has no step left; the model's check, early or of a page on the way, is not the end.
                return
            if explicit_result(self.goal) and explicit_result(self.goal) != args[0]:
                raise Refused("unverified")
            self._check(args[0])
        elif op == "wait":
            after = args[0] if args else 0
            if after >= 1e12:
                after /= 1000
            sequence, dispatched = self._last_action
            self._waiting = (max(frame["seq"], sequence), max(frame["captured_at"], after, dispatched))
        elif op == "pen":
            key, x, y, speed = args
            self._pen = (key, speed, [(x, y)], command.seq)
        elif op in ("stroke", "lift"):
            if not self._pen or self._pen[3] != command.seq:
                raise Refused("invalid")
            key, speed, points, seq = self._pen
            if op == "stroke":
                points.append(args)
            else:
                if len(points) < 2:
                    raise Refused("invalid")
                self._pen = None
                self._handle(Command("ink", (key, speed, points), seq, command.revision))
        elif op == "down":
            # Never leave an OS button held over a network round trip. Commit the bounded drag at up.
            if self.mode != "act" or self._mouse:
                raise Refused("invalid")
            self._mouse = [*args[:2], *args[:2]]
        elif op == "move" and self._mouse:
            self._mouse[2:] = args[:2]
        elif op == "up":
            if not self._mouse:
                raise Refused("invalid")
            self._action(Command("drag", tuple(self._mouse), command.seq, command.revision), frame)
            self._mouse = None
        elif op == "release":
            self._mouse = self._pen = None
        elif op in ACTIONS:
            self._action(command, frame)
        elif op == "erase":
            self._show(lambda r: r.unmark(args[0]))
        elif op == "handoff":
            self._handoff()
        else:
            if op in ("point", "locate") and self.frame and not (self.clicks and self.clicks.point_first):
                if self.desktop is None and self.frame["pid"] and (plugins.on("screen_reading") or plugins.on("computer_use")):
                    self._prepare(optional=True)
                if self.desktop:
                    self.practice = None
                    match = named(self.desktop.view, args[-1]) if op == "locate" or len(args) > 4 else []
                    direct = mentioned(self.desktop.view, self.goal)
                    if not direct:
                        direct = [c for kind in FORMATS if format_requested(kind, self.goal)
                                  for c in format_controls(self.desktop.view, kind)]
                    if len(direct) == 1 and self.mode == "guide":
                        match = direct
                    if len(match) > 1:
                        self._show(lambda r: r.candidates(frame, [c for c in match if c.rect]))
                        raise Refused("ambiguous")
                    if len(match) == 1 and match[0].rect:
                        self._marked = True
                        if op == "locate":
                            self.journal.step("native_match", reason="recovered_title")
                        self._show(lambda r: r.target(frame, match[0].rect, match[0].label))
                        if self.mode == "guide":
                            lesson = Practice(match[0], self.desktop.view, self.goal)
                            if lesson.available:
                                self.practice = lesson
                        return
            if op == "locate":
                self._missed_mark = True
                self.journal.step("ignored", "unknown", reason="no_unique_title")
                return
            before_click = bool(self.clicks and self.clicks.point_first)
            if before_click:
                if op not in ("point", "move") or self._marked:
                    raise Refused("invalid")
                if self.bar_request:
                    if not self.read_done.wait(1) or not self._can_read() or not self.desktop:
                        raise Refused("chart_uncertain")
                    point, self.bar_guard = peak_target(self.desktop.view, self.frame, self.goal, self.bars)
                    if not self._same_picture(self.frame, self.bar_guard):
                        raise Refused("stale_snapshot")
                    frame = self.frame
                    command = Command("move", point, self.first_seq, self.revision)
                    self.journal.step("native_match", reason="measured_bar")
                x, y = command.args[:2]
                if command.op == "point":
                    x, y = x + args[2] / 2, y + args[3] / 2
                if not self._same_pointer(frame, x, y):
                    raise Refused("stale_snapshot")
            if not self._show(lambda r: r.draw(command, frame, with_speech=self.mode != "act", before_click=before_click)):
                raise Refused("outside_target")
            self._marked = True

    def _prepare(self, optional=False):
        self.desktop = Desktop(self.owner._controller(), self.frame, self.current, read_only=optional, journal=self.journal)
        try:
            self.desktop.acquire()
            self._initial = self.desktop.view
            if self.voice and isinstance(self._anchor, dict):
                # Focus and caret geometry were compared locally at dictation start and confirmation.
                # Pin the first actual read, then revalidate as usual immediately before the write.
                target = self._initial["target"]
                if any(target.get(k) != self._anchor[k] for k in ("pid", "window_id", "bounds")) or \
                        self._initial.get("selected_text") or self._initial.get("selection_length") or \
                        ("caret_offset" in self._anchor and self._anchor["caret_offset"] != self._initial.get("selection_start")):
                    raise Refused("target_changed")
                self._anchor = edit_anchor(self._initial)
        except Refused:
            self.desktop.close()
            self.desktop = None
            if not optional:
                raise

    def _homepage(self):
        query = self.destination.value
        choices = sites.lookup(self.owner._controller(), query, self.owner.blacklist)
        opened = choices is None
        if opened:
            # Use the user's browser when no search service is configured. Only a consented,
            # matching search document can supply titles and HTTPS origins. Never invent a host.
            page = self._launch("search", search_for(query).value, inspect=self.owner.allow_page())
            choices = sites.candidates(page.rows, self.owner.blacklist) if page and self.owner.allow_page() else {}
        self.journal.step("search", count=len(choices), source="browser" if opened else "service")
        if not choices:
            if opened:
                return None
            raise Refused("search_unavailable")
        with self.owner._lock:
            if not self.current():
                raise Refused("interrupted")
            self.live.session.text(sites.choice(query, choices), "site")
        # Wait for the whole response. Never pass an unverified model suggestion straight to the OS.
        try:
            event = self.queue.get(timeout=35)
            if not self.current():
                raise Refused("interrupted")
            if not isinstance(event, Command) or event.op != "site":
                raise Refused("invalid")
            end = self.queue.get(timeout=35)
            if not isinstance(end, Say) or not end.final or not self.current():
                raise Refused("invalid")
        except queue.Empty:
            raise Refused("invalid") from None
        if not event.args[0]:
            if opened:
                return None
            target = search_for(query)
            return target.kind, target.value
        url = proposed_homepage(event.args[0])
        if not url or event.args[0].lower() not in choices:
            raise Refused("invalid")
        self.candidate_title = choices[event.args[0].lower()]
        return "website", url

    def _open(self):
        kind, value = self.destination.kind, self.destination.value
        if kind == "site":
            selected = self._homepage()
            if not selected:
                return
            kind, value = selected
        if kind == "browser":
            if not self.browser:
                raise Refused("browser_driver_required" if plugins.on("screen_awareness") else "browser_awareness_off")
            self.browser_done.wait(5)
            if not self.current():
                return
            if self.browser_ok is False:
                raise Refused("browser_failed")
            if self.browser_ok is None:
                raise Refused("unconfirmed" if self.issued else "browser_driver_required")
            verified = value in ("up", "down") or self.browser_changed
            self._record(self.receipts[-1], verified=verified, reason="browser_readback" if verified else "dispatched")
            self.journal.step("navigation", "ok" if verified else "unknown", op=value, verified=verified)
            self.result = "browser_verified" if verified else kind
            return
        self._launch(kind, value)

    def _launch(self, kind, value, *, inspect=False):
        website = kind != "app"
        try:
            if website:
                target, window = value, {"url_host": urlsplit(value).hostname}
            else:
                names = app_names(value)
                installed = list(applications())
                matches = {path: (name, bundle) for name, path, bundle in installed
                           if name.casefold() in names}
                if len(matches) != 1:
                    raise Refused("ambiguous" if matches else "app_missing")
                target, (name, bundle) = matches.popitem()
                window = {"app": name, "bundle_id": bundle}
                aliases = {other for other, path, _ in installed if path == target} - {name}
            if self.reading_launch:
                # Use the OS-resolved application or the locally constructed search host, never a model URL.
                source = window.get("url_host") if website else window.get("bundle_id")
                if not source:
                    raise Refused("app_missing")
                self.readback_source = ("host:" if website else "app:") + source.lower()
            if self.owner.blacklist and (self.owner.blacklist.hides(window) or not website and bundle and
                                         bundle.lower().endswith(".exe") and
                                         self.owner.blacklist.hides({**window, "bundle_id": PureWindowsPath(bundle).name.lower()})):
                # A Windows window's bundle_id is the lower-case name of its exe, not the Start menu's AppID.
                raise Refused("blocked")
            if self.owner.blacklist and not website and aliases:
                # An app excluded by any of its names (Calculator) stays excluded under another (计算器); the allow
                # list still goes by the name it was opened by.
                deny = {**self.owner.blacklist.rules(), "mode": "deny"}
                if any(self.owner.blacklist.hides({**window, "app": other}, deny) for other in aliases):
                    raise Refused("blocked")
            if self.destination and self.destination.kind == "site" and kind == "website":
                title = _pick(("搜索结果，尚未核实官网身份。要打开吗？", "Search result. Official status unverified. Open?",
                               "検索結果です。公式かは未確認です。開きますか？"), self.owner._language())
                self._approve(title + "\n" + target + "\n" + self.candidate_title)
                if self.owner.blacklist and self.owner.blacklist.hides({**window, "title": self.candidate_title}):
                    raise Refused("blocked")
            if not self.current():
                raise Refused("interrupted")
            self._quiet()
            if website and self.owner.allow_browser() and (inspect or kind == "website"):
                self.landing = sites.Landing(target, self.live.browser, inspect=inspect)
            self.journal.elapsed("submit_to_first_action")
            receipt = dict(op=kind, sent=None, verified=False, actor=None, reason="pending")
            self.receipts.append(receipt)
            start = time.monotonic()
            launch(target, website=website)
            if self.landing:
                with self.owner._lock:
                    self.landing.dispatched = True
            self.journal.elapsed("action_to_readback", start)
        except (OSError, ValueError, subprocess.SubprocessError):
            raise Refused("launch_failed") from None
        # Acceptance by the OS is not proof of a loaded page. Never repeat an uncertain dispatch.
        self.live.timings.count(turn=self.revision, launches=1)
        self._record(receipt, sent=True, actor="assistant", reason="dispatched")
        self.result = kind
        pending = self.landing
        if pending:
            try:
                with self.owner._lock:
                    if self.current() and not pending.done.is_set():
                        self.owner._notice(self.live, "acting", token=self.input_id,
                                           hint=message(kind, self.owner._language()))
                pending.done.wait(12)
                if not self.current():
                    raise Refused("interrupted")
                if pending.loaded and self.owner.allow_browser():
                    self._record(receipt, verified=True, reason="browser_readback")
                    self.result = "page_loaded"
            finally:
                self.landing = None
        self.journal.step("launch", "ok" if receipt["verified"] else "unknown", op=kind, verified=receipt["verified"])
        return pending

    def _submit_context(self, kind, rules):
        with self.owner._lock:
            if not self.current() or kind == "table" and not self._can_read():
                raise Refused("interrupted")
            prompt = rules + "\nCurrent user: " + json.dumps(self.goal, ensure_ascii=False)
            self.live.timings.elapsed("context_prepare", self.started, turn=self.revision)
            self.live.session.text(prompt, kind)

    def _selection(self):
        # Native proof exists before a response. Only share affordances, not the user's text.
        if not self._initial.get("selected_text"):
            raise Refused("focus")
        styles = [kind for kind in FORMATS if len(format_controls(self._initial, kind)) == 1]
        if self.effects.styles and any(s not in styles for s in self.effects.styles):
            raise Refused("not_found")
        self.journal.step("selection", selected=True, controls=len(styles))
        rules = ('A range of text is already selected in the current document. This was verified locally. '
                 'Do not select or click anything. The client handles any explicitly requested save after verification. '
                 'No key commands. Do not announce completion. ')
        if self.effects.styles:
            rules += ('For each requested style send one ["format","style",true] per line, in the requested order. '
                      'Use false to remove. Valid style names available on this selection: ' + ", ".join(styles) + '. ')
        if self.effects.edit:
            rules += 'For a text replacement use ["insert","exact replacement"] on its own line. '
        self._submit_context("selection", rules)

    def _can_read(self):
        return self.current() and plugins.on("screen_reading") and self.owner.allow_text()

    def _table(self):
        if self._can_read():
            self.read_started = time.monotonic()
            self.owner._publish("live.read", dict(session_id=self.live.session_id, seq=self.first_seq, token=self.read_id))
            self._prepare(optional=True)
            self.read_done.wait(4)
        if not self.current():
            raise Refused("interrupted")
        anchors = []
        data = tables.grid(self.lines, self.frame, anchors=anchors) if self._can_read() else None
        self.lines = []
        self.journal.step("grid", "ok" if data else "unknown", rows=len(data) - 1 if data else 0,
                          columns=len(data[0]) if data else 0, seq=self.first_seq)
        if not data:
            self._speak(message("table_image", self.owner._language()))
            with self.owner._lock:
                if self.current():
                    self.live.session.text(self.goal, self.mode)
            return False
        if not self._can_read():
            raise Refused("interrupted")
        if self.desktop and not self.desktop.view.get("truncated"):
            view = self.desktop.view
            visible_controls = list(controls(view))
            field = focused_field(view)
            text = field.value if field and field.role == "AXTextArea" else ""
            checked = tables.corroborate(data, anchors, visible_controls, self.frame)
            if checked is None:
                self.journal.step("crosscheck", "blocked", reason="table_uncertain")
                raise Refused("table_uncertain")
            if checked is data:
                checked = tables.reconcile(data, text)
            if checked != data:
                with self.owner._lock:
                    if not self.current() or not self.live.last or self.frame["picture"] != self.live.frames[self.live.last[0]]["picture"]:
                        raise Refused("table_uncertain")
            self.journal.step("crosscheck", corrected=sum(a != b for row, other in zip(data, checked) for a, b in zip(row, other)))
            data = checked
        subset = tables.focus_rows(data, self.goal)
        if not subset:
            raise Refused("table_uncertain")
        data, column = subset
        self.journal.step("scope", filtered=column is not None, rows=len(data) - 1)
        local = tables.literal_aggregate(data, self.goal) if column is None else None
        if local:
            answer = tables.compute(data, local, self.owner._language())
            if not answer or not self._can_read():
                raise Refused("table_uncertain")
            self.journal.step("calculation", seq=self.first_seq, op=local[0], source="local")
            self._answer = answer
            return True
        self._submit_context("table", tables.instructions(data, column))
        command = self.queue.get(timeout=40)
        if not isinstance(command, Command) or command.op != "table":
            raise Refused("table_uncertain")
        end = self.queue.get(timeout=40)
        if not isinstance(end, Say) or not end.final or not self._can_read():
            raise Refused("table_uncertain")
        bound = tables.resolve(data, command.args, self.goal)
        if bound is None:
            self.journal.step("calculation", "blocked", reason="ambiguous_operation")
            raise Refused("table_uncertain")
        answer = tables.compute(data, bound, self.owner._language())
        if answer is None:
            raise Refused("table_uncertain")
        self.journal.step("calculation", seq=self.first_seq, op=bound[0], adjusted=bound != command.args)
        self._answer = answer
        return True

    def _settings(self):
        writing = self.mode == "act"
        if writing and (not editor.action_requested(self.goal) or not self.desktop):
            raise Refused("read_only")
        if not writing and self.frame and self.frame["pid"] and (plugins.on("screen_reading") or plugins.on("computer_use")):
            self._prepare(optional=True)
        link = None
        try:
            if self.desktop and editor.supported(self.desktop.view):
                link = editor.Settings(self.desktop.view, self.goal, self.current)
        except Refused as exc:
            if writing or exc.code == "interrupted":
                raise
        self.journal.step("definitions", "ok" if link else "unknown", count=len(link.entries) if link else 0)
        if not link and writing:
            raise Refused("editor_required")
        if writing:
            if self.voice and (not self._anchor or edit_anchor(self._initial) != self._anchor):
                raise Refused("voice_target")
            if self._initial.get("user_inputs") is None:
                raise Refused("input_monitor_unavailable")
            if re.search(r"全选|全部選択|select(?:ed)? all|entire selection", self.goal, re.I) and not link.selected:
                raise Refused("focus")
        rules = link.context(writing) if link else (
            'Use ["say","..."] only. Guide the user. State that the settings are unavailable for checking. '
            'Be precise about settings and types, conditional on installed extensions.')
        self._submit_context("settings" if writing else "explain", rules)
        if not writing:
            return
        # The whole response, including its final marker, must describe a single proposal.
        command = self.queue.get(timeout=40)
        if not isinstance(command, Command) or command.op not in ("settings", "say"):
            raise Refused("editor_invalid")
        final = self.queue.get(timeout=40)
        if not isinstance(final, Say) or not final.final or not self.current():
            raise Refused("editor_invalid")
        if command.op == "say":
            self._handle(command)
            return
        receipt = dict(op="settings", planned=True, sent=False, verified=False, actor=None)
        self.receipts.append(receipt)
        label = link.plan(command.args[0], self.owner._language())
        if not label:
            self._record(receipt, verified=True, reason="already")
            self.result = "already"
            return
        self.journal.step("review", op="settings")
        self._approve(label)
        if not self.current():
            raise Refused("interrupted")
        self._quiet()
        now = self.desktop.observe()
        if not same_edit(self._initial, now):
            self.journal.step("preflight", "blocked", changed=edit_changes(self._initial, now))
            raise Refused("editor_changed")
        self._record(receipt, sent=None, reason="pending")
        self.live.timings.elapsed("submit_to_first_action", self.started, seq=command.seq, turn=self.revision)
        start = time.monotonic()
        try:
            reply = link.apply()
        except Refused:
            raise Refused("editor_uncertain") from None
        self.live.timings.elapsed("action_to_readback", start, seq=command.seq, turn=self.revision)
        verified = reply.get("saved") is True and reply.get("edited") is True
        self._record(receipt, sent=reply.get("edited") is True, actor="assistant", verified=verified,
                     reason="disk_readback" if verified else "editor_uncertain")
        self.result = "editor_saved" if verified else "editor_uncertain"

    def _bind_voice_goal(self, event):
        # Early lines may prepare a read. Build the effect plan before consuming even the first
        # command, so a late transcript cannot lose a completed style or allow an early save.
        if self.goal is None:
            waiting = time.monotonic()
            if isinstance(event, Command) and event.op in ("click", "format", "insert", "key", "fill") and \
                    self._anchor and self.desktop and edit_anchor(self.desktop.view) == self._anchor:
                before = self.desktop.view
                latest = self.desktop.observe()
                if not same_edit(before, latest):
                    raise Refused("target_changed")
                if self.transcribed.is_set():
                    self._prepared_for = event
            self.live.timings.elapsed("action_preflight", waiting, turn=self.revision)
            waiting = time.monotonic()
            self.transcribed.wait(10)
            self.live.timings.elapsed("action_wait_for_transcript", waiting, turn=self.revision)
        if not self.current() or not self.goal:
            raise Refused("interrupted")
        self.effects = Effects(self.goal)
        self.clicks = ClickSteps(self.goal)
        self._measure_bars()

    def _fill_form(self):
        """Only the user's literal and ordered button names. No generated wait may reopen
        the private request with a screenshot, and a Save button needs no extra shortcut."""
        for index, (op, value) in enumerate(self.clicks.form):
            event = self.queue.get(timeout=40)
            if not self.current() or event is None:
                return
            if not isinstance(event, Command) or event.failure:
                raise Refused("missing_steps")
            if not index and event.op == "say":
                self._handle(event)
                return
            if event.op != op or len(event.args) != 1:
                raise Refused("missing_steps")
            if "[已遮蔽:" in value:
                raise Refused("blocked")
            if (canonical(event.args[0]) if op == "click" else event.args[0]) != value:
                raise Refused("missing_steps")
            self._handle(event)
            if self.corrected:
                return
        self._check(explicit_result(self.goal))

    def _unfinished(self, lines, start, last):
        """A reply that verified a write leaves the request open, unless it had no line, ended with a say and wrote
        nothing, or the user's counted steps are all done. A passed check or a refusal has already ended the turn."""
        return self.mode == "act" and self.clicks is not None and lines > 0 and (self.many or not self.clicks.done()) and \
            not (last == "say" and len(self.receipts) == start) and \
            any(r.get("sent") is True and r.get("verified") for r in self.receipts[start:])

    def _resume(self):
        """Ask the model again on a picture newer than the last dispatch. True when asked; False when an open request
        without a ["wait"] ends as before. A model cannot bill another response for a wait, a clock tick, or a repeated write."""
        waited = self._waiting is not None
        progress = sum(r.get("sent") is True and r.get("verified") for r in self.receipts)
        if progress <= self._progress:
            if waited:
                raise Refused("unverified")
            return False
        self._progress = progress
        self._continue()
        if not self.owner._new_picture(self, self._waiting if waited else self._last_action, 2):
            if waited:
                raise Refused("unverified")
            return False
        self._waiting = None
        self._ask_again()
        return True

    def _continue(self):
        """One more response on this request; past CONTINUATIONS the request ends."""
        self._continued += 1
        if self._continued > CONTINUATIONS:
            raise Refused("step_limit")

    def _ask_again(self):
        """Ask the model again on the current view, with the receipts so far."""
        self._tell()
        if self.desktop:
            self.desktop.observe()
        self.live.session.feedback(self.revision, [dict(r) for r in self.receipts], resume=True)

    def _commands(self):
        if self.context == "lookup":
            return lookup.run(self)
        if self.mode == "act":
            if not plugins.on("computer_use"):
                raise Refused("computer_use_off")
            self._wait_for_monitor()
            if self.destination:
                self._open()
                return
            if title_transfer(self.goal) and not copies_title(self.goal):
                raise Refused("source")
            if self.handoff or background_request(self.goal):
                self._handoff()
                return
            self._measure_bars()
            if self.goal is not None and not self.context and not copies_title(self.goal) and not self.voice_input:
                with self.owner._lock:
                    if not self.current():
                        raise Refused("interrupted")
                    self.asked = True
                    if self.receipts:
                        self.live.session.feedback(self.revision, [dict(r) for r in self.receipts], resume=True)
                    self.live.session.text(self.goal, self.mode)
            self._prepare()
            if copies_title(self.goal):
                # Local source and destination checks supply the value, never an OCR guess or model text.
                self._action(Command("fill", (), self.first_seq, self.revision), self.frame)
                return
        if self.context == "selection":
            self._selection()
        if self.context == "table" and self._table():
            return
        if self.context == "editor":
            self._settings()
            if self.mode == "act":
                return
        if self.clicks and self.clicks.form:
            return self._fill_form()
        self.yields = self.mode == "act"
        while True:
            try:
                return self._replies()
            except Refused as exc:
                if not self._yielded(exc):
                    raise
            if self._step_aside():
                return

    def _yielded(self, exc):
        """Whether exc comes of the user's own input, so that she steps aside rather than ending the request."""
        with self.owner._lock:
            # The native side saw the input before the shell's report of it arrived.
            if exc.code == "user_paused" and self.aside is None and self.yields and self.current():
                self.step_aside("click")
        if self.aside is None or exc.code not in ("user_input", "user_paused", "pointer_moved", "target_changed", "stale_snapshot"):
            return False
        if exc.code != "user_input" and self.receipts and self.receipts[-1].get("sent") is not True:
            self._record(self.receipts[-1], reason=exc.code, **({"sent": False} if exc.dispatched is False else {}))
        return True

    def _step_aside(self):
        """Wait until the user has been still, then ask the model again, as one more view, on a picture taken after their
        last input, or the newest when none came within 2 s. Writes of the dropped reply settle as a cancel would settle them.
        True when the turn ends there instead, after a corrected write."""
        self._mouse = self._pen = None
        with self.owner._lock:
            self._release()
            if self.current():
                self.owner._notice(self.live, "yielding", token=self.input_id)
        while True:
            while (remaining := self._still - time.monotonic()) > 0:
                if self.cancelled.wait(remaining):
                    raise Refused("interrupted")
            fresh = self.owner._new_picture(self, self._input, 2)
            with self.owner._lock:
                if not self.current():
                    raise Refused("interrupted")
                if self._still > time.monotonic():
                    continue
                # The native stream sends no frame of a window that did not change: then the newest one is current.
                picture = fresh or (self.live.frames[self.live.last[0]] if self.live.last else None)
                if picture is None:
                    raise Refused("unverified")
                self.aside, self._waiting, self._fresh = None, None, picture["seq"]
                while not self.queue.empty():
                    self.queue.get_nowait()
                self.owner._notice(self.live, "acting", token=self.input_id,
                                   hint=progress(self.receipts, self.owner._language(), self._done))
                break
        self._continue()
        self.journal.step("resume", reason="user_input")
        if self.desktop:
            # The user's input changed the native input count her lease was taken at.
            self.desktop.close()
            self.desktop = Desktop(self.owner._controller(), picture, self.current, journal=self.journal)
            self.desktop.acquire()
            # Dictation names the editor and selection she spoke into, not what the user's input moved them to.
            if self.voice and not self.sent and self._anchor and edit_anchor(self.desktop.view) != self._anchor:
                raise Refused("target_changed")
            self._read_paused(self.desktop.view)
            if self.corrected:
                return True
        self.live.session.cut(self.revision)
        self.live.session.feedback(self.revision, [dict(r) for r in self.receipts] +
                                   [{"skipped": "user_input", "note": AFTER_INPUT}], resume=True)

    def _read_paused(self, view):
        """Settle the write the user's input cut before its read-back, on the picture she resumes on: its own check
        verifies it; a required effect with the controls unchanged refuses it; anything else stays unknown to the record."""
        paused, self._paused = self._paused, None
        if paused is None:
            return
        receipt, key, action, old, button, navigation, required, matches, step, command, identity = paused
        if matches(view):
            if button:
                self.clicks.applied(action, True, bool(navigation), old)
            self._settle(key, "verify", evidence={"reason": "readback"})
            self._record(receipt, sent=True, actor="assistant", verified=True, reason="readback")
            if self.effects:
                self.effects.applied(command, receipt)
            if command.op in ("fill", "insert"):
                self._edited = (edit_anchor(view)[:3], view)
            self.result = self._verified_result(command, copies_title(self.goal))
            if step and not action.toggle:
                self._done.append(step)
        elif required and same_review(old, view, action):
            self._settle(key, "lose")
            self._settle(key, "resolve_absent", evidence={"by": "readback"})
            self._record(receipt, sent=True, actor="assistant", verified=False, reason="no_effect")
            self.sent.discard(identity)
        elif required:
            self._record(receipt, verified=False, reason="unverified")
            raise Refused("unverified")

    def _replies(self):
        """The model's replies, carried out in order until the request ends; Refused("user_input") once the user's own
        input made her step aside."""
        lines, start, last = 0, len(self.receipts), None  # this reply's lines, receipts before it, its last op
        while self.current():
            event = self.queue.get(timeout=40)
            if not self.current() or event is None:
                return
            if event is _ASIDE:
                raise Refused("user_input")
            if self.mode == "act" and self.effects is None and self.voice_input:
                self._bind_voice_goal(event)
            if isinstance(event, Command) and event.op == "invalid" and self.mode == "act":
                # The model sometimes adds words or a stray bracket. The session has cancelled that reply and sends no
                # end for it, and a drag or stroke it began is dropped. A reply that verified a step ends here as at its
                # end; one that did not is asked again on the current view, and three in a row end the turn.
                self._mouse = self._pen = None
                if self._reached():
                    return
                if not any(r.get("sent") is True and r.get("verified") for r in self.receipts[start:]):
                    if self._unread == 2:
                        raise Refused("invalid")
                    self._unread, self._waiting = self._unread + 1, None
                    self._continue()
                    self._ask_again()
                    lines, start, last = 0, len(self.receipts), None
                    continue
            elif isinstance(event, Command):
                lines, last = lines + 1, event.op
                if self.live.single_view and event.op != "say":
                    raise Refused("read_only")
                if event.op == "lookup":
                    if not self.may_lookup or self.context or self._spoken or self._marked or not lookup.eligible(self.goal):
                        raise Refused("read_only")
                    end = self.queue.get(timeout=35)
                    if not isinstance(end, Say) or not end.final:
                        raise Refused("invalid")
                    return lookup.run(self)
                if self._reached():
                    return
                steps = self.effects.before(event) if self.effects else (event,)
                for step in steps:
                    n = len(self.receipts)
                    self._handle(step)
                    if self.effects and len(self.receipts) > n:
                        self.effects.applied(step, self.receipts[-1])
                    if self.corrected or self.result in ("draft", "background"):
                        return
                    if self.aside is not None:
                        raise Refused("user_input")
                self._prepared_for = None
                continue
            if self._mouse or self._pen:
                raise Refused("invalid")
            if self._reached():
                return
            self._unread = 0
            if self.result != "verified" and (self._waiting is not None or self._unfinished(lines, start, last)) and \
                    self._resume():
                lines, start, last = 0, len(self.receipts), None
                continue
            if self.practice:
                self._practice()
                return
            if self.clicks and self.clicks.missing():
                raise Refused("missing_steps")
            if self.effects and (self.receipts or self.effects.pending):
                if self.effects.missing():
                    raise Refused("missing_steps")
                last = self.effects.final_save(self.first_seq, self.revision)
                if last:
                    if self.result not in ("sent", "already", "verified") or not self.desktop or not self.frame or not all(
                            r.get("verified") for r in self.receipts):
                        raise Refused("not_saved")
                    self.journal.step("required", op="save")
                    self._action(last, self.frame)
                    self.effects.applied(last, self.receipts[-1])
            expected = explicit_result(self.goal)
            if self.result == "sent" and expected:
                self._check(expected)
            # Here _reached() never saw the text the user's "until" names.
            if self.clicks and self.clicks.until and not self.clicks.past_until() and self.result != "verified":
                raise Refused("missing_steps")
            # A step that never went out is no write to verify.
            out = [r for r in self.receipts if r.get("sent") is not False]
            if self.result == "sent" and out and all(r["verified"] for r in out):
                self.result = "verified"
            return

    def _run(self):
        self._answer = ""
        self._parts = []
        try:
            self._commands()
        except queue.Empty:
            self.result = "sent" if self.sent else "response_timeout"
        except Refused as exc:
            if self.receipts and self.receipts[-1].get("sent") is not True:
                refused = exc.dispatched is False or exc.code in ("pointer_moved", "composition_active", "desktop_busy",
                                       "input_monitor_unavailable", "computer_use_off", "stale_snapshot", "secure_input", "secure_element")
                self._record(self.receipts[-1], reason=exc.code, **({"sent": False} if refused else {}))
            if exc.code == "readback_pending" or exc.code == "invalid" and self.result == "verified":
                pass
            elif exc.code == "invalid" and self.sent and explicit_result(self.goal):
                try:
                    self._check(explicit_result(self.goal))
                except Refused:
                    self.result = "sent"
            else:
                self.result = "sent" if exc.code in ("invalid", "unverified") and self.sent else exc.code
        except Exception:
            LOG.exception("live command stream failed")
            self.result = "unavailable"
        finally:
            if self.desktop:
                self.desktop.close()
            with self.owner._lock:
                self._release()
        with self.owner._lock:
            if not self.current():
                return
            # A refusal or a complete draft can precede response.done. Do not pay for extra lines.
            self.live.session.finish(self.revision)
            if self.mode == "act":
                self.live.reactor.fade_actions()
            if self.result == "verified" and self.receipts and all("format" in r and r["verified"] for r in self.receipts):
                self.result = "format"
            if not self._spoken and not self._answer and not self.result:
                if self._marked:
                    self.result = "shown"
                elif self._missed_mark:
                    self.result = "invalid"
            if self.result:
                text = message(self.result, self.owner._language(), self.expected)
                self.live.reactor.say(Say(text, True, self.live.high_water, self.revision))
            elif self._answer:
                self.live.reactor.say(Say(self._answer, True, self.live.high_water, self.revision))
            else:
                self.live.reactor.end()
            self.live.receipts = [dict(e) for e in self.receipts]
            self.journal.step("end", "ok" if self.result in (None, "verified", "already", "format", "shown", "draft", "background", "editor_saved", "page_loaded", "browser_verified") else
                              "unknown" if self.result in ("sent", "save_sent", "format_save", "website", "search", "app", "browser", "editor_uncertain", "unconfirmed") else "blocked",
                              reason=self.result or ("clarification" if self._answer and self.mode == "act" and self.context != "lookup" else "answer"),
                              dispatched=sum(r.get("sent") is True for r in self.receipts),
                              verified=sum(r.get("verified") is True for r in self.receipts))
            self.live.reactor.rest()
            self.live.turn = None
            self.owner._release_view(self.live)
            if self.live.request_id and not self.destination and not self.manual:
                reply = text if self.result else self._answer or "".join(self._parts)
                if reply:
                    self.live.panel_reply = dict(code="answer", token=self.live.request_id, label=reply)
            if self.destination:
                self.owner._notice(self.live, "ready" if self.result == "declined" else self.result)
            elif self.manual:
                self.owner._notice(self.live, "manual", token=self.input_id, label=self.manual)
            else:
                self.owner._notice(self.live, "ready")
            self.owner._report_jobs(self.live)
