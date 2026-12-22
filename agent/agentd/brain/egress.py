"""Shared overlap checks and redaction for text sent to models."""
import base64
import binascii
import json
import re
import threading


# A secret, private, access or API key name may carry more name parts after it: `SECRET_KEY`, `api_key_v2`, `secretKey`.
# The parts are atomic so a long run of them cannot be split in exponentially many ways.
_SECRET_NAME = (r"(?i:(?:client[_-]?secret|secret|private[_-]?key|access[_-]?key|api[_-]?key)"
                r"(?:[_-][A-Za-z0-9]+|(?-i:(?<=[a-z0-9])[A-Z])[A-Za-z0-9]*)*+|"
                r"access[_-]?token|refresh[_-]?token|token|passwd|password|authorization)")
# A name starts at a word boundary or at a camel-case hump: `authToken`, `appSecret`.
_NAME_START = r"(?:(?<![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z]))"
_KEY = re.compile(
    # A named value: `password=…`, `api_key: …`, `"token": "…"`; an Authorization scheme is left to the branch below.
    # A capture may end inside a quoted value or its final escape: the value then runs to the end of the text.
    rf"(?P<named>(?:(?<![A-Za-z0-9])[\"']?|(?<=[a-z0-9])(?=[A-Z]))"
    rf"(?:(?P<authz>(?i:authorization))|{_SECRET_NAME})[\"']?[ \t]*[:=][ \t]*)"
    r"(?:(?P<quote>[\"'])(?P<quoted>(?:\\[\s\S]|(?!(?P=quote))[^\\])*)(?:(?P<close>(?P=quote))|\\?\Z)|"
    # Any other Authorization scheme (`Token`, `Digest`, `Negotiate`) is masked with its credential to the end of the line.
    r"(?!(?i:bearer|basic)[ \t])(?!\[已遮蔽:密钥\])[^\s,;\"'<>}]+(?(authz)(?:[ \t]+[^\r\n]*)?))|"
    # Outside an Authorization header a scheme word counts only before a credential-shaped value, so prose keeps it.
    r"(?P<bearer>(?P<auth>(?<![A-Za-z0-9])[\"']?(?i:authorization)[\"']?[ \t]*[:=][ \t]*)?"
    r"(?:(?P<basic>(?i:Basic))|(?i:Bearer))[ \t]+)"
    r"(?(auth)[^\s,;\"'<>]+|(?(basic)(?P<b64>[A-Za-z0-9+/]{4,}={0,2})|"
    r"(?=[A-Za-z0-9._~+/-]*?(?:[0-9]|[._~+/-][A-Za-z0-9]))[A-Za-z0-9._~+/-]+=*)(?![^\s,;\"'<>]))|"
    r"(?<![A-Za-z0-9_])(?:sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|"
    r"(?:gh[pos]_|github_pat_)[A-Za-z0-9_]+|"
    r"AKIA[A-Z0-9]{16}(?![A-Za-z0-9])|xox[abprs]-[A-Za-z0-9-]+|AGE-SECRET-KEY-1[0-9A-Z]+|"
    r"eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"
)
_EMAIL = re.compile(r"(?<![A-Za-z0-9.!#$%&'*+/=?^_`{|}~-])[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
                    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+")
_UUID = r"[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}"
_PHONE = re.compile(
    rf"(?P<uuid>{_UUID})|"
    r"(?P<hex32>(?<![0-9A-Za-z_])[0-9A-Fa-f]{32}(?![0-9A-Za-z_]))|"
    r"(?<![0-9A-Za-z_+])(?:\+[0-9](?:(?:[ -]*+\(?|\)[ -]*+)[0-9]){7,14}|"
    # Dots count only after the country code and area group and with no space after them, so `+1.25 -0.5` stays.
    r"(?P<dotted>\+[0-9]{1,3}(?:[ -]*+\([0-9]++\)[ -]*+|[ -]++|\.)[0-9]++(?:\.[0-9]++)++)|"
    r"(?:86[ -]*)?1[3-9](?:[ -]*[0-9]){9})(?:(?:x|ext)[0-9]+)?(?![0-9A-Za-z_])"
)
_HUNK = re.compile(r"^@@ -[0-9]", re.M)
# A block cut before its END line is masked to the end of the text.
# PGP armor names its private key `PGP PRIVATE KEY BLOCK`.
_PRIVATE_KEY = re.compile(r"-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY((?: BLOCK)?)-----[\s\S]*?"
                          r"(?:-----END \1PRIVATE KEY\2-----|\Z)")
_ID_CARD = re.compile(r"(?<![0-9A-Za-z_])[1-9][0-9]{16}[0-9Xx](?![0-9A-Za-z_])")
_SSN = re.compile(r"(?<![0-9A-Za-z_-])(?!000|666|9)[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}(?![0-9A-Za-z_-])")
# Card numbers start with 2-6, so millisecond timestamps (1…) and mobiles with 86 do not reach the Luhn check.
_CARD = re.compile(rf"(?<![0-9A-Za-z_+-])(?!{_UUID})[2-6](?:[ -]?[0-9]){{12,18}}(?![0-9A-Za-z_])")
_ID_WEIGHTS = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
KINDS = ("key", "email", "phone", "private_key", "card", "id_card", "ssn")


def _luhn(digits):
    total = 0
    for i, digit in enumerate(reversed(digits)):
        value = int(digit) * (2 if i % 2 else 1)
        total += value - 9 if value > 9 else value
    return total % 10 == 0


def _id_check(value):
    # GB 11643: the 18th character is the weighted sum of the first 17 digits mod 11, mapped through 10X98765432.
    return "10X98765432"[sum(int(d) * w for d, w in zip(value, _ID_WEIGHTS)) % 11] == value[17].upper()


def _basic_credential(value):
    # Basic credentials are base64 of `user:password`; a word like `concepts` only looks like base64.
    try:
        return ':' in base64.b64decode(value, validate=True).decode('utf-8')
    except (binascii.Error, UnicodeDecodeError):
        return False


def _redact_text(text, contacts=True):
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
        if match.group('named') is not None:
            quote = match.group('quote') or ''
            if quote and match.group('quoted') == '[已遮蔽:密钥]':
                return match.group()
            counts["key"] += 1
            return match.group('named') + quote + "[已遮蔽:密钥]" + (match.group('close') or '')
        prefix = match.group('bearer') or ''
        if prefix and match.group()[len(prefix):] == '[已遮蔽:密钥]':
            return match.group()
        if match.group('b64') is not None and not _basic_credential(match.group('b64')):
            return prefix + _KEY.sub(key, match.group('b64'))
        counts["key"] += 1
        return prefix + "[已遮蔽:密钥]"

    def email(match):
        counts["email"] += 1
        return "[已遮蔽:邮箱]"

    def phone(match):
        value = match.group()
        if match.group('uuid') or match.group('hex32'):
            return value
        if match.group('dotted') and not 8 <= sum(c.isdigit() for c in match.group('dotted')) <= 15:
            return value
        # In a unified diff a line of `+digits` is an added line, not a phone number.
        if diff and value[0] == '+' and value[1:].isdigit() and match.string[match.start() - 1:match.start()] == '\n':
            return value
        counts["phone"] += 1
        return "[已遮蔽:电话]"

    if '-----BEGIN ' in text: text = _PRIVATE_KEY.sub(private_key, text)
    text = _KEY.sub(key, text)
    if not contacts:
        return text, counts
    # A local-part run can only start at its boundary. Trying every suffix of
    # a long code/base64 token was quadratic and held the interpreter/GIL.
    if '@' in text: text = _EMAIL.sub(email, text)
    # Before the phone rule, which would take a run of 11 digits inside a longer number.
    text = _ID_CARD.sub(checked("id_card", "身份证", _id_check), text)
    text = _SSN.sub(checked("ssn", "社会安全号", lambda value: True), text)
    text = _CARD.sub(checked("card", "银行卡", lambda value: _luhn(re.sub(r"[ -]", "", value))), text)
    diff = _HUNK.search(text) is not None
    return _PHONE.sub(phone, text), counts


# The plain-text rule's name boundary: `csrf_token` and `x-api-key` count, `token_count` and `mytoken` do not.
_SECRET_MEMBER = re.compile(rf"{_NAME_START}{_SECRET_NAME}\Z")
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
