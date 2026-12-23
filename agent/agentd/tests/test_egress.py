import base64
import json
from pathlib import Path
import random
import re
import sys
import subprocess
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

SHARED_CASES = Path(__file__).resolve().parents[3] / "protocol/C10-shared-files/fixtures/redaction-cases.json"
SEEDS = range(8)
PLANTED_PER_SEED = 500
PLAIN_PER_SEED = 120

# What may stand right before and after a planted value. Two letters or digits that touch leave no boundary to find, so
# only an address takes them; a hyphen joins an SSN into a longer code, so an SSN takes none.
BEFORE = ["", " ", "\n", "，", ",", ".", ":", "（", "(", "'", '"', "卡号", "2 ", "12 ", "345 ", "2\n", "12，", "Qty 2 "]
AFTER = ["", " ", "\n", "，", ".", ")", "）", "'", '"', "元", " 2", " 12", " 345", "\n2", "，345"]
HYPHENED = (["2-", "345-"], ["-2", "-345"])
GLUED = ["x", "12"]
FILLERS = ["the report", "今天的进度", "ok", "会议纪要", "v1.2.3", "2026-12-20", "10:30", "参见 README.md", "1734567890123",
           "94ecc1f3-7678-4a0b-9736-c15881642072"]
# Text redaction leaves as it is, the numbers among it most of all.
PLAIN = ["12345678901234567890", "991380013800099", "1.2.3", "sk-short", "今天一起看看进度。", "+1234567", "+1234567890123456",
         "(415) 555-2671", "+1.5x", "1.2.3.4", "(2026) 12.22", "+1.25 -0.5 3.75 4.0", "+1.2.3",
         "+1.2.3.4.5.6.7.8.9.0.1.2.3.4.5.6", "4111 1111 1111 1112", "token_count=5", "secretary: Alice",
         "the basic idea is arithmetic", "Meeting 10 20 30 40 50", "2026-11-20T10:00 report", "@MainActor", "C++17",
         "UTC+0800", "x86_64", "21808263-4061-4375-b1eb-fe27eea55af9", "192.168.1.20", "¥1,234,567.89",
         "the bearer bonds were sold", "Bearer tokens are sent in a header", "api_key=<YOUR_API_KEY>", "sk-folding-cube",
         "commit 9f3040970d8b64c9fc83c073fab7eee7909bbe62", "Enter your password:\nThen click OK",
         "Password:\n    Then click OK", "the TOPSECRET stamp",
         "PASSWORDLESS=1", "password=<your password here>", 'class WithToken:\n    """The relay."""'] + [
            f"-----BEGIN {label}-----{nl}mQENBGfakeArmorBody{nl}-----END {label}-----"
            for label in ("PUBLIC KEY", "PGP PUBLIC KEY BLOCK", "CERTIFICATE", "PGP MESSAGE", "PGP SIGNATURE")
            for nl in ("\n", "\r\n")]


def _digits(rng, n):
    return "".join(rng.choice("0123456789") for _ in range(n))


def _word(rng, alphabet, low, high):
    return "".join(rng.choice(alphabet) for _ in range(rng.randint(low, high)))


def _grouped(rng, value, sizes):
    seps = rng.choice([" ", "-", None])
    parts, at = [], 0
    for size in sizes:
        parts.append(value[at:at + size])
        at += size
    return parts[0] + "".join((seps or rng.choice(" -")) + part for part in parts[1:])


def _card(rng):
    length = rng.choice([13, 14, 15, 16, 16, 16, 19])
    body = rng.choice("23456") + _digits(rng, length - 2)
    check = next(d for d in "0123456789" if _luhn_ok(body + d))
    value = rng.choice([body + check] * 4 + ["4111111111111111", "5500000000000004", "340000000000009"])
    layouts = {13: [[4, 4, 4, 1]], 14: [[4, 6, 4], [4, 4, 4, 2]], 15: [[4, 6, 5], [4, 4, 4, 3]], 16: [[4, 4, 4, 4]],
               19: [[4, 4, 4, 4, 3]]}[len(value)]
    return value if rng.random() < 0.3 else _grouped(rng, value, rng.choice(layouts))


def _luhn_ok(digits):
    total = sum(int(d) for d in digits[-1::-2]) + sum(int(c) for d in digits[-2::-2] for c in str(int(d) * 2))
    return total % 10 == 0


def _id_card(rng):
    body = rng.choice("123456789") + _digits(rng, 16)
    weights = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
    value = body + "10X98765432"[sum(int(d) * w for d, w in zip(body, weights)) % 11]
    value = value.lower() if rng.random() < 0.1 else value
    sep = rng.choice(["", " ", "-"])
    return value[:6] + sep + value[6:14] + sep + value[14:]


def _ssn(rng):
    return f"{rng.choice([n for n in range(1, 900) if n != 666]):03d}-{rng.randint(1, 99):02d}-{rng.randint(1, 9999):04d}"


def _phone(rng):
    if rng.random() < 0.5:
        value = "1" + rng.choice("3456789") + _digits(rng, 9)
        value = value if rng.random() < 0.4 else _grouped(rng, value, [3, 4, 4])
        return rng.choice(["", "", "86 ", "86-", "+86 "]) + value
    code, area, mid, end = rng.choice(["1", "44", "86", "33"]), _digits(rng, 3), _digits(rng, 3), _digits(rng, 4)
    return rng.choice([f"+{code} {area} {mid} {end}", f"+{code}-{area}-{mid}-{end}", f"+{code} ({area}) {mid}-{end}",
                       f"+{code}{area}{mid}{end}", f"+{code}.{area}.{mid}.{end}"])


def _email(rng):
    local = _word(rng, "abcdefghijklmnopqrstuvwxyz0123456789", 1, 6) + rng.choice(
        ["", "." + _word(rng, "abcdefghijklmnopqrstuvwxyz", 1, 5), "_x", "+tag", "-1", "%2"])
    domain = _word(rng, "abcdefghijklmnopqrstuvwxyz0123456789", 2, 8) + rng.choice(["", "-mail", ".mail"])
    return f"{local}@{domain}.{_word(rng, 'abcdefghijklmnopqrstuvwxyz', 2, 6)}"


def _key(rng):
    """A key and the parts of it that must not reach a model."""
    alnum = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    letters = alnum[:52]
    value = _word(rng, alnum, 9, 15) + rng.choice("0123456789")
    other = _word(rng, alnum, 9, 15) + rng.choice("0123456789")
    name = rng.choice(["password", "passwd", "token", "api_key", "client_secret", "SECRET_KEY", "authToken",
                       "access_token", "AWS_SECRET_ACCESS_KEY"])
    kind = rng.randrange(14)
    if kind == 0:
        return f"{name}{rng.choice(['=', ': ', ' = ', ':'])}{value}", [value]
    if kind == 10:
        # A quoted value keeps its quotes; it may run over a line.
        quote = rng.choice("\"'")
        return f"{name}{rng.choice(['=', ': ', ' = '])}{quote}{value}{rng.choice(['', ' ', chr(10)])}{other}{quote}", \
            [value, other]
    if kind == 11:
        # A scheme word stays and its credential goes, whatever its shape after a secret name.
        word = _word(rng, letters, 12, 20)
        basic = base64.b64encode(f"{_word(rng, letters, 3, 8)}:{value}".encode()).decode()
        return rng.choice([(f"Bearer {value}.{other}", [value, other]), (f"Bearer {word.lower()}_{value}", [value]),
                           (f"Basic {basic}", [basic]), (f"Authorization: Bearer {word}", [word]),
                           (f"Authorization: Basic {basic}", [basic]), (f"{name}: Bearer {word}", [word]),
                           (f"{name}: Basic {word}", [word])])
    if kind == 12:
        # Any other Authorization scheme goes to the end of the line, with a quote opened there to its close.
        return rng.choice([(f"Authorization: Token {value}", [value]),
                           (f'Authorization: Token {value} password="{other}\n{value[::-1]}"', [value, other, value[::-1]])])
    if kind == 13:
        return f"{name}={value}<{other}>", [value, other]
    if kind == 1:
        label, block = rng.choice([("", ""), ("RSA ", ""), ("EC ", ""), ("OPENSSH ", ""), ("PGP ", " BLOCK")])
        nl = rng.choice(["\n", "\r\n"])
        body = [_word(rng, alnum + "+/", 16, 40) for _ in range(rng.randint(1, 3))]
        head = f"-----BEGIN {label}PRIVATE KEY{block}-----{nl}" + rng.choice(["", f"Comment: fake{nl}{nl}"])
        return head + nl.join(body) + f"{nl}-----END {label}PRIVATE KEY{block}-----", body
    token = rng.choice([f"ghp_{value}{value}", f"gho_{value}", rng.choice(["ghu_", "ghr_"]) + value,
                        f"github_pat_{value}_{value}", f"sk-{value}{value}", f"sk-ant-api03-{value}",
                        f"AKIA{_word(rng, '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 16, 16)}", f"xoxb-{_digits(rng, 6)}-{value}",
                        f"eyJ{value}.eyJ{value}.{value}",
                        f"AGE-SECRET-KEY-1{_word(rng, '0123456789ACDEFGHJKLMNPQRSTUVWXYZ', 58, 58)}"])
    return token, [token]


def planted_text(rng):
    """Text with secrets of every kind in every neighbourhood, and each planted value as the kind, its text and the
    parts of it that must not stay."""
    pieces, planted = [], []
    for _ in range(rng.randint(1, 4)):
        if rng.random() < 0.5:
            pieces.append((None, rng.choice(FILLERS)))
        kind = rng.choice(["card", "card", "id_card", "ssn", "phone", "phone", "email", "key"])
        if kind == "key":
            value, parts = _key(rng)
        else:
            value = {"card": _card, "id_card": _id_card, "ssn": _ssn, "phone": _phone, "email": _email}[kind](rng)
            parts = [value]
        before, after = list(BEFORE), list(AFTER)
        if kind != "ssn":
            before, after = before + HYPHENED[0], after + HYPHENED[1]
        if kind == "email":
            before, after = before + GLUED, after + GLUED
        planted.append((kind, value, parts))
        pieces.append((kind, rng.choice(before) + value + rng.choice(after)))
    return _joined(rng, pieces), planted


def plain_text(rng):
    pieces = [rng.choice(PLAIN + FILLERS) for _ in range(rng.randint(1, 5))]
    if rng.random() < 0.3:
        # Order numbers of the length of a card, not starting as one does.
        pieces.append(rng.choice(["订单号 ", "order #"]) + rng.choice("789") + _digits(rng, rng.randint(11, 16)))
    rng.shuffle(pieces)
    return _joined(rng, [(None, piece) for piece in pieces], plain=True)


def _joined(rng, pieces, plain=False):
    text, last = "", None
    for kind, piece in pieces:
        # Two words or numbers that touch would be one, and a word right before `+` is a time zone or an expression;
        # a number list joined by spaces could pass a card check.
        if text and re.match(r"[0-9A-Za-z_]", text[-1]) and re.match(r"[0-9A-Za-z_]", piece[0]) \
                or text and re.match(r"[A-Za-z_]", text[-1]) and piece[0] == "+":
            text += "，" if plain and text[-1].isdigit() and piece[0].isdigit() else rng.choice([" ", "，", " / "])
        elif text and plain:
            text += rng.choice([" / ", "，", "\n"])
        elif text:
            # Only values of one kind are written together: a key's value or an address takes the nearest digits of a
            # number of another kind glued to it by punctuation, which redaction does not undo.
            text += rng.choice(["", " ", "\n", "，"] if kind == last and kind is not None else [" ", "\n", "，"])
        text += piece
        last = kind
    # A text that opens as JSON is redacted member by member; its markers open with `[` too.
    return text if text[:1] not in "{[" else "> " + text


MARKER = re.compile(r"\[已遮蔽:(?:密钥|邮箱|电话|私钥|银行卡|身份证|社会安全号)\]")
LABELS = ("密钥", "邮箱", "电话", "私钥", "银行卡", "身份证", "社会安全号")
# Characters Python's re and the shell's JavaScript read apart, and look-alikes of name letters.
READ_APART = ["\ufeff", "\x1c", "\x1d", "\x1e", "\x1f", "\x85", "\u2028", "\u0130", "\u0131", "\u017f", "\u212a", "\u3000",
              "\u00a0", "\u200b", "\uff1a", "\uff1d", "\U0001F600"]


def read_apart(rng, text):
    """`text` with one to three of READ_APART put in at random places."""
    for _ in range(rng.randint(1, 3)):
        at = rng.randrange(len(text) + 1)
        text = text[:at] + rng.choice(READ_APART) + text[at:]
    return text


def masks_more(first, masked):
    """Whether `masked` is `first` with runs of characters outside markers each replaced by a marker, every marker of
    `first` kept where it stood."""
    def tokens(text):
        out, pos = [], 0
        for mark in MARKER.finditer(text):
            out += list(text[pos:mark.start()]) + [mark.group()]
            pos = mark.end()
        return out + list(text[pos:])
    a, b = tokens(first), tokens(masked)
    seen, todo = set(), [(0, 0, False)]
    while todo:
        state = todo.pop()
        if state in seen:
            continue
        seen.add(state)
        i, j, eating = state
        if i == len(a) and j == len(b):
            return True
        plain = i < len(a) and len(a[i]) == 1
        if eating and plain:
            todo.append((i + 1, j, True))
        if i < len(a) and j < len(b) and a[i] == b[j]:
            todo.append((i + 1, j + 1, False))
        if plain and j < len(b) and len(b[j]) > 1:
            todo.append((i + 1, j + 1, True))
    return False


def leaks(masked, planted):
    """The planted parts still in the masked text, and any six original digits of a number in a row."""
    found = [part for _, _, parts in planted for part in parts if part in masked]
    # The fillers' own numbers are no planted digits.
    masked = re.sub("|".join(re.escape(filler) for filler in FILLERS if re.search("[0-9]", filler)), "|", masked)
    runs = ["".join(re.findall(r"[0-9]", run)) for run in re.findall(r"[0-9](?:[ -]?[0-9])*", masked)]
    for kind, value, _ in planted:
        digits = re.sub(r"[^0-9]", "", value)
        if kind in ("card", "id_card", "ssn", "phone"):
            found += [digits[i:i + 6] for i in range(len(digits) - 5) if any(digits[i:i + 6] in run for run in runs)][:1]
    return found


class RedactTest(unittest.TestCase):
    def test_the_shared_redaction_cases_the_shells_redactText_runs_too(self):
        from brain.egress import redact
        shared = json.loads(SHARED_CASES.read_text(encoding="utf-8"))
        for case in shared["cases"]:
            with self.subTest(case["name"]):
                self.assertEqual(redact(case["text"])[0], case["redacted"])
        for text, redacted in shared["generated"]["cases"]:
            self.assertEqual(redact(text)[0], redacted, text)

    def test_every_planted_secret_is_masked_plain_text_stays_and_a_second_pass_changes_nothing(self):
        from brain.egress import redact
        for seed in SEEDS:
            rng = random.Random(seed)
            for n in range(PLANTED_PER_SEED):
                text, planted = planted_text(rng)
                masked = redact(text)[0]
                self.assertEqual(leaks(masked, planted), [], f"seed {seed} text {n}: {text!r} -> {masked!r}")
                self.assertEqual(redact(masked)[0], masked, f"seed {seed} text {n}: {text!r}")
            for n in range(PLAIN_PER_SEED):
                text = plain_text(rng)
                self.assertEqual(redact(text)[0], text, f"seed {seed} plain text {n}")

    def test_the_first_pass_leaves_each_text_as_the_shared_first_pass_cases_have_it(self):
        from brain.egress import _first_pass
        for text, first in json.loads(SHARED_CASES.read_text(encoding="utf-8"))["first_pass"]["cases"]:
            self.assertEqual(_first_pass(text)[0], first, text)

    def test_the_second_pass_only_replaces_text_the_first_left_in_view_with_markers(self):
        from brain.egress import _first_pass, _redact_text, _second_pass
        rng = random.Random(20261222)
        texts = [text for text, _ in json.loads(SHARED_CASES.read_text(encoding="utf-8"))["first_pass"]["cases"]]
        texts += [read_apart(rng, text) for text in texts] + [planted_text(rng)[0] for _ in range(300)]
        for text in texts:
            for contacts in (True, False):
                first = _first_pass(text, contacts)[0]
                masked = _redact_text(text, contacts)[0]
                self.assertEqual(masked, _second_pass(first, contacts)[0], text)
                self.assertTrue(masks_more(first, masked), f"{text!r}: {first!r} -> {masked!r}")

    def test_a_marker_alone_passes_the_second_pass_unchanged(self):
        from brain.egress import KINDS, _second_pass
        for label in LABELS:
            marker = f"[已遮蔽:{label}]"
            self.assertEqual(_second_pass(marker), (marker, dict.fromkeys(KINDS, 0)))
            self.assertEqual(_second_pass(marker * 2 + " " + marker), (marker * 2 + " " + marker, dict.fromkeys(KINDS, 0)))

    def test_a_value_glued_to_a_bearer_credential_is_masked_once_and_counted_as_written(self):
        from brain.egress import redact
        zero = {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}
        masked, counts = redact("token: Bearer abc123_TOKEN = 'x'")
        self.assertEqual(masked, "token: Bearer [已遮蔽:密钥] = '[已遮蔽:密钥]'")
        self.assertEqual(counts, {**zero, "key": 2})
        self.assertEqual(redact(masked), (masked, zero))
        # A key value the first pass masks may take a private key it masked before; only the markers left count.
        masked, counts = redact("token = 7o20iOY{-----BEGIN PRIVATE KEY-----\nyJC1vCYf\n-----END PRIVATE KEY----- ")
        self.assertEqual(masked, "token = [已遮蔽:密钥] ")
        self.assertEqual(counts, {**zero, "key": 1})
        # A block holding a marker leaves as many markers as it came with, and still counts, so JSON goes out masked.
        masked, counts = redact(json.dumps({"data": "-----BEGIN PRIVATE KEY-----\nab[已遮蔽:私钥]cd\n-----END PRIVATE KEY-----"}))
        self.assertEqual(json.loads(masked), {"data": "[已遮蔽:私钥]"})
        self.assertEqual(counts, {**zero, "private_key": 1})

    def test_counts_are_the_markers_written_over_generated_text(self):
        from brain.egress import KINDS, _redact_text
        rng = random.Random(7)
        texts = [text for text, _ in json.loads(SHARED_CASES.read_text(encoding="utf-8"))["first_pass"]["cases"]]
        for text in texts + [read_apart(rng, text) for text in texts]:
            masked, counts = _redact_text(text)
            for kind, label in zip(KINDS, LABELS):
                self.assertEqual(masked.count(f"[已遮蔽:{label}]"), counts[kind], f"{text!r} -> {masked!r}")

    def test_json_redaction_preserves_escapes_and_is_idempotent(self):
        from brain.egress import redact
        value = {'tool_response': 'before\nalice@example.com\tBearer secret-value\nEND',
                 'tool_input': {'command': 'print("Bearer secret-value")'},
                 'phone': 13800138000}
        masked, counts = redact(json.dumps(value))
        parsed = json.loads(masked)
        self.assertEqual(parsed['tool_response'], 'before\n[已遮蔽:邮箱]\tBearer [已遮蔽:密钥]\nEND')
        self.assertEqual(parsed['tool_input']['command'], 'print("Bearer [已遮蔽:密钥]")')
        self.assertEqual(parsed['phone'], '[已遮蔽:电话]')
        self.assertEqual(counts, {'key':2, 'email':1, 'phone':1,'private_key':0,'card':0,'id_card':0,'ssn':0})
        self.assertEqual(redact(masked), (masked, {'key':0, 'email':0, 'phone':0,'private_key':0,'card':0,'id_card':0,'ssn':0}))

    def test_nested_json_and_duplicate_or_masked_keys_keep_every_member(self):
        from brain.egress import redact
        nested = json.dumps({'email': 'alice@example.com', 'tail':'END'})
        masked, _ = redact(json.dumps({'response': nested}))
        self.assertEqual(json.loads(json.loads(masked)['response']), {'email':'[已遮蔽:邮箱]', 'tail':'END'})
        raw = '{"alice@example.com":1,"bob@example.com":2,"same":3,"same":4}'
        pairs = json.loads(redact(raw)[0], object_pairs_hook=list)
        self.assertEqual(pairs, [('[已遮蔽:邮箱]',1),('[已遮蔽:邮箱]',2),('same',3),('same',4)])
        unchanged = ' { "value" : [1.00, "@MainActor", "END"] } '
        self.assertEqual(redact(unchanged)[0], unchanged)
        # Escaped newline/tab prefixes are transport, not email local-parts.
        code = json.dumps({'output':'line\n@Example.actor\t@Other.annotation\nEND'})
        self.assertEqual(redact(code), (code, {'key':0,'email':0,'phone':0,'private_key':0,'card':0,'id_card':0,'ssn':0}))

    def test_long_code_tokens_do_not_stall_collection_or_lose_body(self):
        from support import HANG
        code="""from brain.egress import redact
n=400000
body='A'*n+' alice@example.com '+'B'*n
masked,counts=redact(body)
assert masked=='A'*n+' [已遮蔽:邮箱] '+'B'*n
assert counts=={'key':0,'email':1,'phone':0,'private_key':0,'card':0,'id_card':0,'ssn':0}
import json
encoded=json.dumps({'tool_response':body,'tail':'END'})
masked,counts=redact(encoded)
assert json.loads(masked)=={'tool_response':'A'*n+' [已遮蔽:邮箱] '+'B'*n,'tail':'END'}
assert counts=={'key':0,'email':1,'phone':0,'private_key':0,'card':0,'id_card':0,'ssn':0}
print('complete long body and email redaction verified')
"""
        result=subprocess.run([sys.executable,'-c',code],cwd=Path(__file__).resolve().parents[1],
            text=True,capture_output=True,timeout=HANG, encoding="utf-8")
        self.assertEqual(result.returncode,0,result.stderr)

    def test_keys_emails_and_phones(self):
        from brain.egress import redact
        samples = {
            "key": ["sk-ant-api03-abcdef", "sk-" + "a" * 20, "ghp_abcdef", "gho_abcdef",
                    "ghs_abcdef", "github_pat_abcdef", "AKIA1234567890ABCDEF", "xoxa-123-abc",
                    "xoxb-123-abc", "xoxp-123-abc", "xoxr-123-abc", "xoxs-123-abc",
                    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature", "Bearer secret-value",
                    "AGE-SECRET-KEY-1QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LQPZRY9X8GF2TVDW0S3JN54KH"],
            "email": ["alice+work@example.com", "deploy@10.0.0.12"],
            "phone": ["13800138000", "+86 138 0013 8000", "86-138-0013-8000", "+1-212-555-0123",
                      "+12345678", "+123456789012345", "+1 (415) 555-2671", "+1(415)555-2671",
                      "+44 (0)20 7946 0958", "+1.415.555.2671", "+33.1.23.45.67.89", "+44 20.7946.0958",
                      "+1 (415) 555.2671", "１３８００１３８０００", "＋８６　１３８－００１３－８０００"],
            "private_key": ["-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK+/=\nabcDEF==\n-----END RSA PRIVATE KEY-----",
                            "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----",
                            "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n",
                            "-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGfakeKEYbody\n",
                            "PuTTY-User-Key-File-2: ssh-rsa\nEncryption: none\nComment: rsa-key\nPublic-Lines: 1\nAAAAB3Nz\n"
                            "Private-Lines: 1\nAAABAQCK\nPrivate-MAC: 6e7c1f0e9a",
                            "PuTTY-User-Key-File-3: ssh-ed25519\r\nEncryption: none\r\nPrivate-Lines: 1\r\nAAAAIGx0"],
            "card": ["4111 1111 1111 1111", "4111-1111-1111-1111", "4111111111111111", "378282246310005",
                     "6222021234567890128", "４１１１ １１１１ １１１１ １１１１"],
            "id_card": ["11010519491231002X", "11010519491231002x", "１１０１０５１９４９１２３１００２Ｘ"],
            "ssn": ["123-45-6789"],
        }
        labels = {"key": "密钥", "email": "邮箱", "phone": "电话", "private_key": "私钥", "card": "银行卡",
                  "id_card": "身份证", "ssn": "社会安全号"}
        for kind, values in samples.items():
            for value in values:
                with self.subTest(value=value):
                    masked, counts = redact(value)
                    prefix = "Bearer " if value.startswith("Bearer ") else ""
                    self.assertEqual(masked, prefix + f"[已遮蔽:{labels[kind]}]")
                    self.assertEqual(counts, {key: int(key == kind) for key in labels})
        # A number right after a letter or an escaped line break, and a diff's added line of a Chinese mobile.
        for given, sent in (("abc+16623666926", "abc[已遮蔽:电话]"), ("abc3692-394135-6132", "abc[已遮蔽:银行卡]"),
                            ('"x\\n13800138000"', '"x\\n[已遮蔽:电话]"'),
                            ("@@ -1,2 +1,2 @@\n+13800138000", "@@ -1,2 +1,2 @@\n[已遮蔽:电话]")):
            with self.subTest(value=given):
                self.assertEqual(redact(given)[0], sent)
        for kept in ("abc13800138000", "react@18.2.0", "共 １２３ 元", "@@ -1,2 +1,2 @@\n+12345678"):
            with self.subTest(value=kept):
                self.assertEqual(redact(kept)[0], kept)
        # A scheme after an escaped line break.
        self.assertNotIn("8pLmQ2vR7sT9uW1xY3zA5bCd", redact("x\\nBearer 8pLmQ2vR7sT9uW1xY3zA5bCd")[0])
        # A + that is a space in a URL's query stays.
        for kept in ("https://example.com/s?q=foo+592442350&page=2",):
            with self.subTest(value=kept):
                self.assertEqual(redact(kept)[0], kept)

    def test_named_secret_values_and_basic_credentials(self):
        from brain.egress import redact
        cases = {
            "password=hunter2xyz": "password=[已遮蔽:密钥]",
            "api_key: abcdefghij123": "api_key: [已遮蔽:密钥]",
            "token=abcdef123456 next": "token=[已遮蔽:密钥] next",
            "csrf_token=abc123": "csrf_token=[已遮蔽:密钥]",
            "Authorization: Basic dXNlcjpwYXNz": "Authorization: Basic [已遮蔽:密钥]",
            "Authorization: Bearer abc.def": "Authorization: Bearer [已遮蔽:密钥]",
            "secret = 'two words'": "secret = '[已遮蔽:密钥]'",
            '"refresh_token": "r-1", "n": 2': '"refresh_token": "[已遮蔽:密钥]", "n": 2',
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, expected)
                self.assertEqual(counts, {"key": 1, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
                self.assertEqual(redact(masked), (masked, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

    def test_prefixed_and_suffixed_secret_names_are_masked(self):
        from brain.egress import redact
        cases = {
            "SECRET_KEY=abcd1234efgh": "SECRET_KEY=[已遮蔽:密钥]",
            "PRIVATE_KEY=abc": "PRIVATE_KEY=[已遮蔽:密钥]",
            "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY":
                "AWS_SECRET_ACCESS_KEY=[已遮蔽:密钥]",
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, expected)
                self.assertEqual(counts, {"key": 1, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
        for value in ("token_count=5", "secretary: Alice"):
            with self.subTest(value=value):
                self.assertEqual(redact(value), (value, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

    def test_camel_case_secret_names_are_masked(self):
        from brain.egress import redact
        cases = {
            "authToken=abc123xyz": "authToken=[已遮蔽:密钥]",
            "appSecret=hunter22": "appSecret=[已遮蔽:密钥]",
            "secretKey=abc": "secretKey=[已遮蔽:密钥]",
            "apiSecret: s1 next": "apiSecret: [已遮蔽:密钥] next",
            "awsSecretAccessKey=wJalr": "awsSecretAccessKey=[已遮蔽:密钥]",
            '{"botToken":"123:ABCdef"} tail': '{"botToken":"[已遮蔽:密钥]"} tail',
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, expected)
                self.assertEqual(counts, {"key": 1, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
        masked, counts = redact(json.dumps({"botToken": "123:ABCdef", "sessionToken": "s", "maxTokens": 3}))
        self.assertEqual(json.loads(masked), {"botToken": "[已遮蔽:密钥]", "sessionToken": "[已遮蔽:密钥]", "maxTokens": 3})
        self.assertEqual(counts["key"], 2)

    def test_authorization_with_any_scheme_is_masked_to_the_end_of_the_line(self):
        from brain.egress import redact
        cases = {
            "Authorization: Token abcdef1234secret": "Authorization: [已遮蔽:密钥]",
            "Authorization: Negotiate YIIabc\nnext": "Authorization: [已遮蔽:密钥]\nnext",
            'Authorization: Digest username="bob", response="6629fae49393a053"\r\nHost: x':
                "Authorization: [已遮蔽:密钥]\r\nHost: x",
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, expected)
                self.assertEqual(counts, {"key": 1, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
                self.assertEqual(redact(masked), (masked, dict.fromkeys(counts, 0)))

    def test_credentials_written_across_lines_glued_or_after_odd_spaces_are_masked(self):
        # The shell's attention.test.ts runs these through redactText too, and the shared cases hold more of each.
        from brain.egress import redact
        cases = {
            'x {\n  "password":\n    "hunter22secret"\n}': 'x {\n  "password":\n    "[已遮蔽:密钥]"\n}',
            "password:\u00a0hunter22secret": "password:\u00a0[已遮蔽:密钥]",
            "Authorization: Bearer\n abcdef0123456789xyz": "Authorization: Bearer\n [已遮蔽:密钥]",
            "Authorization: Token\n\tabc123secret": "Authorization: [已遮蔽:密钥]",
            "DBPASSWORD=hunter22": "DBPASSWORD=[已遮蔽:密钥]",
            "DBPASSWORD: hunter22": "DBPASSWORD: [已遮蔽:密钥]",
            "mytoken=abc123": "mytoken=[已遮蔽:密钥]",
            "AWSSECRETACCESSKEY=1234": "AWSSECRETACCESSKEY=[已遮蔽:密钥]",
            "PASSWORD=<actual-secret": "PASSWORD=[已遮蔽:密钥]",
            "password=abc；xyz": "password=[已遮蔽:密钥]",
            "password:\nhunter2xyz": "password:\n[已遮蔽:密钥]",
            "Enter your password:\n  Hunter2abc then OK": "Enter your password:\n  [已遮蔽:密钥] then OK",
            "  api_key:\n    correcthorse\nnext": "  api_key:\n    [已遮蔽:密钥]\nnext",
            'db:\n  password:\n    "s3cr3t pass"': 'db:\n  password:\n    "[已遮蔽:密钥]"',
            "Authorization:\nToken abcdef123456\nHost: x": "Authorization:\n[已遮蔽:密钥]\nHost: x",
            "密码：\nAbc123456": "密码：\n[已遮蔽:密钥]",
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, expected)
                self.assertEqual(counts, {"key": 1, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
                self.assertEqual(redact(masked), (masked, dict.fromkeys(counts, 0)))
        for value in ("Password:\n    Then click OK", "PASSWORDLESS=1", "Password:\nForgot password?",
                      "class AuthToken:\n    pass", "密码：\n请联系管理员", "token:\n  type: oauth2",
                      "password=<your password here>", "api_key=<YOUR_API_KEY>"):
            with self.subTest(value=value):
                self.assertEqual(redact(value)[0], value)

    def test_an_international_number_with_a_dot_in_its_last_group_is_masked_whole(self):
        from brain.egress import redact
        for value in ("+1 2025550.123", "+44 12345678.901", "+1 415 555 2671.5", "+44 20 7946 0958.25"):
            with self.subTest(value=value):
                self.assertEqual(redact(value), ("[已遮蔽:电话]", {"key": 0, "email": 0, "phone": 1, "private_key": 0,
                                                                  "card": 0, "id_card": 0, "ssn": 0}))
        for value in ("+1.25 -0.5 3.75 4.0", "+1.2.3.4.5.6.7.8.9.0.1.2.3.4.5.6"):
            with self.subTest(value=value):
                self.assertEqual(redact(value)[0], value)

    def test_every_rule_stays_linear_on_a_long_line(self):
        code = """import time
from brain.egress import redact
n = 200000
for body in ('aB' * (n // 2), 'secret_' + 'aB' * (n // 2), 'Authorization: Token ' + 'a ' * (n // 2),
             'xToken' * (n // 6), 'Authorization: Token x ' * (n // 23),
             '+1.(2)3 ' * (n // 8), '+1' + '.1(2)' * (n // 5), '+1 ' + '(1) ' * (n // 4),
             'SECRET-KEY-' * (n // 11), 'api_key_' * (n // 8), 'secretKey' * (n // 9),
             ''.join('0123456789 '[i * 7919 % 11] for i in range(n)), '@.' * (n // 2), '4111 ' * (n // 5),
             '+1 415 555 2671' * (n // 15), 'a@example.com.' * (n // 14),
             'Bearer ' + 'a' * n, 'Bearer a.' * (n // 9), 'Basic ' + 'A' * n, 'token: Bearer ' * (n // 14),
             'Authorization: Token a="' * (n // 24), 'Authorization: Token ' + ' a="b"' * (n // 6),
             'Authorization: Token x ' + "'" + 'a\\\\n' * (n // 4), 'password=' + 'a<' * (n // 2), 'ghu_' * (n // 4),
             'DB' * (n // 2) + '=', 'DBPASSWORD' * (n // 10), 'Authorization: ' + 'a' * n, 'Authorization: ' + 'a\\n ' * (n // 3),
             'password=' + 'a；' * (n // 2), 'password=<' + 'a' * n, '"password":' + '\\n' * n, '+1 2' + '.2' * (n // 2),
             '+12345678' + '.2' * (n // 2) + 'a', '://a:' * (n // 5), '://' + 'a:' * (n // 2), '://a:' + '@' * n + '/',
             '密码：' * (n // 3), '密码：' + 'a' * n + '位', '密码是' + ' ' * n, '密码："' * (n // 4), 'hf_' * (n // 3), 'glpat-' * (n // 6),
             '１－' * (n // 2), 'a+1' * (n // 3), 'password=a，' + '[已遮蔽:电话]' * (n // 9)):
    start = time.monotonic()
    redact(body)
    assert time.monotonic() - start < 1, body[:30]
print('linear')
"""
        result = subprocess.run([sys.executable, '-c', code], cwd=Path(__file__).resolve().parents[1],
                                text=True, capture_output=True, timeout=10, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_next_line_and_putty_rules_stay_linear_on_a_long_line(self):
        # The rules for a value on the line after its label, and the PuTTY key file, on their worst 200 000 characters:
        # each under the second the older rules get above, the run under the same ten seconds.
        code = """import time
from brain.egress import redact
n = 200000
for body in ('password:\\n' * (n // 10), 'password:' + '\\n' * n + ',', 'token:\\n' + 'a' * n, '密码：\\n' + 'a' * n + '位',
             'Authorization:\\nToken a' + ' ' * n, '- token:\\n  "' + 'a' * n, 'PuTTY-User-Key-File-2:' * (n // 22),
             '_a' * (n // 2) + 'password:\\n1', 'a.' * (n // 2) + 'password:\\n"x',
             ('Authorization:\\nT a' + ' ' * 1000 + '\\n') * (n // 1020)):
    start = time.monotonic()
    redact(body)
    assert time.monotonic() - start < 1, body[:30]
print('linear')
"""
        result = subprocess.run([sys.executable, '-c', code], cwd=Path(__file__).resolve().parents[1],
                                text=True, capture_output=True, timeout=10, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_quoted_secret_value_cut_before_its_closing_quote_is_masked(self):
        from brain.egress import redact
        cases = {
            'password="hunter2': 'password="[已遮蔽:密钥]',
            "window: token='abc def": "window: token='[已遮蔽:密钥]",
            'secret: "ends in escape\\': 'secret: "[已遮蔽:密钥]',
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, expected)
                self.assertEqual(counts, {"key": 1, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
                self.assertEqual(redact(masked), (masked, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

    def test_json_member_names_follow_the_plain_text_secret_rule(self):
        from brain.egress import redact
        masked, counts = redact(json.dumps({"csrf_token": "xxx", "x-api-key": "k1", "token_count": "7", "mytoken": "m"}))
        self.assertEqual(json.loads(masked), {"csrf_token": "[已遮蔽:密钥]", "x-api-key": "[已遮蔽:密钥]",
                                              "token_count": "7", "mytoken": "m"})
        self.assertEqual(counts, {"key": 2, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})

    def test_json_members_named_as_secrets_are_masked(self):
        from brain.egress import redact
        masked, counts = redact(json.dumps({"password": "hunter2", "Api-Key": "k1", "tokens": 3, "token_count": "7", "name": "token"}))
        self.assertEqual(json.loads(masked), {"password": "[已遮蔽:密钥]", "Api-Key": "[已遮蔽:密钥]", "tokens": 3,
                                              "token_count": "7", "name": "token"})
        self.assertEqual(counts, {"key": 2, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
        self.assertEqual(redact(masked), (masked, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

    def test_new_rules_mask_inside_text_and_json_and_leave_phones_to_the_phone_rule(self):
        from brain.egress import redact
        text = ("卡 4111 1111 1111 1111，身份证 11010519491231002X，SSN 123-45-6789，手机 13800138000，"
                "+86 138 0013 8000 与 86-138-0013-8000\n-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n"
                "-----END EC PRIVATE KEY-----\nEND")
        masked, counts = redact(text)
        self.assertEqual(masked, "卡 [已遮蔽:银行卡]，身份证 [已遮蔽:身份证]，SSN [已遮蔽:社会安全号]，手机 [已遮蔽:电话]，"
                                 "[已遮蔽:电话] 与 [已遮蔽:电话]\n[已遮蔽:私钥]\nEND")
        self.assertEqual(counts, {"key": 0, "email": 0, "phone": 3, "private_key": 1, "card": 1, "id_card": 1,
                                  "ssn": 1})
        self.assertEqual(redact(masked), (masked, dict.fromkeys(counts, 0)))
        masked, counts = redact(json.dumps({"card": 4111111111111111, "id": "11010519491231002X", "n": 1}))
        self.assertEqual(json.loads(masked), {"card": "[已遮蔽:银行卡]", "id": "[已遮蔽:身份证]", "n": 1})
        self.assertEqual((counts["card"], counts["id_card"]), (1, 1))

    def test_user_text_masks_private_keys_and_keeps_personal_numbers(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy()
        text = "我的卡 4111111111111111\n-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----"
        self.assertEqual(policy.user_text(text), "我的卡 4111111111111111\n[已遮蔽:私钥]")
        self.assertEqual(policy.observed("屏幕上 4111111111111111"), "屏幕上 [已遮蔽:银行卡]")
        self.assertEqual(policy.redactions, {"key": 0, "email": 0, "phone": 0, "private_key": 1, "card": 1,
                                             "id_card": 0, "ssn": 0})

    def test_user_text_masks_a_connection_strings_password_and_keeps_the_address(self):
        from brain.egress import EgressPolicy
        self.assertEqual(EgressPolicy().user_text("连 postgres://admin:S3cretPw99@db.internal/prod，问题找 bob@example.com"),
                         "连 postgres://admin:[已遮蔽:密钥]@db.internal/prod，问题找 bob@example.com")

    def test_a_json_member_named_password_in_chinese_is_masked(self):
        from brain.egress import redact
        masked = redact(json.dumps({"密码": "菠萝 pineapple", "忘记密码": "点这里"}, ensure_ascii=False))[0]
        self.assertEqual(json.loads(masked), {"密码": "[已遮蔽:密钥]", "忘记密码": "点这里"})

class EgressPolicyTest(unittest.TestCase):
    def test_secret_member_masks_every_value_that_can_hold_one(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy()
        for value in (True, None, ""):
            with self.subTest(value=value):
                masked = policy.user_text(json.dumps({"password": value, "other": 1234}))
                self.assertEqual(json.loads(masked), {"password": value, "other": 1234})
        for value in ("hunter2", 1234, ["hunter2"], {"nested": "hunter2"}):
            with self.subTest(value=value):
                masked = policy.user_text(json.dumps({"password": value, "other": 1234}))
                self.assertEqual(json.loads(masked), {"password": "[已遮蔽:密钥]", "other": 1234})

    def test_thought_evidence_is_redacted(self):
        from brain.egress import EgressPolicy
        from character.thoughts import Thoughts
        from support import NO_LOG
        from test_thoughts import FakeSemantic
        policy = EgressPolicy()
        semantic = FakeSemantic()
        semantic.replies.append('{"thought":"想法", "offer":null}')
        thoughts = Thoughts(None, None, semantic, consent=lambda: True,
                            context=lambda: '甲乙丙丁戊己庚 alice@example.com Bearer secret-value', egress=policy,
                            log=NO_LOG)
        self.assertEqual(thoughts._ask('activity', {}, None, [], 0), {'thought': '想法', 'offer': None, 'reply': None})
        [sent] = semantic.calls
        self.assertNotIn('alice@example.com', sent['evidence']['observed'])
        self.assertEqual(policy.redactions, {'key': 1, 'email': 1, 'phone': 0, 'private_key': 0, 'card': 0, 'id_card': 0, 'ssn': 0})

    def test_observed_masks_contacts(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy()
        self.assertEqual(policy.observed("甲乙 alice@example.com"), "甲乙 [已遮蔽:邮箱]")

    def test_disabled_redaction_preserves_text_and_counts(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy(redact=False)
        text = "ghp_abcdef alice@example.com 13800138000"
        self.assertEqual(policy.observed(text), text)
        self.assertEqual(policy.redactions, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})


if __name__ == "__main__":
    unittest.main()
