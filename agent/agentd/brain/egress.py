"""What is hidden in the text of the screen, once as it comes in from the shell and again before it goes to a model."""
import base64
import binascii
import hashlib
import hmac
import itertools
import json
import bisect
import operator
import re
import secrets
import threading
import unicodedata


_PASSWORD = r"pass(?:word|wd|code|phrase)"
_SECRET_WORD = r"client[_-]?secret|secret key|secret|private[ _-]?key|access[ _-]?key|api[ _-]?key"
_SECRET_NAME = (rf"(?i:(?:{_SECRET_WORD})"
                rf"(?:(?:[_-]|(?-i:(?<=[a-z0-9])(?=[A-Z])))"
                rf"(?!(?:{_SECRET_WORD})(?-i:(?![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z])))"
                r"(?-i:[A-Z]+[a-z0-9]*|[a-z0-9]+))*+|"
                rf"access[_-]?token|refresh[_-]?token|token|{_PASSWORD}|authorization)")
_NAME_END = rf"{_PASSWORD}|secret|token|key|authorization"
_NAME_START = r"(?:(?<![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z]))"
_NAMED = r"(?:(?<![A-Za-z0-9])[\"']?|(?<=[a-z0-9])(?=[A-Z]))"
_SPACE = r"[ \t\u00a0\u2000-\u200a\u202f\u3000]"
_SEP = rf"(?:[\"']{_SPACE}*:{_SPACE}*\r?\n{_SPACE}*(?=[\"'])|[\"']?{_SPACE}*[:=]{_SPACE}*)"
_LINE_NAME = (r"(?<![A-Za-z0-9_])(?!gh[pousr]_|github_pat_)[A-Za-z0-9_]+"
              rf"(?i:{_PASSWORD}|secret|token|access[_-]?key|api[_-]?key|private[_-]?key|authorization)")
_GLUED = rf"{_LINE_NAME}[\"']?{_SPACE}*[:=]{_SPACE}*"
_QUOTED = r"\"(?:\\[\s\S]|[^\"\\])*(?:\"|\\?\Z)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?\Z)"
_VALUE = (rf"(?:[^\s,;，；。、\"'<>}}]|>(?=[^\s,;，；。、\"'}}])|<(?![^<>\r\n]*>(?:(?![^\s,;，；。、\"'}}])|"
          rf"[A-Za-z0-9_-]*(?i:{_NAME_END})[\"']?{_SPACE}*[:=])))"
          r"(?:[^\s,;，；。、\"'}]|；(?![A-Za-z0-9_-]+[:=])(?=[\x21-\x7e])(?![,;\"'}]))*"
          rf"(?:(?<=[:=：＝]){_SPACE}*(?:{_QUOTED}))?")
_GAP = rf"(?:{_SPACE}|[\r\n\u2028\u2029])+"
_NO_SCHEME = rf"(?!(?i:bearer|basic){_GAP}[^\s,;\"'<>])(?!\[已遮蔽:密钥\])"
_KEY = re.compile(
    rf"(?P<authz>(?:{_NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization){_SEP})"
    rf"{_NO_SCHEME}(?:[A-Za-z]+[ \t]*\r?\n[ \t]+)?{_VALUE}"
    rf"(?:[ \t]+(?:{_QUOTED}|[^ \t\r\n\"'])(?:(?<=[=:])(?:{_QUOTED})|[^ \t\r\n])*)*[ \t]*|"
    rf"(?P<named>{_NAMED}{_SECRET_NAME}{_SEP}|{_GLUED})"
    r"(?:(?P<quote>[\"'])(?P<quoted>(?:\\[\s\S]|(?!(?P=quote))[^\\])*)(?:(?P<close>(?P=quote))|\\?\Z)|"
    rf"(?P<scheme>(?i:bearer|basic){_GAP})(?P<credential>[^\s,;\"'<>]+)|{_NO_SCHEME}{_VALUE})|"
    # A scheme word counts only before a credential-shaped value, so prose keeps it.
    rf"(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))(?:(?P<basic>(?i:basic){_GAP})(?P<b64>[A-Za-z0-9+/]{{4,}}={{0,2}})"
    r"(?![^\s,;\"'<>)\]}.\-\x80-\U0010ffff])|"
    rf"(?P<bearer>(?i:bearer){_GAP})(?=[A-Za-z0-9._~+/_-]*?(?:[0-9]|[._~+/_-][A-Za-z0-9]))[A-Za-z0-9._~+/_-]+=*"
    r"(?![^\s,;\"'<>)\]}\x80-\U0010ffff]))|"
    r"(?<![A-Za-z0-9_])(?:sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{20,}|"
    r"(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+|"
    r"AKIA[A-Z0-9]{16}(?![A-Za-z0-9])|xox[abprs]-[A-Za-z0-9-]+|AGE-SECRET-KEY-1[0-9A-Z]+|"
    r"eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"
)
# A long option whose whole name names a secret: not --password-file, whose argument only leads to one.
_OPTION = (rf"--(?!no-)(?=[A-Za-z0-9_-]*{_SECRET_NAME}(?![A-Za-z0-9_-]))"
           rf"[A-Za-z0-9_-]*(?i:{_NAME_END})(?![A-Za-z0-9_-])")
_QUOTE = r"\\*[\"']"
_GLUED_OPTION = rf"--?[A-Za-z0-9_-]*{_SECRET_NAME}="
# The argument after such an option, or what follows the = in an argument that quotes hold whole. Quotes hold it with the
# quoted pieces it goes on in ('"'"'), to the end of its line at the latest: one cut before its closing quote would take the
# text up to the next apostrophe. A quote with a space or the end of a command behind it closes a text that ends in the option.
# Without quotes it is one word, and none that begins in Chinese or Japanese: that is a sentence.
_ARGUMENT = re.compile(
    rf"(?<![^\s(\[{{,;|&=`])(?:(?P<named>{_QUOTE})?{_OPTION}"
    rf"(?:{_SPACE}++|(?P=named)(?:{_SPACE}++|\s*,\s*(?={_QUOTE})))(?!(?:{_QUOTE})?-)|(?={_QUOTE}{_GLUED_OPTION}))"
    rf"(?P<quote>{_QUOTE})?+(?:{_GLUED_OPTION})?+(?!(?P=quote))(?:(?<==)|(?![;&|),\]]*+(?!\S)))(?P<value>(?(quote)"
    r"(?:(?:(?!(?P=quote))(?:\\[^\r\n]|[^\\\r\n]))*(?P=quote)(?:\\'|\"(?:\\[^\r\n]|[^\"\\\r\n])*\"|'[^'\r\n]*')*|[^\r\n]+)|"
    r"(?![=:\u3000-\u9fff\uff00-\uffef]|\$\()(?:[^\s\"'`\\;&|<>()，；。、]|\\+(?:[^\r\n\"'\\]|[\"'](?=\w)))+))")
# a local part holds at most 64 characters; an address right after another is taken with it
_EMAIL = re.compile(r"(?<![A-Za-z0-9._%+-])(?:(?=[A-Za-z0-9._%+-]{1,64}@)[A-Za-z0-9._%+-]+@"
                    r"[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63})+")
# any character an address may hold; the domain rules keep versions (`react@18.2.0`, `vite@v5.2.0`) and mask `deploy@10.0.0.12`
_ATEXT = r"[A-Za-z0-9.!#$%&*+/=?^_`{|}~-]"
_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
_EMAIL_WIDE = re.compile(rf"(?<!{_ATEXT}){_ATEXT}+(?:(?<=[A-Za-z0-9])'{_ATEXT}*)?@(?!v[0-9]+\.[0-9]+(?![0-9A-Za-z]))"
                         rf"(?:(?:{_LABEL}\.)+(?=[A-Za-z]){_LABEL}|"
                         rf"(?=[A-Za-z0-9-]*[A-Za-z])(?:{_LABEL}\.)+{_LABEL}|"
                         r"[0-9]{1,3}(?:\.[0-9]{1,3}){3}(?![0-9A-Za-z-]|\.[0-9]))")
_UUID = r"[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}"
# International and Chinese mobile numbers are found apart, so neither takes the first digits of the other.
_PHONES = tuple(re.compile(
    rf"(?P<uuid>{_UUID})|"
    r"(?P<hex32>(?<![0-9A-Za-z_])[0-9A-Fa-f]{32}(?![0-9A-Za-z_]))|"
    rf"(?:{number})(?:(?:x|ext)[0-9]+)?(?![0-9A-Za-z_])"
) for number in (
    r"(?:\+[0-9](?:(?:[ -]*+\(?|\)[ -]*+)[0-9]){7,14}(?:\.[0-9]+)*|"
    r"(?P<dotted>\+[0-9]{1,3}(?:[ -]*+\([0-9]++\)[ -]*+|[ -]++|\.)[0-9]++(?:\.[0-9]++)++))",
    r"(?:(?<![0-9A-Za-z_+])|(?<=\\[nrt]))(?:86[ -]*)?1[3-9](?:[ ()-]*[0-9]){9}"))
_MOBILE_LINE = re.compile(r"\+(?:86)?1[3-9][0-9]{9}")
_HUNK = re.compile(r"@@ -[0-9]")
# A block cut before its END line is masked to the end of the text.
_PRIVATE_KEY = re.compile(r"-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY((?: BLOCK)?)-----[\s\S]*?"
                          r"(?:-----END \1PRIVATE KEY\2-----|\Z)")
_PUTTY_KEY = re.compile(r"PuTTY-User-Key-File-[0-9]+:[\s\S]*?(?:Private-MAC:[ \t]*[0-9A-Fa-f]*|\Z)")
# whole or as 6-8-4 with one kind of separator; its check digit lets it stand right after a letter
_ID_CARD = re.compile(r"(?<![0-9])[1-9][0-9]{5}([ -]?)[0-9]{8}\1[0-9]{3}[0-9XxＸｘ](?![0-9A-Za-z_])")
_SSN = re.compile(r"(?:(?<![0-9A-Za-z_-])|(?<=\\[nrt]))(?!000|666|9)[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}"
                  r"(?![0-9A-Za-z_-])")
# Phone, card and ID numbers are found with full-width digits, signs, brackets and spaces read as ASCII, one for one.
_HALF_WIDTH = str.maketrans("０１２３４５６７８９＋－（）\u3000", "0123456789+-() ")
_FULL_X = str.maketrans("Ｘｘ", "XX")
_DIGIT_RUN = re.compile(rf"(?P<uuid>{_UUID})|[0-9]+(?:[ -]+[0-9]+)*")
_DIGIT_GROUP = re.compile(r"[0-9]+")
_ID_WEIGHTS = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
KINDS = ("key", "email", "phone", "private_key", "card", "id_card", "ssn")


_DOUBLED = str.maketrans("0123456789", "0246813579")


def _luhn(digits):
    # Every second digit from the right counts doubled, its digits summed.
    return (sum(map(int, digits[-1::-2])) + sum(map(int, digits[-2::-2].translate(_DOUBLED)))) % 10 == 0


def _id_check(value):
    # GB 11643: the 18th character is the weighted sum of the first 17 digits mod 11, mapped through 10X98765432.
    return "10X98765432"[sum(int(d) * w for d, w in zip(value, _ID_WEIGHTS)) % 11] == value[17].upper()


def _card_layout(sizes):
    # Group sizes as card numbers are written: whole, fours with a shorter last group, or 4-6-4 and 4-6-5.
    return len(sizes) == 1 or (all(n == 4 for n in sizes[:-1]) and sizes[-1] <= 4) or sizes in ([4, 6, 4], [4, 6, 5])


def _card_spans(text, phones):
    # 2-6 first, so timestamps and mobiles skip the Luhn check; phones: the characters of the masked phone numbers
    spans = []
    for run in _DIGIT_RUN.finditer(text):
        if run.group("uuid") is not None:
            continue
        groups = [m.span() for m in _DIGIT_GROUP.finditer(text, run.start(), run.end())]
        sizes = [end - start for start, end in groups]
        last = len(groups) - 1
        opens = re.match(r"[0-9+]", text[run.start() - 1:run.start()]) is None
        closes = re.match(r"[A-Za-z_]", text[run.end():run.end() + 1]) is None

        def card(i, j, starts, ends):
            if not (starts and ends and 13 <= sum(sizes[i:j + 1]) <= 19 and text[groups[i][0]] in "23456"):
                return False
            return _luhn(text[groups[i][0]:groups[j][1]].replace(" ", "").replace("-", ""))

        # every stretch, so digits beside a card cannot hide it
        found = [(i, j) for i in range(last + 1) for j in range(i, min(i + 5, last + 1))
                 if _card_layout(sizes[i:j + 1]) and card(i, j, i > 0 or opens, j < last or closes)]
        if card(0, last, opens, closes):
            found.append((0, last))
        covered = [phones[start] for start, _ in groups]
        for i, j in found:
            covered[i:j + 1] = [True] * (j + 1 - i)
        k = 0
        while k <= last:
            if covered[k]:
                k += 1
                continue
            end = k
            while end < last and not covered[end + 1]:
                end += 1
            if (k, end) != (0, last) and card(k, end, opens if k == 0 else text[groups[k][0] - 1] == " ",
                                              closes if end == last else True):
                found.append((k, end))
            k = end + 1
        spans += [(groups[i][0], groups[j][1]) for i, j in found]
    return spans


def _basic_credential(value):
    try:
        return b':' in base64.b64decode(value + '=' * (-len(value) % 4), validate=True)
    except binascii.Error:
        return False


def _hunk_lines(text):
    # Where each line of a unified diff's hunk starts: the lines after an `@@ -` line that open with a sign or a space.
    starts, inside, pos = set(), False, 0
    for line in text.split("\n") if "@@ -" in text else ():
        if _HUNK.match(line):
            inside = True
        elif inside and line[:1] in (" ", "+", "-", "\\"):
            starts.add(pos)
        else:
            inside = False
        pos += len(line) + 1
    return starts


def _query_spans(text):
    spans = []
    for word in re.finditer(r"\S+", text) if "?" in text else ():
        q = word.group().find("?")
        if q >= 0 and "=" in word.group()[q:]:
            spans.append((word.start() + q, word.end()))
    return spans


def _first_pass(text, contacts=True):
    counts = dict.fromkeys(KINDS, 0)

    def private_key(match):
        counts["private_key"] += 1
        return "[已遮蔽:私钥]"

    def checked(kind, label, valid):
        def mask(match):
            if not valid(match.group()):
                return match.group()
            counts[kind] += 1
            return f"[已遮蔽:{label}]"
        return mask

    def key(match):
        quote = match.group('quote') or ''
        if quote:
            if match.group('quoted') == '[已遮蔽:密钥]':
                return match.group()
            counts["key"] += 1
            return match.group('named') + quote + "[已遮蔽:密钥]" + (match.group('close') or '')
        if match.group('credential') == '[已遮蔽:密钥]':
            return match.group()
        if match.group('b64') is not None and not _basic_credential(match.group('b64')):
            return match.group('basic') + _KEY.sub(key, match.group('b64'))
        counts["key"] += 1
        prefix = match.group('authz') or (match.group('named') or '') + (match.group('scheme') or '')
        return prefix + (match.group('basic') or match.group('bearer') or '') + "[已遮蔽:密钥]"

    def emails(text):
        merged = []
        for start, end in sorted(m.span() for pattern in (_EMAIL, _EMAIL_WIDE) for m in pattern.finditer(text)):
            if merged and start < merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], end)
            else:
                merged.append([start, end])
        parts, pos = [], 0
        for start, end in merged:
            parts += [text[pos:start], "[已遮蔽:邮箱]"]
            pos = end
        counts["email"] += len(merged)
        return "".join(parts) + text[pos:]

    def phone(match):
        value = match.group()
        if match.group('uuid') or match.group('hex32'):
            return False
        dotted = match.groupdict().get('dotted')
        if dotted and not 8 <= sum(c.isdigit() for c in dotted) <= 15:
            return False
        # A hunk's `+digits` line is an added line unless it is a Chinese mobile; in a URL's query `+` is a space.
        if value[0] == '+' and re.match(r"[A-Za-z]", match.string[match.start() - 1:match.start()]):
            at = bisect.bisect_right(queries, (match.start(), len(match.string) + 1)) - 1
            if at >= 0 and match.start() < queries[at][1]:
                return False
        return not (match.start() in hunk and value[0] == '+' and value[1:].isdigit()
                    and not _MOBILE_LINE.fullmatch(value)
                    and match.string[match.end():match.end() + 1] in ('', '\n', '\r'))

    def folded_sub(pattern, mask, text):
        parts, pos = [], 0
        for match in pattern.finditer(text.translate(_HALF_WIDTH)):
            if (masked := mask(match)) != match.group():
                parts += [text[pos:match.start()], masked]
                pos = match.end()
        return "".join(parts) + text[pos:]

    def cards_and_phones(text):
        # masked together, so neither takes the other's digits; a stretch holding a card is a card
        folded = text.translate(_HALF_WIDTH)
        phones = [m.span() for pattern in _PHONES for m in pattern.finditer(folded) if phone(m)]
        marked = bytearray(len(text))
        for start, end in phones:
            marked[start:end] = b"\1" * (end - start)
        marks = sorted([(*span, True) for span in _card_spans(folded, marked)] + [(*span, False) for span in phones])
        parts, pos, merged = [], 0, []
        for start, end, card in marks:
            if merged and start < merged[-1][1]:
                merged[-1] = [merged[-1][0], max(merged[-1][1], end), merged[-1][2] or card]
            else:
                merged.append([start, end, card])
        for start, end, card in merged:
            counts["card" if card else "phone"] += 1
            parts += [text[pos:start], "[已遮蔽:银行卡]" if card else "[已遮蔽:电话]"]
            pos = end
        return "".join(parts) + text[pos:]

    if '-----BEGIN ' in text: text = _PRIVATE_KEY.sub(private_key, text)
    if 'PuTTY-User-Key-File-' in text: text = _PUTTY_KEY.sub(private_key, text)
    text = _KEY.sub(key, text)
    if not contacts:
        return text, counts
    # trying every suffix of a long base64 token would be quadratic
    if '@' in text: text = emails(text)
    # Before the phone rule, which would take a run of 11 digits inside a longer number.
    text = folded_sub(_ID_CARD, checked("id_card", "身份证",
                                        lambda value: _id_check(re.sub(r"[ -]", "", value).translate(_FULL_X))), text)
    text = _SSN.sub(checked("ssn", "社会安全号", lambda value: True), text)
    hunk, queries = _hunk_lines(text), _query_spans(text)
    return cards_and_phones(text), counts


# The second pass masks only what the first left in view, so every character the first pass hid stays hidden.
_LABELS = dict(zip(KINDS, ("密钥", "邮箱", "电话", "私钥", "银行卡", "身份证", "社会安全号")))
_MARK = re.compile(r"\[已遮蔽:(?:密钥|邮箱|电话|私钥|银行卡|身份证|社会安全号)\]")
_REPEATED = re.compile(r"(\[已遮蔽:密钥\])\1+")
_NAMED_VALUE = (r"(?:(?P<quote>[\"'])(?P<quoted>(?:\\[\s\S]|(?!(?P=quote))[^\\])*)(?:(?P<close>(?P=quote))|\\?\Z)|"
                rf"(?P<scheme>(?i:bearer|basic){_GAP})(?P<credential>[^\s,;\"'<>]+)|{_NO_SCHEME}{_VALUE})")
_MARK_VALUE = rf"(?P<sep>{_SPACE}*[:=：＝]{_SPACE}*){_NAMED_VALUE}"
_AFTER_KEY = re.compile(rf"\[已遮蔽:密钥\]{_MARK_VALUE}")
_NEXT_VALUE = re.compile(_MARK_VALUE)
_FULL_WIDTH = re.compile(rf"(?P<named>{_NAMED}{_SECRET_NAME}[\"']?{_SPACE}*[：＝]{_SPACE}*){_NAMED_VALUE}")
_AFTER_NAMED = re.compile(rf"(?:{_NAMED}{_SECRET_NAME}{_SEP}|{_GLUED})\[已遮蔽:密钥\][，；。、]"
                          r"(?P<run>(?:\[已遮蔽:(?:密钥|邮箱|电话|私钥|银行卡|身份证|社会安全号)\]|"
                          r"(?!\[已遮蔽:)[^\s,;\"'}\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af])+)")
_PREFIXED = tuple((re.compile(pattern), length, needs) for pattern, length, needs in (
    (r"sk-ant-([A-Za-z0-9_-]*)", 8, "[A-Z] [a-z] [0-9]"), (r"sk-([A-Za-z0-9_-]*)", 20, "[A-Z] [a-z] [0-9]"),
    (r"gh[pousr]_([A-Za-z0-9_]*)", 36, "[A-Z] [a-z] [0-9]"), (r"github_pat_([A-Za-z0-9_]*)", 22, "[A-Z] [a-z] [0-9]"),
    (r"AKIA([A-Z0-9]{16})(?![A-Z0-9])", 16, "[0-9]"), (r"xox[abprs]-([A-Za-z0-9-]*)", 10, "[0-9] [A-Za-z]"),
    (r"AGE-SECRET-KEY-1([0-9A-Z]+)", 1, ""), (r"AIza([A-Za-z0-9_-]*)", 35, ""), (r"xai-([A-Za-z0-9]*)", 20, "[0-9]"),
    (r"glpat-([A-Za-z0-9_-]*(?:\.[0-9a-z]{2}\.[0-9a-z]{9})?)", 20, ""), (r"hf_([A-Za-z0-9]*)", 30, "[A-Z] [a-z]"),
    (r"npm_([A-Za-z0-9]*)", 30, "[A-Z] [a-z]"), (r"(?:gsk_|pplx-)([A-Za-z0-9_-]*)", 20, "[A-Z] [a-z] [0-9]")))
_JWT_HEAD = re.compile(r"eyJ[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*")
_JWT_REST = re.compile(r"\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}")
_URL_PASSWORD = re.compile(r"(?<=[A-Za-z0-9])://[^\x00-\x20\x7f-\U0010ffff\"'#/:<>?@]*:([^\x00-\x20\x7f-\U0010ffff\"'#/<>?]+)@")
_PASSWORD_CHAR = r"(?:(?!\[已遮蔽:)[!#-&(-+\--:=?-|~])"
_PASSWORD_END = rf"(?!{_PASSWORD_CHAR}|[位个個字])"
_PASSWORD_QUOTED = r"\"([ !#-~]{4,})\"|'([ -&(-~]{4,})'"
_PASSWORD_LABEL = (rf"(?:密码|密碼|口令|(?:(?i:api){_SPACE}*)?(?:密钥|密鑰|秘钥|秘鑰|金钥|金鑰)|(?:访问|存取|刷新)?令牌|"
                   rf"パスワード|パスコード|パスフレーズ|暗証番号|(?i:api){_SPACE}*キー|(?:アクセス|リフレッシュ)?トークン)")
_CJK_SECRET = re.compile(
    rf"{_PASSWORD_LABEL}[\"']?{_SPACE}*(?:(?:(?:是|为|為){_SPACE}*)?[:：=＝]{_SPACE}*"
    rf"(?:{_PASSWORD_QUOTED}|[“‘「『]?({_PASSWORD_CHAR}{{4,}}){_PASSWORD_END})|"
    rf"(?:是|为|為){_SPACE}*(?:{_PASSWORD_QUOTED}|[“‘「『]?((?={_PASSWORD_CHAR}*[0-9]){_PASSWORD_CHAR}{{6,}}){_PASSWORD_END}))")
_LINE_BREAK = rf"[\"']?{_SPACE}*[:=：＝]{_SPACE}*(?:\r?\n{_SPACE}*)+"
_LABEL_END = re.compile(rf"[:=：＝]{_SPACE}*\r?\n")
_LINE_TOKEN = r"[^\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000,;\"'}]"
_NEXT_LINE = tuple(re.compile(pattern) for pattern in (
    rf"{_PASSWORD_LABEL}{_LINE_BREAK}(?:{_PASSWORD_QUOTED}|[“‘「『]?({_PASSWORD_CHAR}{{4,}}){_PASSWORD_END})",
    rf"(?:{_NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization){_LINE_BREAK}(?!(?i:bearer|basic){_GAP})"
    r"([A-Za-z][A-Za-z0-9_-]*[ \t]+[^ \t\r\n](?:[^\r\n]*[^ \t\r\n])?)",
    rf"(?:{_NAMED}{_SECRET_NAME}|{_LINE_NAME}){_LINE_BREAK}(?:\"((?=[^\"\r\n]*[0-9])[^\"\r\n]{{4,}})\"|'((?=[^'\r\n]*[0-9])[^'\r\n]{{4,}})'|"
    rf"((?={_LINE_TOKEN}*[0-9]){_LINE_TOKEN}{{4,}}))",
    rf"(?<![^\n]){_SPACE}*(?:-{_SPACE}+)?(?:[A-Za-z0-9_-]+\.)*(?:[\"']?{_SECRET_NAME}|{_LINE_NAME}){_LINE_BREAK}"
    r"(?:\"((?:\\[\s\S]|[^\"\\])*)(?:\"|\\?\Z)|'((?:\\[\s\S]|[^'\\])*)(?:'|\\?\Z)|"
    rf"([!#-&(-+\--|~]+)(?<!:)(?={_SPACE}*(?:\r?\n|\Z)))"))
# read last: the credential on the line after Authorization
_CREDENTIAL = r"([^\s,;\"'<>]*[^\s,;\"'<>:])(?![^\s,;\"'<>])"
_LAST_AUTHORIZATION = re.compile(
    rf"(?:{_NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization){_LINE_BREAK}"
    rf"(?:(?:(?i:bearer|basic){_GAP}|\[已遮蔽:密钥\]{_SPACE}*\r?\n{_SPACE}*(?=[^\s,;\"'<>]*[A-Za-z0-9])){_CREDENTIAL}|"
    rf"(?!(?i:bearer|basic)(?![^\s,;\"'<>]))(?=[^\s,;\"'<>]*[A-Za-z0-9]){_CREDENTIAL})")
_FULL_WIDTH_AUTHORIZATION = re.compile(
    rf"(?:{_NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization)[\"']?{_SPACE}*[：＝]{_SPACE}*(?!(?i:bearer|basic){_GAP})"
    r"([^\s\"'](?:[^\r\n]*[^ \t\r\n])?)")
# Also read last, on the digits left in view: a card number in a standard grouping with one separator throughout, which
# may stand among other groups of digits; no card starts right after `+` or ends right before a letter or `_`.
# Groupings: https://baymard.com/checkout-usability/credit-card-patterns
_CARD_GROUPINGS = ([4, 4, 4, 4], [4, 6, 5], [4, 6, 4], [4, 4, 5], [4, 4, 4, 4, 3], [6, 13])
_CARD_SEPARATOR = re.compile(r"[-\t\u00a0\u202f./]| +")


def _grouped_cards(text):
    folded = text.translate(_HALF_WIDTH)
    groups = [m.span() for m in _DIGIT_GROUP.finditer(folded)]
    separators = [None] + [between if _CARD_SEPARATOR.fullmatch(between := folded[a[1]:b[0]]) else None
                           for a, b in zip(groups, groups[1:])]
    spans = []
    for i, (start, end) in enumerate(groups):
        if not (end - start in (4, 6) or 13 <= end - start <= 19) or folded[start] not in "23456" \
                or folded[start - 1:start] == "+":
            continue
        digits, sizes = "", []
        for j in range(i, min(i + 5, len(groups))):
            if j > i and (separators[j] is None or (j > i + 1 and separators[j] != separators[i + 1])):
                break
            sizes.append(groups[j][1] - groups[j][0])
            digits += folded[groups[j][0]:groups[j][1]]
            sep = separators[i + 1] if j > i else ""
            joins = lambda at: sep in ("\t", ".", "/") or (0 <= at and folded[at:at + 1].isascii() and folded[at:at + 1].isdigit())
            if j > i and ((folded[max(0, start - len(sep)):start] == sep and joins(start - len(sep) - 1))
                          or (folded.startswith(sep, groups[j][1]) and joins(groups[j][1] + len(sep)))):
                continue
            if ((sizes in _CARD_GROUPINGS or (len(sizes) == 1 and len(digits) >= 13))
                    and re.match(r"[A-Za-z_]", folded[groups[j][1]:groups[j][1] + 1]) is None and _luhn(digits)):
                spans.append((start, groups[j][1]))
    parts, pos, count = [], 0, 0
    for start, end in sorted(spans):
        if end <= pos:
            continue
        if start >= pos:
            parts += [text[pos:start], "[已遮蔽:银行卡]"]
            count += 1
        pos = end
    return "".join(parts) + text[pos:], count


def _cover(text, spans):
    parts, pos, count = [], 0, 0
    for start, end in sorted(spans):
        start = max(start, pos)
        if start >= end:
            continue
        parts.append(text[pos:start])
        at = start
        for mark in _MARK.finditer(text, start, end):
            if mark.start() > at:
                parts.append("[已遮蔽:密钥]")
                count += 1
            parts.append(mark.group())
            at = mark.end()
        if end > at:
            parts.append("[已遮蔽:密钥]")
            count += 1
        pos = end
    return "".join(parts) + text[pos:], count


def _value_span(match, prefixes):
    if match.group("quote"):
        return match.span("quoted")
    if match.group("credential") is not None:
        return match.span("credential")
    return next((match.end(p) for p in prefixes if match.group(p) is not None), match.start()), match.end()


def _key_spans(text, start=0, end=None):
    spans = []
    for match in _KEY.finditer(text, start, len(text) if end is None else end):
        if match.group("b64") is not None and not _basic_credential(match.group("b64")):
            spans += _key_spans(text, *match.span("b64"))
        else:
            spans.append(_value_span(match, ("authz", "named", "basic", "bearer")))
    return spans


def _after_key_spans(text):
    spans, pos = [], 0
    while (match := _AFTER_KEY.search(text, pos)) is not None:
        while match is not None:
            spans.append(_value_span(match, ("sep",)))
            pos = match.end()
            match = None if match.group("quote") else _NEXT_VALUE.match(text, pos)
    return spans


def _full_width_spans(text):
    return [_value_span(match, ("named",)) for match in _FULL_WIDTH.finditer(text)]


def _after_named_spans(text):
    return [match.span("run") for match in _AFTER_NAMED.finditer(text)]


def _prefixed_spans(text):
    spans = [m.span() for pattern, length, needs in _PREFIXED for m in pattern.finditer(text)
             if len(m.group(1)) >= length and all(re.search(c, m.group(1)) for c in needs.split())]
    for head in _JWT_HEAD.finditer(text):
        if (rest := _JWT_REST.match(text, head.end())) is not None:
            spans.append((head.start(), rest.end()))
    return spans


def _password_spans(text):
    next_line = _NEXT_LINE if _LABEL_END.search(text) else ()
    return [m.span(m.lastindex) for pattern in (_URL_PASSWORD, _CJK_SECRET, *next_line)
            for m in pattern.finditer(text)]


def _replaced(old, new):
    chunks = _MARK.split(new)
    if len(chunks) == 1:
        return new == old
    if not old.startswith(chunks[0]):
        return False
    pos = len(chunks[0])
    for chunk in chunks[1:-1]:
        pos = old.find(chunk, pos + 1)
        if pos < 0:
            return False
        pos += len(chunk)
    return len(old) - len(chunks[-1]) > pos and old.endswith(chunks[-1])


def _between(text, contacts, counts):
    marks = list(_MARK.finditer(text))
    if not marks:
        return text
    parts, pos = [], 0
    for i in range(len(marks) + 1):
        before, after = marks[i - 1].group() if i else "", marks[i].group() if i < len(marks) else ""
        stretch = text[pos:marks[i].start() if after else len(text)]
        masked = _first_pass(before + stretch + after, contacts)[0] if stretch else ""
        inner = masked[len(before):len(masked) - len(after)]
        if stretch and masked.startswith(before) and masked.endswith(after) and _replaced(stretch, inner):
            for kind, label in _LABELS.items():
                counts[kind] += inner.count(f"[已遮蔽:{label}]")
            stretch = inner
        parts.append(stretch + after)
        pos = marks[i].end() if after else len(text)
    return "".join(parts)


def _second_pass(text, contacts=True):
    counts = dict.fromkeys(KINDS, 0)
    while True:
        before = text
        text = _between(text, contacts, counts)
        for spans in (_key_spans, _after_key_spans, _full_width_spans, _after_named_spans, _prefixed_spans,
                      _password_spans):
            text, n = _cover(text, spans(text))
            counts["key"] += n
        if text == before:
            break
    last = [m.span(m.lastindex) for m in _LAST_AUTHORIZATION.finditer(text)] if _LABEL_END.search(text) else []
    if "：" in text or "＝" in text:
        last += [m.span(1) for m in _FULL_WIDTH_AUTHORIZATION.finditer(text)]
    text, n = _cover(text, last)
    counts["key"] += n
    if contacts:
        text, n = _grouped_cards(text)
        counts["card"] += n
    return text, counts


def _line_up(text, out):
    """[(stretch, its place in `out`, its earliest and its latest place in `text`)] of what stands between the markers of `out`,
    which is `text` with stretches replaced by markers."""
    marks = list(_MARK.finditer(out))
    stretches = [(out[a:b], a) for a, b in zip([0] + [m.end() for m in marks], [m.start() for m in marks] + [len(out)])]
    last, end = len(stretches) - 1, 0
    early, late = [], [len(text) - len(stretches[-1][0])]
    for i, (stretch, _) in enumerate(stretches):
        early.append(late[0] if i == last else text.index(stretch, end))
        end = early[-1] + len(stretch)
    for i in range(last - 1, -1, -1):
        late.insert(0, text.rindex(stretches[i][0], 0, late[0]) if i else 0)
    return [(*stretch, a, b) for stretch, a, b in zip(stretches, early, late)]


def _hides(text, out):
    """For each character of text, whether `out`, its redaction, may hide it."""
    hides = bytearray(b"\1" * len(text))
    for stretch, _, early, late in _line_up(text, out):
        hides[late:early + len(stretch)] = bytes(max(0, early + len(stretch) - late))
    return hides


def _hide_also(text, out, hides):
    """`out`, the redaction of text, with the characters of text that `hides` names hidden too; and how many markers that added."""
    before = [0, *itertools.accumulate(hides)]
    spans = []
    for stretch, at, early, late in _line_up(text, out):
        if before[late + len(stretch)] > before[early]:
            hidden = "".join("x" if before[late + i + 1] > before[early + i] else " " for i in range(len(stretch)))
            spans += [(at + m.start(), at + m.end()) for m in re.finditer("x+", hidden)]
    return _cover(out, spans)


# Python takes these controls for spaces and U+FEFF for none, other programs the reverse: read both ways, as a
# noncharacter and as another space.
_APART = {**{c: 0xFDD0 + i for i, c in enumerate(b"\x1c\x1d\x1e\x1f\x85")}, 0xFEFF: 0x205F}


def _redact_text(text, contacts=True, read=None):
    """read: another reading of the text, a character for each of it; what either hides is hidden."""
    masked, counts = _read(text, contacts)
    read = text if read is None else read
    for other in dict.fromkeys((text.translate(_APART), read, read.translate(_APART))):
        if other != text:
            masked, added = _hide_also(text, masked, _hides(other, _read(other, contacts)[0]))
            counts["key"] += added
    return masked, counts


def _read(text, contacts):
    first, counts = _first_pass(text, contacts)
    # Never down to nothing counted: a JSON text would then go out as it came.
    left = max(0, first.count("[已遮蔽:私钥]") - text.count("[已遮蔽:私钥]"))
    if left < counts["private_key"] and sum(counts.values()) - counts["private_key"] + left > 0:
        counts["private_key"] = left
    masked, added = _second_pass(first, contacts)
    counts = {kind: counts[kind] + added[kind] for kind in KINDS}
    hides = bytearray(len(text))
    for match in _ARGUMENT.finditer(text):
        start, end = match.start("value"), match.start("value") + len(match["value"].removesuffix(match["quote"] or ""))
        hides[start:end] = b"\1" * (end - start)
    if any(hides):
        masked, added = _hide_also(text, masked, hides)
        masked = _REPEATED.sub(r"\1", masked)
        counts["key"] += added
    return masked, counts


_SECRET_MEMBER = re.compile(rf"{_NAME_START}{_SECRET_NAME}\Z|\A{_PASSWORD_LABEL}\Z")
_COUNT_KEY = re.compile(
    r"(?i:(?:^|[_-])(?:prompt|input|output|completion|total|max|min|cached?|thinking|reasoning|context|remaining|used)[_-]?tokens?|"
    r"(?:^|[_-])tokens?[_-]?(?:count|limit|used|left|remaining|budget))\Z"
)


class _ObjectPairs(list):
    pass


def _secret_member(name, value):
    # Only None, a flag or an empty string holds no secret; a count name keeps only a count.
    return _SECRET_MEMBER.search(name) and value not in (None, '', '[已遮蔽:密钥]') and not isinstance(value, bool) \
        and not (_COUNT_KEY.search(name) and re.fullmatch(r'[0-9]+', str(value)))


def _secret_argument(before, value):
    """Whether an item of a list, the arguments of a command, is what the option before it names."""
    return isinstance(before, str) and re.fullmatch(_OPTION, before) and isinstance(value, str) \
        and value not in ('', '[已遮蔽:密钥]') and not value.startswith('-')


def redact(text, contacts=True):
    return _redact(text, contacts, tags=False)


def _redact(text, contacts, tags):
    def leaf(raw):
        masked, counts = _redact_text(raw, contacts)
        return (tagged(raw, masked) if tags else masked), counts

    # on decoded leaves: a mask in encoded JSON can consume part of an escape
    if text.lstrip()[:1] not in ('{', '['):
        return leaf(text)
    try:
        value = json.loads(text, object_pairs_hook=_ObjectPairs)
    except (ValueError, RecursionError):
        return leaf(text)
    counts = dict.fromkeys(KINDS, 0)

    def string(value):
        masked, found = _redact(value, contacts, tags)
        for key, count in found.items(): counts[key] += count
        return json.dumps(masked, ensure_ascii=False)

    def member(secret, value):
        if secret:
            counts['key'] += 1
            return json.dumps('[已遮蔽:密钥]', ensure_ascii=False)
        return encode(value)

    def argument(before, value):
        if _secret_argument(before, value):
            return member(True, value)
        # A secret assignment runs to the end of its argument, even across spaces or quotes.
        if isinstance(value, str) and (name := re.match(r"(?:[\w./:-]+=){1,2}(?=.)", value, re.S)):
            hidden = _redact_text(name[0] + "x", contacts)[0]
            if not hidden.endswith("x") and hidden != value:
                counts['key'] += 1
                return json.dumps(hidden, ensure_ascii=False)
        return encode(value)

    def encode(value):
        if isinstance(value, _ObjectPairs):
            return '{' + ','.join(string(k) + ':' + member(_secret_member(k, v), v) for k, v in value) + '}'
        if isinstance(value, list):
            return '[' + ','.join(argument(before, v) for before, v in zip([None, *value], value)) + ']'
        if isinstance(value, str): return string(value)
        raw = json.dumps(value)
        masked, found = leaf(raw)
        for key, count in found.items(): counts[key] += count
        return json.dumps(masked, ensure_ascii=False) if masked != raw else raw

    try:
        masked = encode(value)
    except (ValueError, RecursionError):
        return leaf(text)
    # Keep whitespace, number spelling and source identity when unchanged.
    return (masked if any(counts.values()) else text), counts


def _by_names(text):
    """text masked by the names in it, when it is a JSON text and they tell of more to hide than its words do; None when not."""
    if text.lstrip()[:1] in ('{', '['):
        named = redact(text)
        return named if named[0] not in (text, _redact_text(text)[0]) else None


_JSON_LEAF = re.compile(r'"([^"\\]*(?:\\.[^"\\]*)*)"(\s*:\s*)?|-?[0-9][-+.0-9eE]*')  # with a colon after it, a name
_JSON_CHARACTER = re.compile(r"\\u[dD][89abAB]..\\u[dD][c-fC-F]..|\\u....|\\.|.", re.S)


def _field_hides(text):
    """For each character of text, whether redact hides it because text is JSON, which it reads leaf by leaf."""
    hides, pos = bytearray(len(text)), 0
    if text.lstrip()[:1] not in ("{", "["):
        return hides
    try:
        json.loads(text)
    except (ValueError, RecursionError):
        return hides
    while leaf := _JSON_LEAF.search(text, pos):
        pos, value = leaf.end(), json.loads(text[leaf.start():leaf.end(1) + 1] if leaf[1] is not None else leaf[0])
        if leaf[1] is None:
            number = json.dumps(value)
            hides[leaf.start():pos] = bytes([_redact_text(number)[0] != number]) * (pos - leaf.start())
            continue
        words = _hides(value, _redact_text(value)[0])
        for written, *hidden in zip(_JSON_CHARACTER.finditer(text, *leaf.span(1)), words, _field_hides(value)):
            if any(hidden):
                hides[written.start():written.end()] = b"\1" * len(written[0])
        if leaf[2]:
            member, end = json.JSONDecoder().raw_decode(text, pos)
            if _secret_member(value, member):
                hides[pos:end], pos = b"\1" * (end - pos), end
    return hides


def _redact_parts(parts):
    """What hides the parts read as one text or each read alone is hidden."""
    text = "\n".join(parts)
    masked, counts = _redact_text(text)
    alone = [_redact_text(part)[0] for part in parts]
    fields = bytes(map(operator.or_, _field_hides(text), b"\0".join(map(_field_hides, parts))))
    if any(fields) or "\n".join(alone) != masked:
        words = b"\0".join(map(_hides, parts, alone))
        masked, added = _hide_also(text, masked, map(operator.or_, fields, words))
        masked = _REPEATED.sub(r"\1", masked)
        counts["key"] += added
    if masked != text:
        stretches, cuts, at = _line_up(text, masked), [0], 0
        for part in parts[:-1]:
            at += len(part) + 1
            i = bisect.bisect_right(stretches, at, key=lambda found: found[2]) - 1
            stretch, place, early, _ = stretches[i]
            cuts.append(place + at - early if at <= early + len(stretch) else stretches[i + 1][1])
        parts = [masked[a:b].removesuffix("\n") for a, b in zip(cuts, cuts[1:])] + [masked[cuts[-1]:]]
    return parts, counts


_TREE_HEAD = re.compile(r"[~+-]?\t*(?:[0-9]+ )?")


def redact_tree(tree):
    """A desktop_observe tree, masked line by line with each line's sign, indent and number kept: desktop_act addresses
    the line by them. A key block that runs over several lines is masked in each. A value's line break is written `\\n`, so
    the text is read as it is and with each as a break, and what either hides is hidden."""
    blocks = []
    for a, b in sorted(m.span() for key in (_PRIVATE_KEY, _PUTTY_KEY) for m in key.finditer(tree)):
        if blocks and a < blocks[-1][1]:
            blocks[-1][1] = max(b, blocks[-1][1])
        else:
            blocks.append([a, b])
    lines, start = [], 0
    for line in tree.split("\n"):
        end, at = start + len(line), start + _TREE_HEAD.match(line).end()
        head, text = tree[start:at], ""
        for a, b in blocks:
            if a < end and at < b:
                text += tree[at:max(a, at)] + "[已遮蔽:私钥]"
                at = min(b, end)
        text += tree[at:end]
        out = _redact_text(text)[0]
        if "\\n" in text:
            out = _hide_also(text, out, _hides(text, _redact_text(text.replace("\\n", "\n"))[0].replace("\n", "\\n")))[0]
        lines.append(head + out)
        start = end + 1
    return "\n".join(lines)


_TAG_KEY = secrets.token_bytes(16)
_LONGEST = 100  # characters of an address or number
_TAGGED = re.compile(r"\[已遮蔽:([^\]#]+)#([a-p]+)\]")


def _tag(value):
    """The same for one address or number however it is written, of no use to who does not hold this process's key."""
    value = unicodedata.normalize("NFKC", value)
    digits = re.sub(r"\D", "", value)
    value = value.casefold() if "@" in value or len(digits) < 7 else digits[2:] if len(digits) == 13 and digits.startswith("86") else digits
    return hmac.new(_TAG_KEY, value.encode("utf-8"), hashlib.sha256).hexdigest()[:12].translate(str.maketrans("0123456789", "ghijklmnop"))


def tagged(text, masked):
    """masked, the masked text, with each mask as `[已遮蔽:邮箱#tag]`: another value has another tag."""
    marks, out, at, start = [*_MARK.finditer(masked)], [], 0, 0
    for mark, following in zip(marks, [*marks[1:], None]):
        plain, after = masked[start:mark.start()], masked[mark.end():following.start() if following else None]
        at, start = at + len(plain), mark.end()
        if following:
            # What stands after a number may be in it, too: a space. Marks side by side do not tell what each hides: the whole text stands for them.
            ends = (e for e in range(at + 1, at + _LONGEST) if text.startswith(after, e) and redact(text[at:e])[0] == mark.group())
            end = next(ends, text.find(after, at + 1) if after else -1)
        else:
            end = len(text) - len(after)
        out += [plain, mark.group()[:-1], "#", _tag(text[at:end] if end > at else text), "]"]
        at = max(at, end)
        at = at if end is None else end
    return "".join(out) + masked[start:]


def tagged_tree(tree):
    return "\n".join(line if line == masked else tagged(line, masked) for line, masked in zip(tree.split("\n"), redact_tree(tree).split("\n")))


def untagged(text):
    return _TAGGED.sub(r"[已遮蔽:\1]", text)


def contacts(text):
    """{(its sort, its tag)} of each address and number in text."""
    return {found for found in _TAGGED.findall(_redact(text, contacts=True, tags=True)[0]) if found[0] not in ("密钥", "私钥")}


def masked(text, numbers):
    """text with each mask as `[已遮蔽:邮箱 1]`. numbers: {(its sort, its tag): the number of its value}, which grows."""
    return _TAGGED.sub(lambda m: f"[已遮蔽:{m[1]} {numbers.setdefault(m.groups(), len(numbers) + 1)}]", text)


def named_masks(numbers, words):
    """[(the mask of a value, as in `邮箱 1`, whether it is one in words, the user's as (text, time); None when they name none of its sort)]"""
    said = {found for text, _ in words for found in _TAGGED.findall(_redact(text, contacts=True, tags=True)[0])}
    return [(f"{sort} {n}", (sort, tag) in said if sort in {sort for sort, _ in said} else None) for (sort, tag), n in numbers.items()]


class EgressPolicy:
    def __init__(self, redact=True):
        self.masks = redact
        self.redactions = dict.fromkeys(KINDS, 0)
        self._lock = threading.Lock()
        self.on_masked = None  # on_masked({kind: count}) after each text that had something masked; never the text

    def set_redact(self, on):
        self.masks = on

    def kept(self, text):
        """Text as agentd keeps it; it counts as masked only when it is sent."""
        return redact(text)[0] if self.masks else text

    def observed(self, text, read=None):
        """read: the text with a space for each character that was added to it, as it stood before; None when none was."""
        return self._masked(text, lambda text: redact(text) if read in (None, text) else _by_names(read) or _redact_text(text, read=read))

    def observed_parts(self, parts):
        """The parts of one text, which go on from line to line, masked as that text. A mask over several stands at its beginning."""
        return self._masked(parts, _redact_parts) if len(parts) > 1 else [self.observed(part) for part in parts]

    def without_keys(self, text):
        # Text around the user's work, not from the screen: a command to allow, a tool's title, what an agent reports.
        return self._masked(text, lambda text: redact(text, False))

    def _masked(self, text, hide):
        if not self.masks:
            return text
        text, counts = hide(text)
        with self._lock:
            for key, count in counts.items():
                self.redactions[key] += count
        masked = {key: count for key, count in counts.items() if count}
        if masked and self.on_masked is not None:
            self.on_masked(masked)
        return text
