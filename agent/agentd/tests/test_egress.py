from contextlib import contextmanager
from copy import deepcopy
import json
from pathlib import Path
import sys
import subprocess
import unittest
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


class RecordingClient:
    def __init__(self, text="{}", chunks=()):
        self.text, self.chunks, self.bodies = text, list(chunks), []
        self.messages = self
        self.beta = SimpleNamespace(messages=self)

    def with_options(self, **options):
        return self

    def create(self, **body):
        self.bodies.append(("/v1/messages", {}, deepcopy(body)))
        return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=self.text)])

    @contextmanager
    def stream(self, **body):
        self.bodies.append(("/v1/messages", {}, deepcopy(body)))
        final = SimpleNamespace(stop_reason="end_turn", usage=SimpleNamespace(input_tokens=1, output_tokens=1,
                                                                             cache_read_input_tokens=0))
        yield SimpleNamespace(text_stream=iter(self.chunks), get_final_message=lambda: final)


class RedactTest(unittest.TestCase):
    def test_the_shared_redaction_cases_the_shells_redactText_runs_too(self):
        from brain.egress import redact
        fixture = Path(__file__).resolve().parents[3] / "protocol/C10-shared-files/fixtures/redaction-cases.json"
        for case in json.loads(fixture.read_text(encoding="utf-8"))["cases"]:
            with self.subTest(case["name"]):
                self.assertEqual(redact(case["text"])[0], case["redacted"])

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
            text=True,capture_output=True,timeout=5, encoding="utf-8")
        self.assertEqual(result.returncode,0,result.stderr)

    def test_keys_emails_and_phones(self):
        from brain.egress import redact
        samples = {
            "key": ["sk-ant-api03-abcdef", "sk-" + "a" * 20, "ghp_abcdef", "gho_abcdef",
                    "ghs_abcdef", "github_pat_abcdef", "AKIA1234567890ABCDEF", "xoxa-123-abc",
                    "xoxb-123-abc", "xoxp-123-abc", "xoxr-123-abc", "xoxs-123-abc",
                    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature", "Bearer secret-value",
                    "AGE-SECRET-KEY-1QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LQPZRY9X8GF2TVDW0S3JN54KH"],
            "email": ["alice+work@example.com"],
            "phone": ["13800138000", "+86 138 0013 8000", "86-138-0013-8000", "+1-212-555-0123",
                      "+12345678", "+123456789012345", "+1 (415) 555-2671", "+1(415)555-2671",
                      "+44 (0)20 7946 0958", "+1.415.555.2671", "+33.1.23.45.67.89", "+44 20.7946.0958",
                      "+1 (415) 555.2671"],
            "private_key": ["-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK+/=\nabcDEF==\n-----END RSA PRIVATE KEY-----",
                            "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----",
                            "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n",
                            "-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGfakeKEYbody\n"],
            "card": ["4111 1111 1111 1111", "4111-1111-1111-1111", "4111111111111111", "378282246310005",
                     "6222021234567890128"],
            "id_card": ["11010519491231002X", "11010519491231002x"],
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

    def test_a_pgp_private_key_block_is_masked_to_its_end_line_and_public_armor_is_kept(self):
        from brain.egress import redact
        text = ("-----BEGIN PGP PRIVATE KEY BLOCK-----\r\nComment: fake\r\n\r\nlQOYBGfakeKEYbody\r\n=Ab12\r\n"
                "-----END PGP PRIVATE KEY BLOCK-----\r\ntail")
        masked, counts = redact(text)
        self.assertEqual(masked, "[已遮蔽:私钥]\r\ntail")
        self.assertEqual(counts, {"key": 0, "email": 0, "phone": 0, "private_key": 1, "card": 0, "id_card": 0, "ssn": 0})
        for label in ("PUBLIC KEY", "PGP PUBLIC KEY BLOCK", "CERTIFICATE", "PGP MESSAGE", "PGP SIGNATURE"):
            with self.subTest(label=label):
                value = f"-----BEGIN {label}-----\nmQENBGfakeArmorBody\n-----END {label}-----\ntail"
                self.assertEqual(redact(value), (value, dict.fromkeys(counts, 0)))

    def test_a_uuid_whose_first_digits_pass_the_card_check_is_kept(self):
        from brain.egress import redact
        value = "21808263-4061-4375-b1eb-fe27eea55af9"
        self.assertEqual(redact(f"run {value} ended")[0], f"run {value} ended")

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

    def test_secret_name_rules_stay_linear_on_a_long_line(self):
        code = """import time
from brain.egress import redact
n = 200000
for body in ('aB' * (n // 2), 'secret_' + 'aB' * (n // 2), 'Authorization: Token ' + 'a ' * (n // 2),
             'xToken' * (n // 6), 'Authorization: Token x ' * (n // 23),
             '+1.(2)3 ' * (n // 8), '+1' + '.1(2)' * (n // 5), '+1 ' + '(1) ' * (n // 4)):
    start = time.monotonic()
    redact(body)
    assert time.monotonic() - start < 1, body[:30]
print('linear')
"""
        result = subprocess.run([sys.executable, '-c', code], cwd=Path(__file__).resolve().parents[1],
                                text=True, capture_output=True, timeout=10, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_international_phone_followed_by_more_digits_is_masked(self):
        from brain.egress import redact
        cases = {
            "call +1 650 555 0199 94043": "call [已遮蔽:电话] 94043",
            "+86 138 0013 8000 2026": "[已遮蔽:电话] 2026",
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, expected)
                self.assertEqual(counts, {"key": 0, "email": 0, "phone": 1, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})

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

    def test_non_sensitive_text_is_unchanged(self):
        from brain.egress import redact
        for value in ("12345678901234567890", "991380013800099", "1.2.3", "sk-short",
                      "今天一起看看进度。", "+1234567", "+1234567890123456",
                      # Numbers without a `+` country code are not taken as phones.
                      "(415) 555-2671", "+1.5x", "1.2.3.4", "(2026) 12.22", "+1.25 -0.5 3.75 4.0",
                      "+1.2.3", "+1.2.3.4.5.6.7.8.9.0.1.2.3.4.5.6"):
            with self.subTest(value=value):
                self.assertEqual(redact(value), (value, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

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

    def test_phone_next_to_uuid_is_redacted(self):
        from brain.egress import redact
        uuid = "94ecc1f3-7678-4a0b-9736-c15881642072"
        masked, counts = redact(f"{uuid} 13800138000")
        self.assertEqual(masked, f"{uuid} [已遮蔽:电话]")
        self.assertEqual(counts, {"key": 0, "email": 0, "phone": 1, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})


class EgressPolicyTest(unittest.TestCase):
    def test_secret_member_masks_every_value_that_can_hold_one(self):
        from brain.egress import EgressPolicy
        client = RecordingClient()
        policy = EgressPolicy()
        for value in (True, None, ""):
            with self.subTest(value=value):
                client.create(text=policy.user_text(json.dumps({"password": value, "other": 1234})))
                self.assertEqual(json.loads(client.bodies[-1][2]["text"]), {"password": value, "other": 1234})
        for value in ("hunter2", 1234, ["hunter2"], {"nested": "hunter2"}):
            with self.subTest(value=value):
                client.create(text=policy.user_text(json.dumps({"password": value, "other": 1234})))
                self.assertEqual(json.loads(client.bodies[-1][2]["text"]), {"password": "[已遮蔽:密钥]", "other": 1234})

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
