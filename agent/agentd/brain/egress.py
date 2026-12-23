"""Shared overlap checks and redaction for text sent to models."""
import base64
import binascii
import json
import bisect
import re
import threading


# A secret, private, access or API key name may carry more name parts after it: `SECRET_KEY`, `api_key_v2`, `secretKey`.
# A part is an uppercase run then a lowercase one, so a long name splits only one way. A part that is itself a whole
# secret word ends the name there: the match starts again at that word, and a run of them is not rescanned from each.
_SECRET_WORD = r"client[_-]?secret|secret|private[_-]?key|access[_-]?key|api[_-]?key"
_SECRET_NAME = (rf"(?i:(?:{_SECRET_WORD})"
                rf"(?:(?:[_-]|(?-i:(?<=[a-z0-9])(?=[A-Z])))"
                rf"(?!(?:{_SECRET_WORD})(?-i:(?![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z])))"
                r"(?-i:[A-Z]+[a-z0-9]*|[a-z0-9]+))*+|"
                r"access[_-]?token|refresh[_-]?token|token|passwd|password|authorization)")
# A name starts at a word boundary or at a camel-case hump: `authToken`, `appSecret`.
_NAME_START = r"(?:(?<![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z]))"
# The shell's attention.ts redactText runs the same pattern, written without conditionals or possessive runs.
_NAMED = r"(?:(?<![A-Za-z0-9])[\"']?|(?<=[a-z0-9])(?=[A-Z]))"
# A no-break, thin or ideographic space counts as a space around the colon. After a quoted name a quoted value may stand
# on the next line, as formatted JSON puts it; after a bare one that is code, `class Token:` and its docstring.
_SPACE = r"[ \t\u00a0\u2000-\u200a\u202f\u3000]"
_SEP = rf"(?:[\"']{_SPACE}*:{_SPACE}*\r?\n{_SPACE}*(?=[\"'])|[\"']?{_SPACE}*[:=]{_SPACE}*)"
# A word written together with a secret word at its end names a secret too: `DBPASSWORD=…`, `mytoken: …`; a GitHub
# token is no name.
_GLUED = (r"(?<![A-Za-z0-9_])(?!gh[pousr]_|github_pat_)[A-Za-z0-9_]+"
          r"(?i:password|passwd|secret|token|access[_-]?key|api[_-]?key|private[_-]?key|authorization)"
          rf"[\"']?{_SPACE}*[:=]{_SPACE}*")
# A quote cut before its close, or in its final escape, runs to the end of the text.
_QUOTED = r"\"(?:\\[\s\S]|[^\"\\])*(?:\"|\\?\Z)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?\Z)"
# A value ends at a comma or semicolon, a full-width one too, so it does not take the number written after it; a
# full-width semicolon before ASCII that starts no new field is part of it. It may hold `<` and `>`, but one that is
# only a `<…>` closed on its line, or one before a name, is a placeholder, and a lone `>` is an arrow. One ending in a
# separator took a name, so a quoted value after it is taken too.
_VALUE = (rf"(?:[^\s,;，；。、\"'<>}}]|>(?=[^\s,;，；。、\"'}}])|<(?![^<>\r\n]*>(?:(?![^\s,;，；。、\"'}}])|"
          rf"[A-Za-z0-9_-]*(?i:password|passwd|secret|token|key|authorization)[\"']?{_SPACE}*[:=])))"
          r"(?:[^\s,;，；。、\"'}]|；(?![A-Za-z0-9_-]+[:=])(?=[\x21-\x7e])(?![,;\"'}]))*"
          rf"(?:(?<=[:=：＝]){_SPACE}*(?:{_QUOTED}))?")
# A scheme word's credential may stand after any spaces and line breaks.
_GAP = rf"(?:{_SPACE}|[\r\n\u2028\u2029])+"
_NO_SCHEME = rf"(?!(?i:bearer|basic){_GAP}[^\s,;\"'<>])(?!\[已遮蔽:密钥\])"
_KEY = re.compile(
    # Any Authorization scheme but Bearer and Basic (`Token`, `Digest`, `Negotiate`) is masked with its credential to the
    # end of the line, a credential folded onto the next line too; a quote opened there at a word's start or after `=` or
    # `:` is taken to its close, on a later line too.
    rf"(?P<authz>(?:{_NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization){_SEP})"
    rf"{_NO_SCHEME}(?:[A-Za-z]+[ \t]*\r?\n[ \t]+)?{_VALUE}"
    rf"(?:[ \t]+(?:{_QUOTED}|[^ \t\r\n\"'])(?:(?<=[=:])(?:{_QUOTED})|[^ \t\r\n])*)*[ \t]*|"
    # A named value: `password=…`, `api_key: …`, `"token": "…"`; after a scheme word only the credential is masked.
    rf"(?P<named>{_NAMED}{_SECRET_NAME}{_SEP}|{_GLUED})"
    r"(?:(?P<quote>[\"'])(?P<quoted>(?:\\[\s\S]|(?!(?P=quote))[^\\])*)(?:(?P<close>(?P=quote))|\\?\Z)|"
    rf"(?P<scheme>(?i:bearer|basic){_GAP})(?P<credential>[^\s,;\"'<>]+)|{_NO_SCHEME}{_VALUE})|"
    # Elsewhere a scheme word counts only before a credential-shaped value, so prose keeps it.
    # The credential is a whole word; a closing bracket or text in another script may follow it, and a full stop or a
    # hyphen, which base64 does not hold, a Basic one.
    rf"(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))(?:(?P<basic>(?i:basic){_GAP})(?P<b64>[A-Za-z0-9+/]{{4,}}={{0,2}})"
    r"(?![^\s,;\"'<>)\]}.\-\x80-\U0010ffff])|"
    rf"(?P<bearer>(?i:bearer){_GAP})(?=[A-Za-z0-9._~+/_-]*?(?:[0-9]|[._~+/_-][A-Za-z0-9]))[A-Za-z0-9._~+/_-]+=*"
    r"(?![^\s,;\"'<>)\]}\x80-\U0010ffff]))|"
    r"(?<![A-Za-z0-9_])(?:sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|"
    r"(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+|"
    r"AKIA[A-Z0-9]{16}(?![A-Za-z0-9])|xox[abprs]-[A-Za-z0-9-]+|AGE-SECRET-KEY-1[0-9A-Z]+|"
    r"eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"
)
# A local part holds at most 64 characters, and a quote ends it, so a quoted address keeps its quotes. An address
# written right after another is taken with it.
_EMAIL = re.compile(r"(?<![A-Za-z0-9._%+-])(?:(?=[A-Za-z0-9._%+-]{1,64}@)[A-Za-z0-9._%+-]+@"
                    r"[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63})+")
# Masked too: a local part of any character an address may hold, a quote among them right after a letter or digit
# (`o'connor@`), and a domain whose last label starts with a letter (`example.xn--p1ai`), whose first label holds one
# (`host.8`) or that is an IPv4 address (`deploy@10.0.0.12`), so a version (`react@18.2.0`, `pkg@1.0.0-rc.1`) stays.
_ATEXT = r"[A-Za-z0-9.!#$%&*+/=?^_`{|}~-]"
_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
_EMAIL_WIDE = re.compile(rf"(?<!{_ATEXT}){_ATEXT}+(?:(?<=[A-Za-z0-9])'{_ATEXT}*)?@"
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
    # Anything may come right before `+`: a digit ends the number before, as when two phones are written together, and
    # a letter may be a word written right before it or the `n` of an escaped line break.
    # Digits after a dot that follows the number are taken with it, so none of it stays.
    r"(?:\+[0-9](?:(?:[ -]*+\(?|\)[ -]*+)[0-9]){7,14}(?:\.[0-9]+)*|"
    # Dots count only after the country code and area group and with no space after them, so `+1.25 -0.5` stays.
    r"(?P<dotted>\+[0-9]{1,3}(?:[ -]*+\([0-9]++\)[ -]*+|[ -]++|\.)[0-9]++(?:\.[0-9]++)++))",
    r"(?:(?<![0-9A-Za-z_+])|(?<=\\[nrt]))(?:86[ -]*)?1[3-9](?:[ ()-]*[0-9]){9}"))
# A line of a diff's hunk that is only this is a Chinese mobile, not an added number.
_MOBILE_LINE = re.compile(r"\+(?:86)?1[3-9][0-9]{9}")
_HUNK = re.compile(r"@@ -[0-9]")
# A block cut before its END line is masked to the end of the text.
# PGP armor names its private key `PGP PRIVATE KEY BLOCK`.
_PRIVATE_KEY = re.compile(r"-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY((?: BLOCK)?)-----[\s\S]*?"
                          r"(?:-----END \1PRIVATE KEY\2-----|\Z)")
# A PuTTY key file runs to its Private-MAC line.
_PUTTY_KEY = re.compile(r"PuTTY-User-Key-File-[0-9]+:[\s\S]*?(?:Private-MAC:[ \t]*[0-9A-Fa-f]*|\Z)")
# Written whole or as 6-8-4 with one kind of separator, its X full-width too; its check digit lets it stand right after
# a letter or `_`.
_ID_CARD = re.compile(r"(?<![0-9])[1-9][0-9]{5}([ -]?)[0-9]{8}\1[0-9]{3}[0-9XxＸｘ](?![0-9A-Za-z_])")
_SSN = re.compile(r"(?:(?<![0-9A-Za-z_-])|(?<=\\[nrt]))(?!000|666|9)[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}"
                  r"(?![0-9A-Za-z_-])")
# Phone, card and ID numbers are found with full-width digits, signs, brackets and spaces read as ASCII, one for one.
_HALF_WIDTH = str.maketrans("０１２３４５６７８９＋－（）\u3000", "0123456789+-() ")
_FULL_X = str.maketrans("Ｘｘ", "XX")
# Digit groups joined by single spaces or hyphens; a card number is a stretch of whole groups in one.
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
    # Card numbers start with 2-6, so millisecond timestamps (1…) and mobiles with 86 do not reach the Luhn check.
    # `phones` marks the characters of the phone numbers masked with the cards.
    spans = []
    for run in _DIGIT_RUN.finditer(text):
        if run.group("uuid") is not None:
            continue
        groups = [m.span() for m in _DIGIT_GROUP.finditer(text, run.start(), run.end())]
        sizes = [end - start for start, end in groups]
        last = len(groups) - 1
        # No card starts right after a digit or `+`, or ends right before a letter or `_`; its Luhn digit lets it start
        # right after a letter, `_` or `-`.
        opens = re.match(r"[0-9+]", text[run.start() - 1:run.start()]) is None
        closes = re.match(r"[A-Za-z_]", text[run.end():run.end() + 1]) is None

        def card(i, j, starts, ends):
            if not (starts and ends and 13 <= sum(sizes[i:j + 1]) <= 19 and text[groups[i][0]] in "23456"):
                return False
            return _luhn(text[groups[i][0]:groups[j][1]].replace(" ", "").replace("-", ""))

        # Every stretch laid out as a card, so digits written before or after one cannot hide it; and the whole run.
        found = [(i, j) for i in range(last + 1) for j in range(i, min(i + 5, last + 1))
                 if _card_layout(sizes[i:j + 1]) and card(i, j, i > 0 or opens, j < last or closes)]
        if card(0, last, opens, closes):
            found.append((0, last))
        # What is left between masked numbers is a run of its own once they are masked, so it is taken whole too.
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
    # Basic credentials are base64 of `user:password`; a word like `concepts` only looks like base64.
    try:
        return ':' in base64.b64decode(value, validate=True).decode('utf-8')
    except (binascii.Error, UnicodeDecodeError):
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
    # Where a URL's query runs: from a word's first `?` to the word's end, when an `=` follows the `?`.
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
        # What either address pattern takes is masked, overlapping stretches as one address.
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
        # In a unified diff's hunk a line of only `+digits` is an added line, not a phone number, unless it is a
        # Chinese mobile.
        # In a URL's query a `+` right after a letter is a space: `q=shoes+592442350`.
        if value[0] == '+' and re.match(r"[A-Za-z]", match.string[match.start() - 1:match.start()]):
            at = bisect.bisect_right(queries, (match.start(), len(match.string) + 1)) - 1
            if at >= 0 and match.start() < queries[at][1]:
                return False
        return not (match.start() in hunk and value[0] == '+' and value[1:].isdigit()
                    and not _MOBILE_LINE.fullmatch(value)
                    and match.string[match.end():match.end() + 1] in ('', '\n', '\r'))

    def folded_sub(pattern, mask, text):
        # `pattern` read on the text with full-width characters as ASCII; what `mask` masks is masked in the text itself.
        parts, pos = [], 0
        for match in pattern.finditer(text.translate(_HALF_WIDTH)):
            if (masked := mask(match)) != match.group():
                parts += [text[pos:match.start()], masked]
                pos = match.end()
        return "".join(parts) + text[pos:]

    def cards_and_phones(text):
        # Both are found in the same text and masked together, so a phone cannot take the first digits of a card
        # written after it, nor a card stretch the middle of a phone; a masked stretch holding a card is a card.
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
    # A local-part run can only start at its boundary. Trying every suffix of
    # a long code/base64 token was quadratic and held the interpreter/GIL.
    if '@' in text: text = emails(text)
    # Before the phone rule, which would take a run of 11 digits inside a longer number.
    text = folded_sub(_ID_CARD, checked("id_card", "身份证",
                                        lambda value: _id_check(re.sub(r"[ -]", "", value).translate(_FULL_X))), text)
    text = _SSN.sub(checked("ssn", "社会安全号", lambda value: True), text)
    hunk, queries = _hunk_lines(text), _query_spans(text)
    return cards_and_phones(text), counts


# The second pass masks only what the first left in view: each rule names spans of the first pass's output, and only
# the text between markers inside them becomes a key marker, so every character the first pass hid stays hidden.
_LABELS = dict(zip(KINDS, ("密钥", "邮箱", "电话", "私钥", "银行卡", "身份证", "社会安全号")))
_MARK = re.compile(r"\[已遮蔽:(?:密钥|邮箱|电话|私钥|银行卡|身份证|社会安全号)\]")
# The value after a secret name in _KEY, word for word.
_NAMED_VALUE = (r"(?:(?P<quote>[\"'])(?P<quoted>(?:\\[\s\S]|(?!(?P=quote))[^\\])*)(?:(?P<close>(?P=quote))|\\?\Z)|"
                rf"(?P<scheme>(?i:bearer|basic){_GAP})(?P<credential>[^\s,;\"'<>]+)|{_NO_SCHEME}{_VALUE})")
# `=` or `:`, a full-width one too, and a value right after a key marker: the first pass took the name into the value
# before it, as in `password=abcTOKEN = 'x'`. After a bare value masked so, the next `= value` follows a marker too.
_MARK_VALUE = rf"(?P<sep>{_SPACE}*[:=：＝]{_SPACE}*){_NAMED_VALUE}"
_AFTER_KEY = re.compile(rf"\[已遮蔽:密钥\]{_MARK_VALUE}")
_NEXT_VALUE = re.compile(_MARK_VALUE)
# A secret name before a full-width `=` or `:`, which the first pass's separator lacks: `TOKEN：value`.
_FULL_WIDTH = re.compile(rf"(?P<named>{_NAMED}{_SECRET_NAME}[\"']?{_SPACE}*[：＝]{_SPACE}*){_NAMED_VALUE}")
# What a named value runs on with after the full-width comma, semicolon or stop the first pass ended it at, to the next
# space or Chinese, Japanese or Korean letter, which starts the prose after it: a password may hold one, and the first
# pass reads a field or number after it on its own.
_AFTER_NAMED = re.compile(rf"(?:{_NAMED}{_SECRET_NAME}{_SEP}|{_GLUED})\[已遮蔽:密钥\][，；。、]"
                          r"(?P<run>(?:\[已遮蔽:(?:密钥|邮箱|电话|私钥|银行卡|身份证|社会安全号)\]|"
                          r"(?!\[已遮蔽:)[^\s,;\"'}\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af])+)")
# A prefixed key the first pass did not see because a letter, digit or `_` stands right before it, each in its own full
# shape: a run of its characters long enough and holding a capital, a small letter and a digit (an AWS id a digit, a
# Slack token a digit and a letter), so `risk-assessment2024` and `sk-folding-cube` stay. A run is taken whole, so one
# holding the prefix again is read once. Google, GitLab, Hugging Face and npm keys are found only here; they may hold no
# digit.
_PREFIXED = tuple((re.compile(pattern), length, needs) for pattern, length, needs in (
    (r"sk-ant-([A-Za-z0-9_-]*)", 8, "[A-Z] [a-z] [0-9]"), (r"sk-([A-Za-z0-9_-]*)", 20, "[A-Z] [a-z] [0-9]"),
    (r"gh[pousr]_([A-Za-z0-9_]*)", 36, "[A-Z] [a-z] [0-9]"), (r"github_pat_([A-Za-z0-9_]*)", 22, "[A-Z] [a-z] [0-9]"),
    (r"AKIA([A-Z0-9]{16})(?![A-Z0-9])", 16, "[0-9]"), (r"xox[abprs]-([A-Za-z0-9-]*)", 10, "[0-9] [A-Za-z]"),
    (r"AGE-SECRET-KEY-1([0-9A-Z]+)", 1, ""), (r"AIza([A-Za-z0-9_-]*)", 35, ""),
    (r"glpat-([A-Za-z0-9_-]*(?:\.[0-9a-z]{2}\.[0-9a-z]{9})?)", 20, ""), (r"hf_([A-Za-z0-9]*)", 30, "[A-Z] [a-z]"),
    (r"npm_([A-Za-z0-9]*)", 30, "[A-Z] [a-z]")))
# A JWT's payload is a JSON object too.
_JWT_HEAD = re.compile(r"eyJ[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*")
_JWT_REST = re.compile(r"\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}")
# The password in `scheme://user:password@host`; a raw one may hold `@`, so it runs to the last.
_URL_PASSWORD = re.compile(r"(?<=[A-Za-z0-9])://[^\x00-\x20\x7f-\U0010ffff\"'#/:<>?@]*:([^\x00-\x20\x7f-\U0010ffff\"'#/<>?]+)@")
# A Chinese password label and its value in ASCII, so `密码：请联系管理员` stays; a length like `8-16位` is no value.
# After 是 or 为 without a colon, which prose has too, the value holds six characters or more, one a digit.
_PASSWORD_CHAR = r"(?:(?!\[已遮蔽:)[!#-&(-+\--:=?-|~])"
_PASSWORD_END = rf"(?!{_PASSWORD_CHAR}|[位个個字])"
_PASSWORD_QUOTED = r"\"([ !#-~]{4,})\"|'([ -&(-~]{4,})'"
_CHINESE_PASSWORD = re.compile(
    rf"(?:密码|密碼|口令)[\"']?{_SPACE}*(?:(?:(?:是|为|為){_SPACE}*)?[:：=＝]{_SPACE}*"
    rf"(?:{_PASSWORD_QUOTED}|[“‘「『]?({_PASSWORD_CHAR}{{4,}}){_PASSWORD_END})|"
    rf"(?:是|为|為){_SPACE}*(?:{_PASSWORD_QUOTED}|[“‘「『]?((?={_PASSWORD_CHAR}*[0-9]){_PASSWORD_CHAR}{{6,}}){_PASSWORD_END}))")
# A label that ends its line, and the value on the next: `Password:` over `hunter2`. A value of four characters or more
# holding a digit is taken after any secret name; one alone on its line, or quoted, only after a name that opens its
# line, so `Password:` over `Forgot password?` stays and `class Token:` keeps its docstring; a lone word ending in `:`
# is the next key. After Authorization a scheme and its credential are taken to the line's end, as on one line; after a
# Chinese label an ASCII value, as on one line.
_LINE_BREAK = rf"[\"']?{_SPACE}*[:=：＝]{_SPACE}*(?:\r?\n{_SPACE}*)+"
_LABEL_END = re.compile(rf"[:=：＝]{_SPACE}*\r?\n")
_LINE_NAME = (r"(?:(?<![A-Za-z0-9_])(?!gh[pousr]_|github_pat_)[A-Za-z0-9_]+"
              r"(?i:password|passwd|secret|token|access[_-]?key|api[_-]?key|private[_-]?key|authorization))")
_LINE_TOKEN = r"[^\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000,;\"'}]"
_NEXT_LINE = tuple(re.compile(pattern) for pattern in (
    rf"(?:密码|密碼|口令){_LINE_BREAK}(?:{_PASSWORD_QUOTED}|[“‘「『]?({_PASSWORD_CHAR}{{4,}}){_PASSWORD_END})",
    rf"(?:{_NAMED}|(?<![A-Za-z0-9_])[A-Za-z0-9_]+)(?i:authorization){_LINE_BREAK}(?!(?i:bearer|basic){_GAP})"
    r"([A-Za-z][A-Za-z0-9_-]*[ \t]+[^ \t\r\n](?:[^\r\n]*[^ \t\r\n])?)",
    rf"(?:{_NAMED}{_SECRET_NAME}|{_LINE_NAME}){_LINE_BREAK}(?:\"((?=[^\"\r\n]*[0-9])[^\"\r\n]{{4,}})\"|'((?=[^'\r\n]*[0-9])[^'\r\n]{{4,}})'|"
    rf"((?={_LINE_TOKEN}*[0-9]){_LINE_TOKEN}{{4,}}))",
    rf"(?<![^\n]){_SPACE}*(?:-{_SPACE}+)?(?:[A-Za-z0-9_-]+\.)*(?:[\"']?{_SECRET_NAME}|{_LINE_NAME}){_LINE_BREAK}"
    r"(?:\"((?:\\[\s\S]|[^\"\\])*)(?:\"|\\?\Z)|'((?:\\[\s\S]|[^'\\])*)(?:'|\\?\Z)|"
    rf"([!#-&(-+\--|~]+)(?<!:)(?={_SPACE}*(?:\r?\n|\Z)))"))
# Read once the rules above leave nothing more, rule for rule the shell's LAST_AUTHORIZATION. On the line after
# Authorization: a credential of any shape behind Bearer or Basic, or behind the key marker a scheme word alone on its
# line became; else the first value there of any shape. A word ending in `:` is the next field. After a full-width `:` or
# `=` the rest of the line, as after an ASCII one.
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
    """`text` with each card number in a standard grouping masked, and how many markers it wrote."""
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
            # A run its separator goes on past, before or after (a TSV row, a dotted version, a path), is not a card.
            sep = separators[i + 1] if j > i else ""
            # A tab, dot or slash right before or after it is enough; a space or hyphen only with a digit beyond it.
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
    """`text` with the text between markers in each span a key marker, and how many it wrote."""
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
    """What the first pass's key rule masks of `match`: the quoted text, a scheme's credential, or what follows the
    first of `prefixes` that took part."""
    if match.group("quote"):
        return match.span("quoted")
    if match.group("credential") is not None:
        return match.span("credential")
    return next((match.end(p) for p in prefixes if match.group(p) is not None), match.start()), match.end()


def _key_spans(text, start=0, end=None):
    # The first pass's key rule again: a marker it wrote can open a name it could not see, as in `[已遮蔽:邮箱]_TOKEN=x`.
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
            # A quoted value keeps its closing quote, so nothing after it follows a marker.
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
    # Every next-line rule needs a separator that ends its line; most text has none, and the rules are slow to rule out.
    next_line = _NEXT_LINE if _LABEL_END.search(text) else ()
    return [m.span(m.lastindex) for pattern in (_URL_PASSWORD, _CHINESE_PASSWORD, *next_line)
            for m in pattern.finditer(text)]


def _replaced(old, new):
    """Whether `new` is `old` with stretches of one or more characters each replaced by a marker."""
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
    # The first pass again on each stretch between markers, read with the markers around it: a number or name right
    # after a letter the second pass masked stands alone now. A stretch is taken only if markers replaced parts of it.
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


def _redact_text(text, contacts=True):
    first, counts = _first_pass(text, contacts)
    # A key value the first pass masks, and counts, may hold a private key it masked before; count only those it left,
    # but never down to nothing counted, which would send a JSON text out as it came.
    left = max(0, first.count("[已遮蔽:私钥]") - text.count("[已遮蔽:私钥]"))
    if left < counts["private_key"] and sum(counts.values()) - counts["private_key"] + left > 0:
        counts["private_key"] = left
    masked, added = _second_pass(first, contacts)
    return masked, {kind: counts[kind] + added[kind] for kind in KINDS}


# The plain-text rule's name boundary: `csrf_token` and `x-api-key` count, `token_count` and `mytoken` do not.
_SECRET_MEMBER = re.compile(rf"{_NAME_START}{_SECRET_NAME}\Z|\A(?:密码|密碼|口令)\Z")
_COUNT_KEY = re.compile(
    r"(?i:(?:^|[_-])(?:prompt|input|output|completion|total|max|min|cached?|thinking|reasoning|context|remaining|used)[_-]?tokens?|"
    r"(?:^|[_-])tokens?[_-]?(?:count|limit|used|left|remaining|budget))\Z"
)


class _ObjectPairs(list):
    """Keep every JSON member, including duplicate/redaction-colliding keys."""


def redact(text, contacts=True):
    # Redacting encoded JSON can consume the n/t of an escape or the slash
    # before a quote. Work on decoded leaves, then encode them again.
    if text.lstrip()[:1] not in ('{', '['):
        return _redact_text(text, contacts)
    try:
        value = json.loads(text, object_pairs_hook=_ObjectPairs)
    except (ValueError, RecursionError):
        return _redact_text(text, contacts)
    counts = dict.fromkeys(KINDS, 0)

    def string(value):
        # Tool responses can themselves contain serialized JSON.
        masked, found = redact(value, contacts)
        for key, count in found.items(): counts[key] += count
        return json.dumps(masked, ensure_ascii=False)

    def member(name, value):
        # Only None, a flag or an empty string holds no secret; a count name keeps only a count.
        if _SECRET_MEMBER.search(name) and value not in (None, '', '[已遮蔽:密钥]') and not isinstance(value, bool) \
                and not (_COUNT_KEY.search(name) and re.fullmatch(r'[0-9]+', str(value))):
            counts['key'] += 1
            return json.dumps('[已遮蔽:密钥]', ensure_ascii=False)
        return encode(value)

    def encode(value):
        if isinstance(value, _ObjectPairs):
            return '{' + ','.join(string(k) + ':' + member(k, v) for k, v in value) + '}'
        if isinstance(value, list):
            return '[' + ','.join(encode(v) for v in value) + ']'
        if isinstance(value, str): return string(value)
        raw = json.dumps(value, allow_nan=False)
        masked, found = _redact_text(raw, contacts)
        for key, count in found.items(): counts[key] += count
        return json.dumps(masked, ensure_ascii=False) if masked != raw else raw

    try:
        masked = encode(value)
    except (ValueError, RecursionError):
        return _redact_text(text, contacts)
    # Keep whitespace, number spelling and source identity when unchanged.
    return (masked if any(counts.values()) else text), counts


class EgressPolicy:
    def __init__(self, redact=True):
        self._redact = redact
        self.redactions = dict.fromkeys(KINDS, 0)
        self._lock = threading.Lock()
        self.on_masked = None  # on_masked({kind: count}) after each text that had something masked; never the text

    def set_redact(self, on):
        self._redact = on

    def observed(self, text):
        return self._masked(text, True)

    def user_text(self, text):
        # The user's own phone numbers and emails are what the turn is about; only keys stay hidden.
        return self._masked(text, False)

    def _masked(self, text, contacts):
        if not self._redact:
            return text
        text, counts = redact(text, contacts)
        with self._lock:
            for key, count in counts.items():
                self.redactions[key] += count
        masked = {key: count for key, count in counts.items() if count}
        if masked and self.on_masked is not None:
            self.on_masked(masked)
        return text
