"""Resolve model intent against a pinned native window. No screen text is sent to another model."""
from dataclasses import dataclass
import re
import secrets
import time
import unicodedata

from infra import plugins
from infra.platform import SHORTCUT_MODIFIER
from live.geometry import contains, overlaps, projection
from brain.request_bounds import (_LITERAL, NAVIGATION, click_words, draft_name, forbids_action, forbids_save, forbids_send, needs_save,
                           outside, read_only)
from tool_gateway.gateway import SessionKey

_FIELDS = {"AXTextField", "AXTextArea", "AXComboBox"}
_TOGGLES = {"AXCheckBox", "AXRadioButton", "AXSwitch"}
_PRESS = _TOGGLES | {"AXButton", "AXMenuButton", "AXPopUpButton", "AXLink", "AXMenuItem"}
_POSITIVE = re.compile(
    r"点|按|运行|执行|输入|填写|填入|填上|填进|填到|写入|插入|修改|编辑|设置为|设为|调整|改成|改为|替换|打开|关闭|勾选|加粗|粗体|居中|斜体|对齐|下划线|保存|选择|选中|滚|拖|翻页|"
    r"\b(?:click|press|type|write|select|fill|open|close|run|enter|save|insert|replace|bold|italic|underline|align|center|scroll|drag|"
    r"check|uncheck|enable|disable|turn on|turn off|set|change|modify|edit|update|configure|adjust|make)\b|"
    r"押し|クリック|書い|入力|実行|選択|置換|太字|下線|中央|開い|閉じ|保存|スクロール|ドラッグ|启用|禁用|开启|変更|有効|無効", re.I)
_RISK = re.compile(
    r"发送|发出|发表|分享|外发|提交|发布|付款|支付|转账|购买|下单|订阅|删除|清空|移除|卸载|抹掉|销毁|授权|允许|"
    r"送信|投稿|支払|購入|注文|削除|消去|許可|"
    r"\b(?:send|submit|share|post|publish|buy|pay|purchase|place an order|transfer|checkout|delete|remove|erase|"
    r"trash|empty|uninstall|allow|approve|authorize|subscribe)\b", re.I)
# Known limits: a warning in another floating window is not in this tree; a set_value overwrite is not reviewed;
# no word list is complete, and the announcement, ink, stop and read-back cover a missed word; a control is read by its
# rows in the tree (leading tabs), so text drawn over it from elsewhere in the tree is read only where a click lands;
# two clicks the model sends as separate steps are each resolved on a fresh view, which covers a page changing between them;
# a Mac text area's value is only its visible range, unmarked, so its text scrolled out of view is not read.
# A heavy action by a control's own name: verbs only, so folders, tabs and states (Sent, 已发送, 送信済み) are not.
_ZH = (r"(?<!已)(?<!最近)(?:发送|发出|发表|分享|外发|提交|发布|付款|支付|付费|充值|续费|转账|购买|下单|结算|结账|订阅|删除|删掉|"
       r"清空|清除|移除|卸载|抹掉|抹除|销毁|重置|恢复出厂|还原默认|覆盖|全部替换|丢弃|放弃更改|注销|退出登录|废纸篓|回收站|授权|允许|批准|格式化|"
       r"取消(?:订单|预订|预约|会员|套餐|计划)|退订)")
_JA = (r"(?<!最近)(?:送信|送る|投稿|支払|購入|注文|決済|課金|購読|削除|消去|クリア|空にする|ゴミ箱|アンインストール|許可|承認|提出|解約|"
       r"(?:予約|定期購入|サブスク(?:リプション)?|プラン|会員|メンバーシップ)を?(?:キャンセル|停止)|"
       r"共有|(?<!非)公開|リセット|初期化|破棄|上書き(?!保存)|ログアウト|サインアウト|アクセスを取り消)(?!済)")
# Letter boundaries rather than \b, so that an English word right after CJK text still matches.
_EN = (r"(?:re)?send|(?:re)?submit|share|post|publish|buy|pay|purchase|"
       r"(?:place|complete|confirm) (?:an |your |the |my )?order|order now|(?:complete|confirm|make) (?:a |the |my )?payment|"
       r"check[- ]?out|transfer|delete|remove|erase|clear|discard|reset|overwrite|replace all|revoke|(?:de)?authori[sz]e|sign[- ]?out|log[- ]?(?:out|off)|uninstall|"
       r"(?:empty|move to) (?:the )?(?:trash|bin|recycle bin)|trash|recycle bin|wipe|destroy|purge|allow|approve|grant|"
       r"(?:un)?subscribe|cancel (?:an? |the |my |your |this )?(?:subscription|order|plan|membership|account|booking|"
       r"reservation|appointment|payment|transfer|renewal|auto[- ]?renewal|trial)s?")
_HEAVY_LABEL = re.compile(rf"{_ZH}|{_JA}|(?<![a-z])(?:{_EN})(?![a-z])", re.I)
# A dialog's text or a request about a heavy action: also its inflections, nouns and warnings.
_HEAVY_TEXT = re.compile(
    rf"{_ZH}|{_JA}|无法撤销|无法恢复|不可恢复|永久|元に戻せません|完全に|(?<![a-z])(?:{_EN}|sends|sending|sent|resent|"
    r"submits|submitted|submitting|submissions?|shares|shared|sharing|posts|posted|posting|publish(?:es|ed|ing)|"
    r"buys|buying|bought|pays|paying|payments?|paid|purchas(?:es|ed|ing)|transfer(?:s|red|ring)|delet(?:es|ed|ing|ion)|"
    r"remov(?:es|ed|ing|al)|eras(?:es|ed|ing|ure)|clear(?:s|ed|ing)|discard(?:s|ed|ing)|reset(?:s|ting)|"
    r"overwrit(?:es|ing|ten)|overwrote|revok(?:es|ed|ing)|revocation|authori[sz](?:es|ed|ing|ation)|"
    r"signed out|logged out|uninstall(?:s|ed|ing|ation)|emptie[sd]|emptying|trash(?:es|ed|ing)|wip(?:es|ed|ing)|"
    r"destroy(?:s|ed|ing)|purg(?:es|ed|ing)|allow(?:s|ed|ing)|approv(?:es|ed|ing|al)|grant(?:s|ed|ing)|(?:un)?subscrib(?:es|ed|ing)|"
    r"subscriptions?|charge[sd]?|permanently|can(?:not|'t|’t) be undone)(?![a-z])", re.I)
# Words that close a dialog; a wizard's Next is not one. A CJK one starts the label, whatever follows (not 已完成).
_ACK = re.compile(r"^\W*(?:是|好|はい|确认|确定|继续|確認|続行|完成|完了|同意|接受|実行|执行|了解|承諾)|"
                  r"(?<![a-z])(?:ok|okay|confirm|yes|continue|proceed|finish|done|accept|agree)(?![a-z])", re.I)
_ACCESS_KEY = re.compile(r"\s*[(（]&?[a-z][)）]|&&|&(?=\S)", re.I)
# The placeholders Electron's redactText and the egress policy write, such as [已遮蔽:邮箱]: the text under one may
# have been cut. The tree is a live read, so it never holds the older [邮箱已遮蔽] form.
_REDACTED = re.compile(r"\[已遮蔽:[^\[\]\n]{0,8}\]")
_PRESSED = _PRESS | {"AXTab", "AXDisclosureTriangle", "AXIncrementor"}
_ROWS = {"AXRow", "AXCell", "AXOutlineRow"}
_CLICKED = _PRESSED | {"AXComboBox", "AXTextField", "AXSearchField", "AXTextArea", "AXSlider", "AXStaticText", "AXImage", "AXHeading"}
# Every role a row can start with: those Windows maps its control types to, and the macOS system and WebKit roles.
_ROLES = _CLICKED | {
    "AXApplication", "AXSystemWide", "AXWindow", "AXSheet", "AXDrawer", "AXGrowArea", "AXUnknown", "AXTabGroup", "AXTable",
    "AXColumn", "AXRow", "AXOutline", "AXBrowser", "AXScrollArea", "AXScrollBar", "AXRadioGroup", "AXList", "AXGroup",
    "AXValueIndicator", "AXBusyIndicator", "AXProgressIndicator", "AXRelevanceIndicator", "AXToolbar", "AXMenuBar",
    "AXMenuBarItem", "AXMenu", "AXSplitGroup", "AXSplitter", "AXColorWell", "AXTimeField", "AXDateField", "AXHelpTag",
    "AXMatte", "AXDockItem", "AXRuler", "AXRulerMarker", "AXGrid", "AXLevelIndicator", "AXCell", "AXLayoutArea",
    "AXLayoutItem", "AXHandle", "AXPopover", "AXPage", "AXWebArea", "AXImageMap", "AXListMarker", "AXVideo", "AXDialog",
    "AXSystemDialog", "AXSecureTextField"}
_VALUE = re.compile(r", (?:Value|Title): (.*)$")
_MARK = re.compile(r", (Value|Title|Description): ")
_STATE = re.compile(r"(?: \((?:collapsed|expanded|selected|disabled|showing \d+-\d+ of \d+ items)\))+$")
_SHOWING = re.compile(r" \(showing (\d+)-(\d+) of (\d+) items\)$", re.M)
_LINE = re.compile(r"^\s*(\S+) (.+)$")
_ROW = re.compile(r"^(\t*)(\d+) (.*)$")


class Refused(Exception):
    """A reason safe to show or return to the engine."""

    def __init__(self, code, dispatched=None):
        super().__init__(code)
        self.code = code
        # False only when the shell refused before any native input began.
        self.dispatched = dispatched


# Never grant a write solely because the panel says 'act'. A draft can explicitly exclude submission.
_WRITE = re.compile(r"输入|填写|填入|填上|填进|填到|写入|草稿|插入|改成|改为|替换|编辑|修改|"
                    r"\b(?:type|write|draft|fill|enter|insert|replace|edit|modify|change|update)\b|入力|書い|置換", re.I)
# The Enter key named after a press is not the verb "enter".
_ENTER_KEY = re.compile(r"\b(?:press|hit|tap)\s+(?:the\s+)?enter\b", re.I)
_CLICK = re.compile(r"点|按|打开|关闭|加粗|居中|保存|选中|切换|选择|勾选|运行|"
                    r"\b(?:click|press|open|close|bold|center|select|save|toggle|run|check|uncheck|enable|disable|turn on|turn off)\b|"
                    r"クリック|押し|開い|閉じ|保存|選択", re.I)
_HANDOFF = re.compile(r"在后台|交给后台|转[到去]后台|后台帮我|\bin the background\b|バックグラウンドで", re.I)
_TAKEOVER = re.compile(r"我自己来|我来[吧做点操作]|(?:剩下|后面|接下来|居中).{0,6}我来|我接手|"
                       r"\b(?:i['’]?ll take over|let me (?:do it|take over)|i['’]?ll do (?:it|the rest) myself)\b|"
                       r"自分でや|私がや|引き継ぎます", re.I)


def takes_over(text):
    return bool(_TAKEOVER.search(outside(text)))


def background_request(text):
    return bool(_HANDOFF.search(outside(text)) and not read_only(text) and not takes_over(text))


def permits(text):
    goal = outside(text)
    return bool(goal and not read_only(text) and not takes_over(text) and
                (_POSITIVE.search(goal) or _RISK.search(goal) or background_request(text)))


def title_transfer(goal):
    """Recognize the two-window request even when its direction or destination is unsafe."""
    words = outside(goal)
    return bool(re.search(r"左|\bleft\b", words, re.I) and re.search(r"右|\bright\b", words, re.I)
                and re.search(r"标题|タイトル|\btitle\b", words, re.I)
                and re.search(r"填入|写入|复制|抄|填到|填进|输入|移入|転記|入力|コピー|"
                              r"\b(?:copy|type|write|fill|put|insert|paste)\b", words, re.I))


def copies_title(goal):
    """Only an explicitly unsent draft, with the source title before the destination."""
    if not title_transfer(goal) or not forbids_send(goal) or not draft_name(goal):
        return False
    words = outside(goal)
    title = re.search(r"(?:左|\bleft\b)[^左右,，。]{0,32}(?:标题|タイトル|\btitle\b)|"
                      r"\btitle\s+(?:of|from)\s+(?:the\s+)?left\b", words, re.I)
    target = re.search(r"右|\bright\b", words, re.I)
    return bool(title and target and title.end() <= target.start())


def check_intent(command, goal, granted=False):
    """granted: the router said act, so no verb in goal is needed; every prohibition in it still holds."""
    if not (granted or permits(goal)) or background_request(goal) or granted and (takes_over(goal) or forbids_action(goal)):
        raise Refused("read_only")
    if title_transfer(goal) and not copies_title(goal):
        raise Refused("source")
    named_request = click_words(goal)
    op = command.op
    if op in ("insert", "fill") and not granted and not _WRITE.search(_ENTER_KEY.sub(" ", outside(goal))) and \
            not copies_title(goal):
        raise Refused("read_only")
    goal = outside(goal)
    if op in ("click", "right", "double") and forbids_save(goal):
        # The only exception is an explicitly named navigation button, bound by AX.
        label = canonical(command.args[-1])
        if op != "click" or len(command.args) != 1 or label not in NAVIGATION or label not in canonical(named_request):
            raise Refused("read_only")
    if op in ("click", "right", "double") and (not granted and not _CLICK.search(goal) and not _RISK.search(goal) or
            forbids_send(goal) and heavy(_HEAVY_LABEL, command.args[-1])):
        raise Refused("read_only")
    if op == "key":
        key = command.args[0]
        if key in ("cmd+a", "ctrl+a") and not re.search(r"全选|すべて選択|select all", goal, re.I):
            raise Refused("read_only")
        if (forbids_send(goal) or forbids_save(goal)) and key.endswith("return"):
            raise Refused("read_only")
        if key.endswith("+s") and not needs_save(goal):
            raise Refused("read_only")
    if (op == "drag" or op == "scroll" and not granted) and not re.search(r"滚|拖|翻页|\b(?:drag|scroll)\b|スクロール|ドラッグ", goal, re.I):
        raise Refused("read_only")


def explicit_result(goal):
    match = re.search(r"""(?:显示|看到|出现|shows?|see|表示)\s*[「『“‘"'`]([^」』”’"'`\n]{1,80})[」』”’"'`]""",
                      goal or "", re.I)
    return match[1] if match else None


def canonical(s):
    return "".join(unicodedata.normalize("NFKC", s).casefold().split())


def readings(text):
    """Spaces as one (the helpers write line breaks as `\\n`), kept and removed between CJK; each without access keys
    (`&&` a literal `&`, read as a space), and with `&` as a space."""
    spaced = re.sub(r"(?:\\n|\s)+", " ", text)
    return [t for s in (spaced, re.sub(r"(?<=[\u3040-\u9fff]) (?=[\u3040-\u9fff])", "", spaced))
            for t in (_ACCESS_KEY.sub(lambda m: " " if m[0] == "&&" else "", s), re.sub("&&?", " ", s))]


def heavy(pattern, text):
    """The raw text or its width fold, which can glue a symbol onto a word (`Sendⓘ` is `Sendi`)."""
    return any(pattern.search(t) for t in {t for s in (text, unicodedata.normalize("NFKC", text)) for t in readings(s)})


_SHOWN = re.compile(r"\s*(?:(?:button|text|label|message)\s+)?(?:(?:should|will|must|would|shall|may|can)\s+)?(?:(?:be|is|are)\s+)?"
                    r"(?:appears?|shows?|shown|displayed|displays?|visible|pops?\s+up|comes?\s+up)\b|"
                    r"\s*(?:按钮|字样|提示)?(?:应该|应当|会|就|要|将|也)*(?:出现|显示|弹出)", re.I)


def quoted_values(goal):
    """Each quote right after an edit verb, and each quote joined to such a value by a conjunction in the same sentence.
    A quoted field a value goes into keeps the chain; a quote joined to that field is another field, unless it goes into
    one itself."""
    values, bound, field, at = [], False, False, 0
    for match in _LITERAL.finditer(goal):
        gap, at = goal[at:match.start()], match.end()
        if bound and re.search(r"\b(?:into|in)\s+(?:the\s+)?$", gap, re.I):
            field = True
            continue
        # A joined quote the request expects to see ("Save" should appear) is a result, not a value.
        bound = bool(re.search(r"(?:改成|改为|替换(?:为|成)|输入|填入|填写|写入|插入|置換|入力|\b(?:type|enter|write|insert|with))\s*$",
                               gap, re.I) or bound and re.fullmatch(r"[^。.!?！？;；\n]*?(?:,|、|\band|和|以及|及|と)\s*", gap, re.I)
                     and (not field or re.match(r"\s*(?:into|in)\b", goal[at:], re.I)) and not _SHOWN.match(goal[at:]))
        field = False
        if bound and len(match[0]) > 2:
            values.append(match[0][1:-1])
    return tuple(values)


def literal(text, goal):
    """Compare a dictated literal with independently transcribed spelling. Disagreement needs review."""
    quoted = quoted_values(goal)
    if quoted:
        return text in quoted
    if text and text in goal and not re.fullmatch("[a-zA-Z0-9-]+", text):
        return True
    if re.search(r"大写|大文字|\buppercase\b", goal, re.I) and text.upper() != text:
        return False
    if re.search(r"小写|小文字|\blowercase\b", goal, re.I) and text.lower() != text:
        return False
    parts = {"hyphen": "-", "dash": "-", "短横线": "-", "减号": "-", "横杠": "-", "space": " ", "空格": " "}
    for number, word in enumerate("zero one two three four five six seven eight nine".split()):
        parts[word] = parts["零一二三四五六七八九"[number]] = str(number)
    normalized = unicodedata.normalize("NFKC", goal).casefold()
    normalized = re.sub(r"\b[a-z]+\b|短横线|减号|横杠|空格|[零一二三四五六七八九]",
                        lambda m: parts.get(m[0], m[0]), normalized)
    normalized = re.sub(r"(?:\s*[,、]\s*|\s*-\s*)", lambda m: "-" if "-" in m[0] else "", normalized)
    normalized = re.sub(r"(?<=\d)\s+(?=\d)", "", normalized)
    s = canonical(text)
    return bool(re.fullmatch("[a-z0-9-]+", s)) and re.search(
        rf"(?<![a-z0-9-]){re.escape(s)}(?![a-z0-9-])", normalized) is not None


def _local(frame, x, y):
    transform = projection(frame, x, y, input_point=True)
    if not transform:
        raise Refused("outside_target")
    ox, oy, sx, sy = transform
    x, y = ox + x * sx, oy + y * sy
    focus = frame.get("focus") or frame["bounds"]
    if not contains(focus, x, y):
        raise Refused("outside_target")
    return x - focus["x"], y - focus["y"]


@dataclass(frozen=True)
class Control:
    id: str
    role: str
    rect: dict
    label: str
    value: str
    enabled: bool
    pressable: bool
    description: str = ""


_PARSED = {}  # id(view) -> (view, its tree, its elements, its controls) of the views parsed last


def controls(view):
    """Use only full, redacted native observations. Line numbers are scoped to their own snapshot."""
    entry = _PARSED.get(id(view))
    if entry and entry[0] is view and entry[1] is view["tree"] and entry[2] is view["elements"]:
        return entry[3]
    lines = {m[1]: m[2] for line in view["tree"].split("\n") if (m := _LINE.match(line))}
    parsed = []
    for e in view["elements"]:
        key = e["element_id"]
        label, description, value = fields(lines.get(key, ""), role_words(e["role"]))
        parsed.append(Control(key, e["role"], e.get("bounds"), label, value,
                              e.get("enabled", True), "AXPress" in e.get("actions", []), description))
    parsed = tuple(parsed)
    if len(_PARSED) >= 8:
        _PARSED.clear()
    _PARSED[id(view)] = (view, view["tree"], view["elements"], parsed)
    return parsed


def focused_field(view):
    """The focused control when it is a text field, text area or combo box; None otherwise."""
    return next((c for c in controls(view) if c.id == view.get("focused") and c.role in _FIELDS), None)


def role_words(role):
    return re.sub(r"(?<!^)([A-Z])", r" \1", role.removeprefix("AX")).lower()


_ROLE_NAMES = {role_words(role): role for role in _ROLES}


def fields(line, role):
    """A row's label, description and value; `role` is the words its line starts with."""
    line = _STATE.sub("", line)
    line, _, description = line.partition(", Description: ")
    value = _VALUE.search(line)
    head = line[:value.start()] if value else line
    label = head.removeprefix(role + " ") if head != role else ""
    return label, description, value[1] if value else ""


def says(c):
    return c.label, c.description, c.value


@dataclass(frozen=True)
class Family:
    """The numbered rows in order; a row's subtree is `order[start:end]`."""
    order: list
    parent: dict
    start: dict
    end: dict
    says: dict
    entries: dict
    cut: list  # the rows that may hold a field the helpers cut
    roles: dict  # each row's role, from its entry or its first words; None when they name no role
    said: list  # what every row says, joined in row order with a space and with nothing


def family(view):
    """Rows split on `\\n` only, as the helpers write them; a row's parent is the nearest earlier row with fewer tabs."""
    entries = {e["element_id"]: e for e in view["elements"]}
    tree, stack = Family([], {}, {}, {}, {}, entries, [], {}, []), []
    for line in view["tree"].split("\n"):
        if not (m := _ROW.match(line)):
            continue
        depth, key, text = len(m[1]), m[2], m[3]
        while stack and stack[-1][0] >= depth:
            tree.end[stack.pop()[1]] = len(tree.order)
        tree.parent[key] = stack[-1][1] if stack else None
        tree.start[key] = len(tree.order)
        stack.append((depth, key))
        tree.order.append(key)
        if key in entries:
            heads, tree.roles[key] = [role_words(entries[key]["role"])], entries[key]["role"]
        else:
            heads = sorted((w for w in _ROLE_NAMES if text.startswith(w) and text[len(w):len(w) + 1] in ("", " ", ",")),
                           key=len, reverse=True)
            tree.roles[key] = _ROLE_NAMES[heads[0]] if heads else None
        # A role the words do not name: the text with and without its first one to three words.
        heads = heads or ["", *(text[:p.start()] for p, _ in zip(re.finditer(r"(?<=[^ ,])(?=[ ,]|$)", text), range(3)))]
        tree.says[key] = tuple(s for words in heads for s in fields(text, words))
        if any(cut(text.removeprefix(words).removeprefix(" ")) for words in heads):
            tree.cut.append(key)
    for _, key in stack:
        tree.end[key] = len(tree.order)
    texts = [s for key in tree.order for s in tree.says[key]]
    tree.said.extend((" ".join(texts), "".join(texts)))
    return tree


def cut(text):
    """A row's text after its role and one space may hold a cut field in some reading: a marker inside a cut field is
    text. The helpers cut a label or description at 256 scalars and a value at 512, then write a line break as `\\n`."""
    text = _STATE.sub("", text)
    marks = list(_MARK.finditer(text))
    starts = [(0, 256), *((m.end(), 256 if m[1] == "Description" else 512) for m in marks)]
    ends = [*(m.start() for m in marks), len(text)]
    # A span with n escapes came from its length less n up to its length in scalars.
    return any(end - start - text.count("\\n", start, end) <= limit <= end - start for start, limit in starts for end in ends) \
        or any(end - start >= limit for (start, limit), end in zip(starts, ends))


def button_like(tree, key):
    """A row or cell takes a click or a drop as a whole, with or without a press action."""
    return "AXPress" in tree.entries.get(key, {}).get("actions", []) or tree.roles[key] in _PRESSED | _ROWS


def lineage(tree, key):
    """The row and its ancestors below the top row; a dialog inside it can be a window row too."""
    rows = [key]
    while (up := tree.parent[rows[-1]]) is not None and tree.parent[up] is not None:
        rows.append(up)
    return rows


def kin(tree, a, b):
    """One row is the other or inside its subtree."""
    return tree.start[a] <= tree.start[b] < tree.end[a] or tree.start[b] <= tree.start[a] < tree.end[b]


def decides(tree, c, names=()):
    """What every row of its own subtree and of each button-like ancestor says, the rows of each such subtree joined in
    row order with a space and with nothing, what its ancestors below the window say, and the model's labels."""
    rows = lineage(tree, c.id)
    tops = [c.id, *(key for key in rows[1:] if button_like(tree, key))]
    joined = []
    for top in tops:
        inside = [s for key in tree.order[tree.start[top]:tree.end[top]] for s in tree.says[key]]
        joined += [" ".join(s for s in inside if s), "".join(inside)]
    return [*inside, *joined, *(s for key in rows[1:] for s in tree.says[key]), *names]


def named(view, title):
    return _named(controls(view), title)


def _named(items, title):
    name = canonical(title)
    return [c for c in items if name and (c.role in _PRESS or c.pressable) and canonical(c.label) == name]


_CLICK_NAME = r"(?:(?<![a-z])(?:click|press|tap)\s+(?:on\s+)?(?:the\s+)?|点(?:击)?|按(?:下)?)(?:一下)?\s*[「『“‘\"'\x60]?"
_HALT = re.compile(_CLICK_NAME + r"(?:cancel|stop|取消|停止|キャンセル|ストップ)(?![a-z])|"
                   r"(?:キャンセル|ストップ)[」』”’\"'\x60]?\s*を\s*(?:クリック|押)", re.I)
# A button titled wholly in one language answers a click on its name in another, said as the whole name.
_SAME_NAME = (("cancel", "取消", "キャンセル"), ("stop", "停止", "ストップ"))
_WHOLE_NAME = r"[」』”’\"'\x60]?(?=\s*(?:$|[^\w\s]|(?:button|and|then|for|please|now)\b|按钮|键|ボタン|を))"


def clicks_other(label, request):
    """The request clicks a name this label is not: one that only starts it (Cancel is not Cancel Meeting, 取消 not
    取消会议), or a Cancel or Stop, which grants only the controls it clicks by name. Access keys and trailing marks
    (Save…) are no part of a name."""
    label = re.sub(r"[\W_]+$", "", _ACCESS_KEY.sub(lambda m: " " if m[0] == "&&" else "", label)).strip()

    def clicked(name, end=None):
        part = r"\s*".join(map(re.escape, name.split()))
        end = end or (r"(?![A-Za-z0-9_])" if name[-1:].isascii() else "")
        return bool(name) and bool(re.search(_CLICK_NAME + part + end + "|" + part + r"[」』”’\"'\x60]?\s*を\s*(?:クリック|押)",
                                             request, re.I))
    if _HALT.search(request):
        same = next((g for g in _SAME_NAME if label.casefold() in g), ())
        return not clicked(label) and not any(clicked(name, _WHOLE_NAME) for name in same if name != label.casefold())
    if canonical(label) in canonical(request):
        return False
    # Ends of words, and between CJK characters after the second; a Japanese verb ending (承諾する) is the same name.
    return any(clicked(label[:cut.start()]) for cut in re.finditer(
        r"(?<=[^\W_])(?=[\W_])|(?<=[\u3040-\u9fff]{2})(?=[\u3040-\u9fff])", label)
        if not re.fullmatch(r"(?:する|します)", label[cut.start():]))


def peak_target(view, frame, goal, bars):
    """Bind a single measured plot to its visible native title, never to later button text."""
    if not bars or view.get("truncated"):
        raise Refused("chart_uncertain")
    chart, peak = bars
    if not contains(dict(x=0, y=0, width=frame["width"], height=frame["height"]), **chart) or \
            not contains(chart, **peak) or peak["width"] > chart["width"] / 3 or peak["height"] < chart["height"] * .85:
        raise Refused("chart_uncertain")
    x, y = _local(frame, chart["x"], chart["y"])
    right, bottom = _local(frame, chart["x"] + chart["width"] - .25, chart["y"] + chart["height"] - .25)
    captions = []
    for item in controls(view):
        if item.role not in ("AXStaticText", "AXHeading") or not item.rect:
            continue
        title = re.split(r"\s*[/／|:：]\s*", item.value or item.label, maxsplit=1)[0].strip()
        header = item.rect
        if len(title) >= 2 and not title.isdecimal() and canonical(title) in canonical(goal) and \
                header["x"] <= right and x < header["x"] + header["width"] and \
                0 <= y - header["y"] <= 6 * header["height"]:
            captions.append(header)
    if len(captions) != 1:
        raise Refused("chart_uncertain")
    header = captions[0]
    guard = dict(x=min(header["x"], x), y=header["y"], to_x=right, to_y=bottom)
    return (peak["x"] + peak["width"] / 2, peak["y"] + peak["height"] / 2), guard


def mentioned(view, goal, lines=False):
    """A local name from the request, a whole label (or with lines, one of its lines), may correct a loose explanation,
    never break a tie."""
    query = canonical(goal or "")
    # One scrolled out of view, without bounds, is still named.
    return [c for c in controls(view) if c.role in _PRESSED | _ROWS and
            any(name and name in query for name in map(canonical, [c.label, c.label.replace("\\n", " "), *(
                re.split(r"\\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]", c.label) if lines else ())]))]


def visible(view, expected):
    """Do not match a substring, a button title, the input itself or a change to an unrelated node."""
    return any(c.role == "AXStaticText" and (c.value.strip() == expected or
               not c.value and c.label.strip() == expected) for c in controls(view))


def shows(view, text):
    """A static text or heading shows `text`, alone, as whole words of a longer line or, with CJK, inside one; never a
    button title, and never a few words after a negation in its own clause or followed by one (完了していません, 完成不了)."""
    words = r"\s+".join(map(re.escape, text.split()))
    found = re.compile(words if re.search(r"[\u3040-\u9fff]", text) else r"(?<!\w)" + words + r"(?!\w)", re.I)
    negated = re.compile(r"(?:(?<!\w)(?:not|no|never)|n['’]t)(?:\W+\w+){0,2}\W*$|[未不没].{0,3}$", re.I)
    negated_after = re.compile(r"[\u3041-\u309f]{0,4}?(?:ない|ません|なかった|ず(?!み))|不了|失败")
    clause = r"[.,;:!?。，、；：！？—]|\s[–-]\s"
    return any(c.role in ("AXStaticText", "AXHeading") and
               any(not negated.search(re.split(clause, line[:m.start()])[-1]) and
                   not negated_after.match(re.split(clause, line[m.end():])[0])
                   for m in found.finditer(line))
               for c in controls(view) for line in (c.value or c.label,))


@dataclass(frozen=True)
class Action:
    params: dict
    rect: dict | None
    title: str = ""
    already: bool = False
    review: bool = False
    toggle: tuple | None = None
    switch: bool | None = None


# The helpers describe native controls with their own localized accessibility titles.
FORMATS = {
    "bold": ("bold", "boldface", "加粗", "粗体", "太字"),
    "italic": ("italic", "italics", "斜体", "イタリック"),
    "underline": ("underline", "下划线", "下線"),
    "center": ("align center", "center align", "center", "居中", "居中对齐", "中央揃え", "中央寄せ"),
    "left": ("align left", "left align", "左对齐", "靠左", "左揃え"),
    "right": ("align right", "right align", "右对齐", "靠右", "右揃え"),
}


def formatting(label):
    return next((kind for kind, names in FORMATS.items() if label.casefold() in names), None)


def format_at(name, text):
    """Where the FORMATS name is in text, counted in characters of canonical(text); None when it is not there.
    An ASCII name matches only as whole words."""
    if name.isascii():
        at = re.search(r"\b" + re.escape(name) + r"\b", text, re.I)
        return len(canonical(text[:at.start()])) if at else None
    at = canonical(text).find(canonical(name))
    return at if at >= 0 else None


def format_requested(kind, goal):
    words = outside(goal)
    return any(format_at(name, words) is not None for name in FORMATS[kind])


def toggled(c):
    if c.value.casefold() in ("true", "1", "on", "yes"):
        return True
    if c.value.casefold() in ("false", "0", "off", "no"):
        return False
    return None


def switch_verified(action, after):
    matches = named(after, action.title)
    return len(matches) == 1 and matches[0].rect == action.rect and toggled(matches[0]) == action.switch


_OFF = re.compile(r"取消|关闭|关掉|去掉|停用|禁用|解除|移除|去除|[设调切改](?:成|为|到)关|オフ|"
                  r"\b(?:remove|unbold|turn off|uncheck|disabled?|switch off)\b", re.I)


def desired_state(kind, goal):
    """On unless the clause naming the style asks it off; with no such clause, unless the request does. The state a
    condition tests (if it is disabled) asks nothing."""
    clauses = re.split(r",|，|;|；|、|\band\b|并|然后", _CONDITION.sub(" ", outside(goal)), flags=re.I)
    named = [s for s in clauses if any(format_at(name, s) is not None for name in FORMATS.get(kind, ()))]
    return not any(_OFF.search(s) for s in named or clauses)


_ON = re.compile(r"打开|开启|启用|勾选|オン|\b(?:turn on|switch on|enabled?|check|on)\b", re.I)
_CLICK_WORDS = re.compile(r"点|按|クリック|押|\b(?:click|press|tap)\b", re.I)
# The state a condition tests (if it is off, 如果开着, 关闭的话, オフなら) and its subject.
_CONDITION = re.compile(
    r"\b(?:if|when|whenever)\b(?P<who>[^,，;；.。]{0,40}?)(?:\s+(?:is|are|was)(?P<neg>\s+not|n['’]t)?|['’]s)\s+"
    r"(?P<adv>(?:(?:not|already|currently|still|now)\s+)*)(?P<en>off|on|disabled|enabled)\b|"
    r"(?:如果|要是|假如|若是?)(?P<zh>[^，,；;。]{0,20}?)(?:是|处于|已经|已|还|现在)*(?P<zneg>没有?|未)?"
    r"(?P<zs>关闭|关着|关掉|关上|禁用|开着|打开|开启|启用)(?:(?:的|着|状态)+(?:的话)?|的话|(?=\s*[就，,]))|"
    r"(?P<zneg2>没有?|未)?(?P<zs2>关闭|关着|关掉|关上|禁用|开着|打开|开启|启用)(?:的|着|状态)*的话|"
    r"(?P<ja>[^、。，,]{0,20}?)(?:が|は)\s*(?P<js>オフ|オン|無効|有効)\s*(?:の場合|なら|だったら|になっていたら)", re.I)
# A state right after if, with no subject and no verb: _CONDITION does not read it, and it is no direction.
_IF_STATE = re.compile(r"\b(?:if|when|whenever)\s+(?:(?:not|already|currently|still|now)\s+)*(?:off|on|disabled|enabled)\b",
                       re.I)
_PRONOUN = re.compile(r"\b(?:it|them|this|that)\b|它|それ|これ", re.I)
# A condition left after the state conditions are read: one this code cannot judge.
_IF = re.compile(r"\b(?:if|when|whenever|unless|otherwise)\b|如果|要是|假如|若|否则|的时候|[开关]着\s*就|なら|たら|場合|なければ",
                 re.I)


def _tested(m):
    """The state a _CONDITION match asks for."""
    if m["en"]:
        return (m["en"].casefold() in ("on", "enabled")) != bool(m["neg"] or "not" in m["adv"].casefold())
    if m["js"]:
        return m["js"] in ("オン", "有効")
    return ((m["zs"] or m["zs2"]) in ("开着", "打开", "开启", "启用")) != bool(m["zneg"] or m["zneg2"])


def _subjects(words):
    """Each _CONDITION match in words with where its subject starts: 关闭的话 takes the words before it in its clause,
    back to the previous condition at most, so a long request is read in one pass."""
    found, last = [], 0
    for m in _CONDITION.finditer(words):
        start = m.start()
        if m["zs2"]:
            seps = [s.end() for s in re.finditer(r"[,，;；。、]", words[last:start])]
            start = last + seps[-1] if seps else last
        found.append((m, start))
        last = m.start()
    return found


def switch_wanted(label, state, goal, role=None, others=()):
    """The state the request asks of this switch, from the clauses naming it, or saying "it" right after one: their own
    off, toggle, on or click, else those of the nearest clause before (after) them that has one ("turn off Wi-Fi and
    Bluetooth"). A condition on this switch's state that does not hold asks for no change. A bare click flips a switch,
    not a radio button, and not under a condition this cannot read. The switch's own name is never an instruction."""
    words = _LITERAL.sub(lambda m: " \x00 " if canonical(m[0][1:-1]) == canonical(label) else " … ", goal or "")
    # Longest name first, so this switch's name inside another's (Wi-Fi in Wi-Fi Calling) is that other switch.
    names = [(label, " \x00 ")] + [(o, " … ") for o in others if canonical(o) != canonical(label)]
    for other, mark in sorted(names, key=lambda n: len(n[0].strip()), reverse=True):
        o = re.escape(other.strip())
        # An ASCII name ends at an ASCII letter or digit, so one written next to CJK text (点Basic, Wi-Fiをオフ) is found.
        if o:
            words = re.sub(r"(?<![A-Za-z0-9_])" + o + r"(?![A-Za-z0-9_])" if other.isascii() else o, mark, words,
                           flags=re.I)
    matched = _subjects(words)
    # Named only as a condition's subject, beside something else named and with no "it" back to it, the switch is asked
    # nothing (If Wi-Fi is off, turn on Bluetooth).
    bare, end = [], 0
    for m, start in matched:
        bare += [words[end:max(start, end)], " "]
        end = max(end, m.end())
    bare = "".join(bare) + words[end:]
    if "\x00" not in bare and "…" in bare and not _PRONOUN.search(bare):
        return state
    conditions, subjects, parts, end = [], [], [], 0
    for i, (m, start) in enumerate(matched):
        who = m["who"] or m["zh"] or m["ja"] or ""
        conditions.append((who, _tested(m)))
        subjects.append(words[start:m.start()] if m["zs2"] else who)
        parts += [words[end:m.start()], f" {who} \x01{i}\x01 "]
        end = m.end()
    words = "".join(parts) + words[end:]
    # A condition this cannot read, where a switch named beside this one may be what it tests or its own state is the
    # word after if (Turn on Wi-Fi if off), judges nothing here.
    left = re.sub(r"\x01\d+\x01", " ", words)
    if "…" in words and _IF.search(left) or _IF_STATE.search(left):
        raise Refused("read_only")
    clauses = re.split(r",|，|;|；|、|\band\b|并|然后", words, flags=re.I)
    own, at_of, marks = [], {}, []
    for i, s in enumerate(clauses):
        # "it" in a clause that names another switch is that one.
        if "\x00" in s or own and own[-1] == i - 1 and _PRONOUN.search(s) and "…" not in s:
            own.append(i)
        marks.append(re.findall(r"\x01(\d+)\x01", s))
        at_of.update((int(k), i) for k in marks[-1])
    # Not named, beside another switch or style that is, this switch is asked nothing (only bold named, Italic clicked).
    if not own and ("…" in words or any(format_at(n, words) is not None for names in FORMATS.values() for n in names)):
        raise Refused("read_only")
    for i, (who, wanted) in enumerate(conditions):
        at = at_of[i]
        alone = len(marks[at]) == 1 and not clauses[at].replace(f"\x01{i}\x01", "").replace(who, "").strip()
        # A condition on anything but this switch (another switch, the page), over this switch's clause, is one this
        # cannot judge (If Wi-Fi is off, turn on Bluetooth; 打开蓝牙，如果 Wi-Fi 关着的话).
        subject = subjects[i].strip()
        # Words before it in its clause (Hey if Wi-Fi is on, 麻烦你如果…) leave the condition alone in it all the same.
        before, _, after = clauses[at].partition(f"\x01{i}\x01")
        lone = len(marks[at]) == 1 and not after.strip() and "\x00" not in before and "…" not in before.replace(who, "")
        if subject and "\x00" not in subject and not _PRONOUN.fullmatch(subject) and \
                (at in own or (alone or lone) and at + 1 in own or at == len(clauses) - 1 and at - 1 in own):
            raise Refused("read_only")
        if wanted != state and ("\x00" in who or (not who.strip() or _PRONOUN.fullmatch(who.strip())) and
                                (at in own or alone and at + 1 in own)):
            return state

    def asked(s):
        s = re.sub(r"\b(?:click|press|tap) on\b", "click", s, flags=re.I)
        # Asked to stay in a state (让 Wi-Fi 开着, 把 Wi-Fi 关着), the switch is asked that state; one asked of a negation,
        # a question or a condition is not.
        keep = re.fullmatch(r"\s*(?:请|帮我)?\s*(?:让|保持|把)\s*\x00\s*(?:一直|继续)?\s*([开关])着\s*(?:吧|就好|就行)?[。！!]?\s*", s)
        if keep:
            return keep[1] == "开"
        # 無効にして, 無効化して, 無効にする said to the switch turn it off; 無効 in a negation (無効にしないで), a question,
        # or with an on in the same clause, and any other 無効 (無効のまま) is not read as a direction.
        if re.search(r"無効", s) and not re.search(r"(?:没有?|未)\s*(?:打开|开启|启用|开|关闭|关掉|关上|关|禁用)|[开关]着", s) and \
                re.fullmatch(r"(?:\s*(?:と|、|,)\s*…)*\s*(?:を|は)?\s*無効\s*(?:化|に)\s*(?:して(?:ください|下さい|ね|よ)?|する|しろ)?[。！!]?\s*",
                             s.partition("\x00")[2]) and "\x00" in s and not re.search(r"有効|オン|[?？]", s) and \
                not s.partition("\x00")[0].strip():
            return False
        # A state said of the switch (没开, 关着) and 無効 are not read as a direction here.
        if re.search(r"(?:没有?|未)\s*(?:打开|开启|启用|开|关闭|关掉|关上|关|禁用)|[开关]着|無効", s):
            raise Refused("read_only")
        if _OFF.search(s) or re.search(r"\boff\b", s, re.I):
            return False
        if re.search(r"切换|\btoggle\b", s, re.I):
            return "toggle"
        if _ON.search(s) or "有効" in s:
            return True
        return "click" if _CLICK_WORDS.search(s) else None
    if any(re.search(r"\b(?:leave|keep)\b", s.partition("\x00")[0], re.I) and
           re.search(r"\b(?:alone|as it is|as is)\b", s.partition("\x00")[2], re.I) or
           re.search(r"\b(?:don['’]?t|do not|never)\s+(?:touch|change)\s+(?:the\s+)?\x00|(?:不要|别)(?:动|碰)\s*\x00|"
                     r"\x00\s*(?:(?:不要|别)(?:动|碰)|(?:保持|维持)?\s*(?:不变|原样|原状))|"
                     r"\x00\s*(?:には|に|は|を)?\s*(?:そのまま|触らないで|触れないで|いじらないで)", s)
           for s in (clauses[i] for i in own)):
        return state
    # This switch in a list left alone (leave Wi-Fi and AirDrop alone), which the clauses split apart.
    listed = re.search(r"\b(?:leave|keep)\s+(?:the\s+)?(?:(?:…|\x00)\s*(?:,|，|、|&|\band\b|\bor\b)\s*(?:the\s+)?)+(?:…|\x00)\s+"
                       r"(?:alone|as it is|as is|as they are)\b", words, re.I)
    if listed and "\x00" in listed[0]:
        return state
    # Everything but this switch, or not this one (Turn off everything except Wi-Fi, Wi-Fiは触らずに): not read here.
    if any(re.search(r"(?:\b(?:except|not)\s+(?:for\s+)?(?:the\s+)?|除了\s*)$", s.partition("\x00")[0], re.I) or
           re.match(r"\s*(?:以外|之外|除外|(?:は|を)?触らず)", s.partition("\x00")[2])
           for s in (clauses[i] for i in own) if "\x00" in s):
        raise Refused("read_only")
    found = [w for w in map(asked, (clauses[i] for i in own) if own else clauses) if w is not None]
    # A condition left unread (a subject too long for _CONDITION) whose clauses ask both ways judges nothing here.
    if own and False in found and True in found and any(re.search(r"\b(?:if|when|whenever)\b|如果|要是|假如|若|なら|たら|場合",
                                                                   re.sub(r"\x01\d+\x01", " ", clauses[i]), re.I) for i in own):
        raise Refused("read_only")
    if own and not found:
        nearest = [k for k in range(own[0] - 1, -1, -1)] + [k for k in range(own[-1] + 1, len(clauses))]
        found = next(([w] for k in nearest if (w := asked(clauses[k])) is not None), [])
    for w in (False, "toggle", True):
        if w in found:
            return not state if w == "toggle" else w
    # A click flips a named switch and selects a named radio button; with no direction read, nothing is asked.
    if own and not _IF.search(words) and (role == "AXRadioButton" or "click" in found):
        return True if role == "AXRadioButton" else not state
    raise Refused("read_only")


def format_controls(view, kind):
    return [c for c in controls(view) if c.role in _TOGGLES and formatting(c.label) == kind]


def format_action(view, kind, desired, goal):
    if not format_requested(kind, goal):
        raise Refused("read_only")
    if not view.get("selected_text"):
        raise Refused("focus")
    remove = not desired_state(kind, goal)
    # desired_state does not read 無効 as off: a request saying it turns no style on.
    if desired == remove or not desired and kind in ("left", "right", "center") or not remove and "無効" in outside(goal):
        raise Refused("read_only")
    matches = format_controls(view, kind)
    if not matches:
        raise Refused("not_found")
    if len(matches) != 1 or view.get("truncated"):
        raise Refused("ambiguous")
    target = matches[0]
    if not target.enabled or not target.rect or not target.pressable or toggled(target) is None:
        raise Refused("disabled")
    # A condition is read only on this style's own state, with the style still named outside it; a condition on
    # anything else is not judged here.
    words, held = outside(goal), True
    matched = _subjects(words)
    if matched and not format_requested(kind, _CONDITION.sub(" ", words)):
        raise Refused("read_only")
    for m, start in matched:
        who = words[start:m.start()] if m["zs2"] else m["who"] or m["zh"] or m["ja"] or ""
        if who.strip() and not _PRONOUN.fullmatch(who.strip()) and \
                not any(format_at(name, who) is not None for name in FORMATS[kind]):
            raise Refused("read_only")
        held = held and _tested(m) == toggled(target)
    return Action({"action": "press", "element_id": target.id}, target.rect, target.label,
                  already=not held or toggled(target) == desired, toggle=(kind, desired))


def toggle_verified(action, before, after):
    kind, expected = action.toggle
    if not before.get("selected_text") or not same_selection(before, after):
        return False
    matches = format_controls(after, kind)
    return len(matches) == 1 and matches[0].rect == action.rect and toggled(matches[0]) == expected


def _button(view, label, point):
    matches = named(view, label)
    if len(matches) > 1 or view.get("truncated") and matches:
        raise Refused("ambiguous")
    if matches:
        c = matches[0]
        if not c.enabled or not c.rect:
            raise Refused("disabled")
        return c
    if point is None:
        raise Refused("not_found")
    # Never substitute a different labelled control under an inaccurate pixel estimate.
    if any(contains(c.rect, *point) and c.role in _PRESS for c in controls(view)):
        raise Refused("not_found")
    return None


def key_review(mods, key):
    return not (mods == [SHORTCUT_MODIFIER] and key in ("a", "s"))


def area(c):
    return c.rect["width"] * c.rect["height"]


def complete(view, tree):
    """No row left out, by the walk or by a list showing only some of its items, cut or shortened by redaction."""
    return not view.get("truncated") and not re.search(r"^\t*… ", view["tree"], re.M) and \
        not _REDACTED.search(view["tree"]) and not tree.cut and \
        not any(int(last) - int(first) + 1 < int(total) for first, last, total in _SHOWING.findall(view["tree"]))


def light(view, tree, c, goal, names=(), press=False):
    """The only way a click, right click, double click or drag runs without a card: positively an ordinary control."""
    texts = decides(tree, c, names)
    return complete(view, tree) and c.role in (_PRESSED if press else _CLICKED) and any(s.strip() for s in says(c)) and \
        (press or area(c) <= 48_000) and not any(heavy(_HEAVY_LABEL, s) for s in texts) and \
        not (any(heavy(_ACK, s) for s in texts) and (heavy(_HEAVY_TEXT, goal) or any(heavy(_HEAVY_TEXT, s) for s in tree.said)))


def sends(tree, texts):
    """Under a request not to send: a heavy action by name, or the acknowledgement of a dialog about one."""
    return any(heavy(_HEAVY_LABEL, s) for s in texts) or \
        any(heavy(_ACK, s) for s in texts) and any(heavy(_HEAVY_TEXT, s) for s in tree.said)


def lands(tree, c, hits):
    """Every control under the point is c, one of its ancestors or inside it."""
    return all(kin(tree, c.id, d.id) for d in hits)


def under(view, tree, point, goal, names=()):
    """The controls under the point, the smallest, and whether a step there is light: one smallest, and only its kin."""
    hits = [c for c in controls(view) if c.rect and contains(c.rect, *point)]
    least = min(map(area, hits), default=None)
    smallest = [c for c in hits if area(c) == least]
    return hits, smallest, len(smallest) == 1 and light(view, tree, smallest[0], goal, names) and \
        lands(tree, smallest[0], hits)


def window_title(view):
    names = [c.label for c in controls(view) if c.role == "AXWindow" and c.label]
    return names[0] if len(names) == 1 else ""


def draft_field(view, goal):
    name = canonical(draft_name(goal) or "")
    aliases = {"草稿", "下書き", "draft"}
    allowed = aliases if name in aliases else {name}
    fields = [c for c in controls(view) if c.role in ("AXTextField", "AXTextArea")]
    candidates = [c for c in fields if canonical(c.label) in allowed]
    if not name or len(candidates) != 1 or view.get("truncated"):
        raise Refused("ambiguous")
    field = candidates[0]
    if not field.enabled or not field.rect or re.search(r"搜索|筛选|検索|\b(?:search|filter)\b", field.label, re.I):
        raise Refused("source")
    return field


def same_selection(before, now):
    return all(before.get(k) == now.get(k) for k in ("selected_text", "selection_start", "selection_length"))


def edit_anchor(view):
    """The editor and selection the user referred to. Keep unrelated timers and selection highlights out of the comparison."""
    return (view["target"], window_title(view), view.get("focused"), focused_field(view), view.get("selected_text"),
            view.get("selection_start"), view.get("selection_length"))


def edit_changes(before, now):
    names = ("target", "title", "focus", "field", "selection", "start", "length")
    return [key for key, a, b in zip(names, edit_anchor(before), edit_anchor(now)) if a != b]


def same_edit(before, now):
    return not edit_changes(before, now)


_CLOCK = re.compile(r"(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d(?:[.,]\d{1,6})?(?: [AP]M)?", re.I)


def same_review(before, after, action):
    """Keep full authority over controls and selection. A distant ticking clock is not a new canvas."""
    return same_edit(before, after) and _same_controls(before, after, action)


def _same_controls(before, after, action):
    """Compare the visible controls independently of the caller's focus checks."""
    if before.get("truncated") or after.get("truncated"):
        return False
    old = {c.id: c for c in controls(before)}
    new = {c.id: c for c in controls(after)}
    if old.keys() != new.keys() or any(old[k] != new[k] for k in old
                                        if old[k].pressable or new[k].pressable or
                                        old[k].role in _FIELDS or new[k].role in _FIELDS):
        return False
    if before["tree"] == after["tree"]:
        return True
    if not action.rect or action.params["action"] not in ("click", "press"):
        return False
    first, second = before["tree"].splitlines(), after["tree"].splitlines()
    if len(first) != len(second):
        return False
    for a, b in zip(first, second):
        if a == b:
            continue
        m, n = _LINE.match(a), _LINE.match(b)
        if not m or not n or m[1] != n[1] or m[1] not in old or m.start(1) != n.start(1):
            return False
        for c in (old[m[1]], new[m[1]]):
            if c.role != "AXStaticText" or c.pressable or c.label or not c.rect or overlaps(action.rect, c.rect) or \
                    not _CLOCK.fullmatch(c.value):
                return False
    return True


def same_page_after_press(before, after, now, pressed, action):
    """A button that disables itself can return focus to its page just after readback.
    Check all three snapshots and the opposite change on the next named button."""
    # The first read can still show the pre-press caret, or briefly the disabled button.
    # Never accept a new editor, selection, user input or a change to the field's value.
    if after.get("focused") == pressed.params["element_id"]:
        if edit_changes(after, now) != ["focus"]:
            return False
    elif not edit_anchor(after)[3] or not same_edit(before, after) or now.get("selection_start") not in (None, 0):
        return False
    inputs = before.get("user_inputs")
    title = window_title(before)
    if inputs is None or not title or title != window_title(after):
        return False
    context = None
    for view, initial in ((before, True), (after, False), (now, False)):
        if view.get("truncated") or view.get("selected_text") or view.get("selection_length") or \
                view.get("user_inputs") != inputs or view["target"] != before["target"]:
            return False
        items = list(controls(view))
        pages = [c for c in items if c.role == "AXWebArea"]
        if len(pages) != 1 or pages[0].pressable or pages[0].id != now.get("focused"):
            return False
        current = pages[0], [c for c in items if c.role in _FIELDS]
        if context and current != context:
            return False
        context = current
        for step, enabled in ((pressed, initial), (action, not initial)):
            candidates = _named(items, step.title)
            if len(candidates) != 1:
                return False
            button = candidates[0]
            if button.role != "AXButton" or button.id != step.params["element_id"] or \
                    button.rect != step.rect or button.enabled != enabled:
                return False
    return _same_controls(after, now, action)


def same_document_after_edit(before, now):
    """AX element numbers are snapshot-local. Rebind only for a verified edit's Save,
    with an exact and unique focused editor in each fresh observation."""
    if not window_title(before) or any(v.get("truncated") or v.get("user_inputs") is None for v in (before, now)):
        return False
    if before["user_inputs"] != now["user_inputs"] or set(edit_changes(before, now)) - {"field", "focus"}:
        return False
    fields = []
    for v in (before, now):
        field = edit_anchor(v)[3]
        if not field or not field.rect or field.role != "AXTextArea" or not field.enabled:
            return False
        # Never use an old element id to send the action.
        peers = [c for c in controls(v) if (c.role, c.label, c.rect) == (field.role, field.label, field.rect)]
        if len(peers) != 1:
            return False
        fields.append((field.role, field.label, field.rect, field.value, field.pressable))
    return fields[0] == fields[1]


VSCODE_APPS = frozenset(("com.microsoft.vscode", "com.microsoft.vscodeinsiders", "code.exe", "code - insiders.exe",
                         "com.vscodium", "vscodium.exe"))
_CODE_EDITORS = VSCODE_APPS | {"com.todesktop.230313mzl4w4u92", "cursor.exe"}  # and Cursor


def projected_editor(view, text):
    """Code editors can auto-pair delimiters and indent even a single multi-character keyboard event.
    Their projected accessibility text is not an editable representation of the document."""
    application = view["target"].get("bundle_id", "").casefold()
    return application in _CODE_EDITORS and \
        any(c in text for c in "\n\r\t{}[]()\"'" + chr(96))


_QUOTED = re.compile(r"「([^」]*)」|“([^”]*)”|\"([^\"]*)\"")
_GENERIC_FIELDS = {"field", "box", "it", "this", "that", "thisfield", "thefield", "该", "这个", "这里", "ここ"}


def named_field(goal, labels=()):
    """Only the name in an explicit field instruction. Neither replacement text nor screen content can select a field;
    a quoted name counts only in field-name position, whole. labels: the canonical labels of the fields in view; an
    unquoted name before "box" keeps the word when that makes one of them (PO Box)."""
    quoted = []

    def unquote(m):
        if re.match(r"\s*(?:field|box|栏|输入框|欄)", goal[m.end():], re.I) or \
                re.search(r"\bfill\s+(?:in\s+)?(?:the\s+)?$", goal[:m.start()], re.I):
            quoted.append("".join(part or "" for part in m.groups()))
            return f"\x00{len(quoted) - 1}\x00"
        return m[0]
    goal = goal or ""
    matches = re.findall(
        r"(?:在|向|往)\s*([^，。；,;\n…]{1,80}?)\s*(?:输入框中?|栏中?|字段中?)?\s*(?:输入|填入|填写|写入)|"
        r"\bfill\s+(?:in\s+)?(?:the\s+)?([^,.;\n…]{1,80}?)\s+(?:(?:field|(box))\s+)?with\b|"
        r"\b(?:type|enter|write)\b.*?\b(?:in|into)\s+(?:the\s+)?(.{1,80}?)\s+(?:field|box)\b|"
        r"(?:^|[、。])\s*([^、。\n…]{1,80}?)\s*(?:欄)?に(?:入力|記入)", outside(_QUOTED.sub(unquote, goal)), re.I)
    names = []
    for zh, fill, box, typed, ja in matches:
        if box and canonical(re.sub(r"\x00(\d+)\x00", lambda p: quoted[int(p[1])], fill) + box) in labels:
            # A quoted name stays whole: "PO" box next to a PO Box field could be either.
            if "\x00" in fill:
                raise Refused("ambiguous")
            fill += box
        for value in (zh, fill, typed, ja):
            name = canonical(re.sub(r"\x00(\d+)\x00", lambda p: quoted[int(p[1])], value))
            if value.strip() and name not in _GENERIC_FIELDS:
                names.append(name)
    if len(names) > 1:
        raise Refused("ambiguous")
    return names[0] if names else None


def resolve(command, frame, view, goal):
    """Point replies can snap to a unique title. Input coordinates are always local to the granted window."""
    op, args = command.op, command.args
    text = args[-1]
    if op == "format":
        return format_action(view, *args, goal)
    if op == "click" and (kind := formatting(text)) and format_requested(kind, goal) and format_controls(view, kind):
        return format_action(view, kind, desired_state(kind, goal), goal)
    if op == "key":
        *mods, key = args[0].split("+")
        if mods in (["cmd"], ["ctrl"]) and key in ("a", "s", "b", "i", "u") and mods[0] != SHORTCUT_MODIFIER:
            raise Refused("unsupported")
        if mods == [SHORTCUT_MODIFIER] and key in ("b", "i", "u"):
            kind = {"b": "bold", "i": "italic", "u": "underline"}[key]
            return format_action(view, kind, desired_state(kind, goal), goal)
        return Action({"action": "key", "key": key, "modifiers": mods}, None, args[0], review=key_review(mods, key))
    if op == "insert":
        focus = focused_field(view)
        if not focus or not focus.enabled:
            raise Refused("focus")
        if not view.get("selected_text") and re.search(r"选区|选中|选段|替换|选择的|selection|selected|replace|選択|置換",
                                                       outside(goal), re.I):
            raise Refused("focus")
        labels = {canonical(c.label) for c in controls(view) if c.role in _FIELDS}
        if (name := named_field(goal, labels)) and canonical(focus.label) != name:
            raise Refused("focus")
        if projected_editor(view, text):
            raise Refused("manual")
        # A typed line break is a Return key press in the same field.
        return Action({"action": "insert_text", "text": text}, focus.rect,
                      review=bool(re.search(r"[\r\n\x03\x0b\x0c\x85\u2028\u2029]", text)) and key_review([], "return"))
    point = _local(frame, *args[:2]) if len(args) > 1 else None
    if op == "fill":
        fields = [c for c in controls(view) if c.role in _FIELDS and c.rect]
        name = named_field(goal, {canonical(c.label) for c in fields})
        if name:
            fields = [field for field in fields if canonical(field.label) == name]
            if len(fields) == 1 and point and not contains(fields[0].rect, *point):
                raise Refused("target_changed")
        elif point:
            fields = [c for c in fields if contains(c.rect, *point)]
        if len(fields) != 1 or view.get("truncated"):
            raise Refused("ambiguous" if fields else "not_found")
        field = fields[0]
        if field.role == "AXTextArea" and projected_editor(view, text):
            raise Refused("manual")
        if field.role == "AXTextArea" and (view.get("selected_text") or field.value):
            raise Refused("focus")
        if not field.enabled:
            raise Refused("disabled")
        return Action({"action": "set_value", "element_id": field.id, "text": text}, field.rect,
                      already=field.value == text)
    if op in ("click", "right", "double"):
        tree = family(view)
        button = _button(view, text, point)
        if button:
            if forbids_send(goal) and sends(tree, decides(tree, button)):
                raise Refused("read_only")
            direct = mentioned(view, goal)
            if direct and button not in direct:
                raise Refused("read_only")
            if clicks_other(button.label, click_words(goal)):
                raise Refused("not_found")
            loose = mentioned(view, goal, lines=True)
            desired = None
            if button.role in _TOGGLES and op == "click":
                state = toggled(button)
                if state is None:
                    raise Refused("ambiguous")
                desired = switch_wanted(button.label, state, goal, button.role,
                                        {c.label for c in controls(view) if c.role in _TOGGLES})
            satisfied = desired is not None and toggled(button) == desired
            review = not light(view, tree, button, goal, (text,), press=op == "click" and button.pressable) or \
                bool(loose) and button not in loose
            if op == "click" and button.pressable:
                return Action({"action": "press", "element_id": button.id}, button.rect, text, satisfied, review,
                              switch=desired)
            box = button.rect
            point = (box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            target, review = button, review or not lands(tree, button, under(view, tree, point, goal)[0])
        else:
            hits, smallest, ok = under(view, tree, point, goal, (text,))
            target = smallest[0] if len(smallest) == 1 else None
            if forbids_send(goal) and sends(tree, [s for c in hits for s in (decides(tree, c) if c is target else says(c))]):
                raise Refused("read_only")
            direct = {c.id for c in mentioned(view, goal)}
            if direct and not any(c.id in direct for c in hits):
                raise Refused("read_only")
            if _HALT.search(click_words(goal)) and all(clicks_other(s, click_words(goal)) for c in hits for s in says(c)):
                raise Refused("not_found")
            loose = {c.id for c in mentioned(view, goal, lines=True)}
            box, review = None, not ok or bool(loose) and not any(c.id in loose for c in hits)
        # Both helpers send a double click as two clicks without a look between them.
        review = review or op == "double" and any(button_like(tree, key) for key in lineage(tree, target.id))
        action = {"click": "click", "double": "double_click", "right": "right_click"}[op]
        x, y = point
        return Action({"action": action, "x": x, "y": y}, box or spot(x, y), text,
                      already=bool(button and satisfied), review=review, switch=desired if button else None)
    x, y = point
    if op == "scroll":
        return Action({"action": "scroll", "x": x, "y": y, "delta_y": args[2]}, spot(x, y))
    if op == "drag":
        to_x, to_y = _local(frame, *args[2:])
        tree = family(view)
        return Action({"action": "drag", "x": x, "y": y, "to_x": to_x, "to_y": to_y}, spot(to_x, to_y),
                      review=not (under(view, tree, (x, y), goal)[2] and under(view, tree, (to_x, to_y), goal)[2]) or
                      heavy(_HEAVY_TEXT, goal))
    raise Refused("unsupported")


def insertion_verified(before, after, text):
    """An editor can rebuild its accessibility view, including the line IDs, during insertion."""
    old, new = focused_field(before), focused_field(after)
    selected = before.get("selected_text")
    if not old or not new or old.role != new.role or old.label != new.label or after.get("selected_text"):
        return False
    if not selected:
        return not old.value and new.value == text.replace("\n", "\\n")
    selected = selected.replace("\n", "\\n")
    if old.value.count(selected) != 1 or old.value == new.value:
        return False
    return old.value.replace(selected, text.replace("\n", "\\n")) == new.value


def spot(x, y):
    return {"x": max(0, x - 8), "y": max(0, y - 8), "width": 16, "height": 16}


class Desktop:
    """A single turn's native lease. Neither the engine nor a prompt may supply a pid or a snapshot id."""

    def __init__(self, controller, frame, current, *, read_only=False, journal=None):
        self.journal = journal
        self.read_only = read_only
        self.controller, self.current = controller, current
        self.key = SessionKey("character", "live-" + secrets.token_hex(10), None)
        self.target = {k: frame[k] for k in ("pid", "window_id")}
        self.bounds = frame.get("focus") or frame["bounds"]
        self.view = None
        self.entered = False

    def acquire(self):
        if not self.target["pid"] or self.controller is None or self.controller.busy():
            raise Refused("unavailable")
        self._session = self.controller.tools.session(self.key)
        self._session.__enter__()
        self.entered = True
        self.observe()

    def close(self):
        if self.entered:
            self._session.__exit__(None, None, None)
            self.entered = False

    def cancel(self):
        if self.entered:
            self.controller.tools.desktop.release(self.key.run_id, "user_spoke")

    def _call(self, method, **params):
        if not self.current():
            raise Refused("interrupted")
        tools = self.controller.tools
        tools.verdict(self.key.run_id, method, tools.policy.desktop(method))
        started = time.monotonic()
        result = tools.desktop.computer_call(self.key, method, params, timeout=5, is_current=self.current)
        if self.journal:
            if method == "desktop_observe":
                self.journal.elapsed("native_observe", started)
            self.journal.native(result)
        if result.get("error"):
            raise Refused(result["error"]["code"], False if result["error"].get("dispatched") is False else None)
        if result.get("user_acted"):
            if method == "desktop_act" and result.get("action_id"):
                self.view = None
                return result
            raise Refused("user_paused", False if result.get("dispatched") is False else None)
        if not self.current():
            raise Refused("interrupted")
        if method == "desktop_act" and result.get("action_id") and result.get("readback_pending"):
            self.view = None
            return result
        if result.get("mode") != "full" or not result.get("snapshot_id"):
            raise Refused("stale_snapshot")
        target = result["target"]
        if target["bounds"] != self.bounds or any(target[k] != v for k, v in self.target.items()):
            raise Refused("target_changed")
        if self.view:
            if target != self.view["target"]:
                raise Refused("target_changed")
            if result.get("user_inputs") != self.view.get("user_inputs") and not self.read_only:
                raise Refused("user_paused")
        self.view = result
        return result

    def observe(self):
        return self._call("desktop_observe", target=self.target, fresh=True, streaming=True,
                          watch_input=True, include_text=True)

    def perform(self, action):
        if self.read_only:
            raise Refused("read_only")
        if not plugins.on("computer_use"):
            raise Refused("computer_use_off")
        if self.view.get("user_inputs") is None:
            raise Refused("input_monitor_unavailable")
        return self._call("desktop_act", snapshot_id=self.view["snapshot_id"], **action.params)
