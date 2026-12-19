from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
import json
from pathlib import Path
import sys
import subprocess
import unittest
from unittest.mock import patch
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
                    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature", "Bearer secret-value"],
            "email": ["alice+work@example.com"],
            "phone": ["13800138000", "+86 138 0013 8000", "86-138-0013-8000", "+1-212-555-0123",
                      "+12345678", "+123456789012345"],
            "private_key": ["-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK+/=\nabcDEF==\n-----END RSA PRIVATE KEY-----",
                            "-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----",
                            "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n"],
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

    def test_basic_and_bearer_in_prose_are_not_credentials(self):
        from brain.egress import redact
        for value in ("Explain basic arithmetic to me", "Basic concepts first", "Teach me basic math.",
                      "He is a bearer of bad news", "The bearer is John.", "bearer bonds, basic income"):
            with self.subTest(value=value):
                self.assertEqual(redact(value), (value, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))
        cases = {
            "Authorization: Bearer abc": "Authorization: Bearer [已遮蔽:密钥]",
            "Authorization: Basic dXNlcjpwYXNz": "Authorization: Basic [已遮蔽:密钥]",
            "curl -H 'Authorization:basic dXNlcjpwYXNz'": "curl -H 'Authorization:basic [已遮蔽:密钥]'",
            "send Basic dXNlcjpwYXNz now": "send Basic [已遮蔽:密钥] now",
            "send bearer abc.def-123 now": "send bearer [已遮蔽:密钥] now",
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, expected)
                self.assertEqual(counts, {"key": 1, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
                self.assertEqual(redact(masked), (masked, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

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
                      "今天一起看看进度。", "+1234567", "+1234567890123456"):
            with self.subTest(value=value):
                self.assertEqual(redact(value), (value, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

    def test_numbers_failing_their_checksum_or_shape_are_unchanged(self):
        from brain.egress import redact
        for value in ("4111111111111112", "4111 1111 1111 1112", "110105194912310021", "11010519491231002Y",
                      "000-12-3456", "666-12-3456", "900-12-3456", "123-00-6789", "123-45-0000", "123456789",
                      "1764470000000", "2026-11-30", "-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----"):
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertEqual(masked, value)
                self.assertFalse(any(counts.values()), counts)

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

    def test_uuid_is_unchanged(self):
        from brain.egress import redact
        value = json.dumps({"id": "94ecc1f3-7678-4a0b-9736-c15881642072"})
        self.assertEqual(redact(value), (value, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

    def test_phone_next_to_uuid_is_redacted(self):
        from brain.egress import redact
        uuid = "94ecc1f3-7678-4a0b-9736-c15881642072"
        masked, counts = redact(f"{uuid} 13800138000")
        self.assertEqual(masked, f"{uuid} [已遮蔽:电话]")
        self.assertEqual(counts, {"key": 0, "email": 0, "phone": 1, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})

    def test_counts_and_replacement_order(self):
        from brain.egress import redact
        masked, counts = redact("Authorization: Bearer alice@example.com alice@example.com 13800138000 ghp_13800138000")
        self.assertEqual(masked, "Authorization: Bearer [已遮蔽:密钥] [已遮蔽:邮箱] [已遮蔽:电话] [已遮蔽:密钥]")
        self.assertEqual(counts, {"key": 2, "email": 1, "phone": 1, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})

    def test_count_like_keys_and_non_phone_tokens_are_unchanged(self):
        from brain.egress import redact
        payload = json.dumps({"prompt_token": "512", "max_tokens": "4096", "input_token": "10",
                              "output_tokens": 20, "csrf_token": "secret-val"})
        masked, counts = redact(payload)
        self.assertEqual(json.loads(masked), {"prompt_token": "512", "max_tokens": "4096", "input_token": "10",
                                              "output_tokens": 20, "csrf_token": "[已遮蔽:密钥]"})
        self.assertEqual(counts, {"key": 1, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
        for value in (
            "a13800138000bcdef0123456789abcdef",
            "13800138000123456789abcdef012345",
            "0123456789abcdef0123456789abcdef",
            "id13800138000",
            "13800138000x",
            "@@ -1,2 +1,3 @@\n+12345678\n+13800138000",
        ):
            with self.subTest(value=value):
                self.assertEqual(redact(value), (value, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

    def test_a_count_name_keeps_only_a_count(self):
        from brain.egress import redact
        masked, counts = redact(json.dumps({"input_token": "opaque-credential", "secret_max_tokens": "abc", "max_tokens": 9}))
        self.assertEqual(json.loads(masked), {"input_token": "[已遮蔽:密钥]", "secret_max_tokens": "[已遮蔽:密钥]",
                                              "max_tokens": 9})
        self.assertEqual(counts, {"key": 2, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})

    def test_a_number_on_its_own_line_outside_a_diff_is_a_phone(self):
        from brain.egress import redact
        for value in ("Alice\n+12025550100", "Alice\n+1 202 555 0100", "Call +12025550100x23", "Call +12025550100ext23"):
            with self.subTest(value=value):
                masked, counts = redact(value)
                self.assertNotIn("555", masked)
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
        from test_thoughts import FakeSemantic
        policy = EgressPolicy()
        semantic = FakeSemantic()
        semantic.replies.append('{"thought":"想法", "offer":null}')
        thoughts = Thoughts(None, None, semantic, consent=lambda: True,
                            context=lambda: '甲乙丙丁戊己庚 alice@example.com Bearer secret-value', egress=policy)
        self.assertEqual(thoughts._ask('activity', {}, None, [], 0), {'thought': '想法', 'offer': None, 'reply': None})
        [sent] = semantic.calls
        self.assertNotIn('alice@example.com', sent['evidence']['observed'])
        self.assertEqual(policy.redactions, {'key': 1, 'email': 1, 'phone': 0, 'private_key': 0, 'card': 0, 'id_card': 0, 'ssn': 0})

    def test_observed_masks_contacts(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy()
        self.assertEqual(policy.observed("甲乙 alice@example.com"), "甲乙 [已遮蔽:邮箱]")

    def test_each_text_that_was_masked_reports_its_kinds_and_counts(self):
        from brain.egress import EgressPolicy
        masked = []
        policy = EgressPolicy()
        policy.on_masked = masked.append
        policy.observed("甲乙 alice@example.com bob@example.com ghp_abcdef")
        policy.observed("nothing to hide")
        policy.user_text("alice@example.com")
        self.assertEqual(masked, [{"email": 2, "key": 1}])
        policy.set_redact(False)
        policy.observed("alice@example.com")
        self.assertEqual(len(masked), 1)

    def test_redactions_accumulate_across_threads(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy()
        with ThreadPoolExecutor(8) as pool:
            list(pool.map(policy.observed, ["ghp_abcdef alice@example.com 13800138000"] * 100))
        policy.observed("alice@example.com")
        self.assertEqual(policy.redactions, {"key": 100, "email": 101, "phone": 100, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})

    def test_user_text_keeps_contacts_and_masks_keys(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy()
        text = "帮我给 13812345678 打电话，邮件发 alice@example.com，用 sk-abcdefghijklmnopqrstuvwx"
        self.assertEqual(policy.user_text(text),
                         "帮我给 13812345678 打电话，邮件发 alice@example.com，用 [已遮蔽:密钥]")
        self.assertEqual(policy.user_text('{"to": "alice@example.com", "auth": "Bearer abc.def\\n"}'),
                         '{"to":"alice@example.com","auth":"Bearer [已遮蔽:密钥]\\n"}')
        self.assertEqual(policy.redactions, {"key": 2, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
        self.assertEqual(policy.observed("屏幕上写着 13812345678"), "屏幕上写着 [已遮蔽:电话]")
        self.assertEqual(EgressPolicy(redact=False).user_text(text), text)

    def test_disabled_redaction_preserves_text_and_counts(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy(redact=False)
        text = "ghp_abcdef alice@example.com 13800138000"
        self.assertEqual(policy.observed(text), text)
        self.assertEqual(policy.redactions, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})


if __name__ == "__main__":
    unittest.main()
