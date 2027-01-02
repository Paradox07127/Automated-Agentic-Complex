import json
from pathlib import Path
import random
import re
import shlex
import sys
import subprocess
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

SHARED_CASES = Path(__file__).resolve().parents[3] / "protocol/C10-shared-files/fixtures/redaction-cases.json"


class RedactTest(unittest.TestCase):
    def test_contact_tags_follow_decoded_json_values(self):
        from brain.egress import contacts
        alice = contacts("alice@example.com")
        self.assertTrue(alice)
        self.assertEqual(contacts('{"email": "alice@example.com"}'), alice)
        self.assertEqual(contacts(r'{"people": ["alice\u0040example.com", "bob@example.com"]}'),
                         alice | contacts("bob@example.com"))

    def test_every_redaction_case_named_or_generated(self):
        from brain.egress import redact
        shared = json.loads(SHARED_CASES.read_text(encoding="utf-8"))
        for case in shared["cases"]:
            with self.subTest(case["name"]):
                self.assertEqual(redact(case["text"])[0], case["redacted"])
        for text, redacted in shared["generated"]["cases"]:
            self.assertEqual(redact(text)[0], redacted, text)
        for key in shared["keys"]:
            self.assertEqual(redact(f"use {key} now")[0], "use [已遮蔽:密钥] now", key)

    def test_kinds_the_shared_cases_do_not_hold(self):
        from brain.egress import redact
        cases = {"密钥": ["ghs_abcdef", "xoxa-123-abc", "xoxp-123-abc", "xoxr-123-abc", "xoxs-123-abc"],
                 "电话": ["+44 (0)20 7946 0958", "+12345678"],
                 "私钥": ["-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n"]}
        for label, values in cases.items():
            for value in values:
                with self.subTest(value=value):
                    self.assertEqual(redact(value)[0], f"[已遮蔽:{label}]")
        self.assertEqual(redact('Authorization: Negotiate YIIabc\nnext')[0], "Authorization: [已遮蔽:密钥]\nnext")
        for credential in ("YTpzZWNyZXQ", "YTpw5HNzd29yZA=="):  # without its padding, and of a password in latin-1
            self.assertEqual(redact(f"Basic {credential}")[0], "Basic [已遮蔽:密钥]")
        self.assertEqual(redact("Basic usage of vite@v5.2.0")[0], "Basic usage of vite@v5.2.0")

    def test_a_quoted_argument_hides_its_secret_to_the_closing_quote(self):
        from brain.egress import redact
        cases = {"curl '--password=fake sample pass' x": "curl '--password=[已遮蔽:密钥]' x",
                 'curl "--password=fake \\"sample\\" pass" x': 'curl "--password=[已遮蔽:密钥]" x',
                 "['curl', '--api-key=fake sample pass', 'x']": "['curl', '--api-key=[已遮蔽:密钥]', 'x']",
                 shlex.join(["curl", "--password=fa'ke sample pass", "x"]): "curl '--password=[已遮蔽:密钥]' x",
                 'bash -c "curl \\"--password=fake sample pass\\" x"': 'bash -c "curl \\"--password=[已遮蔽:密钥]\\" x"',
                 "curl '--password=fake sample pa\nnext line": "curl '--password=[已遮蔽:密钥]\nnext line",
                 "curl '--password=fake\nIt's normal text, and that's all.": "curl '--password=[已遮蔽:密钥]\nIt's normal text, and that's all.",
                 # a secret that follows an argument without one
                 'curl "--token= "fake1 x': 'curl "--token=[已遮蔽:密钥]"[已遮蔽:密钥]',
                 '$ tool "--password= \n  fake1\n$ ls': '$ tool "--password=[已遮蔽:密钥]\n  [已遮蔽:密钥]\n$ ls',
                 # words around a secret, and quoted words that name one, stay
                 "set '--password=fake' first, then it's done": "set '--password=[已遮蔽:密钥]' first, then it's done",
                 "print('token=fake is read from env')": "print('token=[已遮蔽:密钥] is read from env')",
                 "git commit -m '--password is gone = see notes'": "git commit -m '--password [已遮蔽:密钥] gone = see notes'",
                 "curl '--password-file=/etc/a b' 'next words'": "curl '--password-file=/etc/a b' 'next words'"}
        for text, hidden in cases.items():
            with self.subTest(text):
                self.assertEqual(redact(text)[0], hidden)
                self.assertEqual(redact(hidden), (hidden, dict.fromkeys(redact(hidden)[1], 0)))

    def test_the_argument_after_an_option_that_names_a_secret_is_hidden(self):
        from brain.egress import redact
        cases = {"mysql --password abc12345 -u root": "mysql --password [已遮蔽:密钥] -u root",
                 "x --token abc --api-key 'fake sample' --db-secret \"a b\" y":
                     "x --token [已遮蔽:密钥] --api-key '[已遮蔽:密钥]' --db-secret \"[已遮蔽:密钥]\" y",
                 "x --secret-key a/b+c= --clientSecret abc; ls": "x --secret-key [已遮蔽:密钥] --clientSecret [已遮蔽:密钥]; ls",
                 shlex.join(["x", "--password", "it's a sample", "y"]): "x --password '[已遮蔽:密钥]' y",
                 "x --password fa\\ ke\\'s y": "x --password [已遮蔽:密钥] y",
                 'bash -c "x --password abc" y': 'bash -c "x --password [已遮蔽:密钥]" y',
                 'bash -c "x --password \\"fake sample\\" y"': 'bash -c "x --password \\"[已遮蔽:密钥]\\" y"',
                 "x --password 'fake sample pa\nnext line": "x --password '[已遮蔽:密钥]\nnext line",
                 str(["x", "--password", "fake sample", "y"]): "['x', '--password', '[已遮蔽:密钥]', 'y']",
                 'ran ["x","--password","fake sample","y"]': 'ran ["x","--password","[已遮蔽:密钥]","y"]',
                 '{"argv": ["x", "--password", "fake \\"sample", "--token", "--user", "y"]}':
                     '{"argv":["x","--password","[已遮蔽:密钥]","--token","--user","y"]}',
                 '{"command":"tool","args":["--password=abc,exampleRef42","--token=a b","--api-key=a;b","next"]}':
                     '{"command":"tool","args":["--password=[已遮蔽:密钥]","--token=[已遮蔽:密钥]","--api-key=[已遮蔽:密钥]","next"]}',
                 # of a sentence, one word at most
                 "Add --password to the docs, then it's done": "Add --password [已遮蔽:密钥] the docs, then it's done"}
        for text, hidden in cases.items():
            with self.subTest(text):
                self.assertEqual(redact(text)[0], hidden)
                self.assertEqual(redact(hidden), (hidden, dict.fromkeys(redact(hidden)[1], 0)))
        for text in ("x --password --user y", "x --password", "x --password\nnext line", "x --password && ls", "x --password | cat",
                     'bash -c "x --password" y', "x --password '' y", 'echo "x --password " && ls',
                     'echo "x --password " && rm -r a && echo "done"', "echo 'x --password '; rm -r a; echo 'done'",
                     'bash -c "echo \\"x --password \\"; rm -r a; echo \\"done\\""', "['x --password ', 'y z']",
                     "x --password $(pass show x) y", "x --password-stdin y", "x --password-file /etc/a", "x --secret-file /etc/a",
                     "x --token-type bearer", "x --api-key-id a1", "x --no-password mydb", "用 --password 参数登录会报错，改用环境变量。",
                     "`--password` is gone", '["--password", "--user", "y"]', '["--password-file", "/etc/a", "--password"]',
                     '{"a": "--password", "b": "y"}'):
            with self.subTest(text):
                self.assertEqual(redact(text)[0], text)

    def test_parts_hide_what_the_whole_or_a_part_alone_hides(self):
        from brain.egress import EgressPolicy, redact
        lines = ("%s", "Password: %s", "Password:", "Authorization: Basic", "Authorization: %s %s", "token=", "token=%s %s", "Basic %s",
                 "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----", 'api_key = "%s', '%s"', "mail %s@example.com %s")
        fields = ('{"token": {"v": "%s"}, "n": "%s"}', '{"token": "-----BEGIN PRIVATE KEY-----"}', '{"password": ["%s"], "n": "%s"}', '{"n": "%s"}')
        rng, policy = random.Random(7), EgressPolicy()
        words = lambda text: set(re.findall(r"ab[0-9]{4}", text))
        for _ in range(3000):
            parts = [rng.choice(fields) if rng.random() < .2 else "\n".join(rng.choices(lines, k=rng.randint(1, 3))) for _ in range(rng.randint(2, 4))]
            numbers = iter(range(1000, 2000))
            if rng.random() < .3:  # a JSON text that runs over the parts
                inner = {rng.choice(("v", "token", "n")): rng.choice(("%s", ["%s", "%s"], "Password:\n%s", '{"api_key": ["%s"]}')) for _ in range(2)}
                text = json.dumps({rng.choice(("password", "api_key", "n")): rng.choice((inner, ["%s", inner])), "m": "%s"}, indent=1).split("\n")
                cuts = [0, *sorted(rng.sample(range(1, len(text)), 2)), len(text)]
                parts = ["\n".join(text[a:b]) for a, b in zip(cuts, cuts[1:])]
            parts = [re.sub("%s", lambda _: f"ab{next(numbers)}", part) for part in parts]
            whole = "\n".join(parts)
            left = words(redact(whole)[0]) - {word for part in parts for word in words(part) - words(redact(part)[0])}
            with self.subTest(parts=parts):
                masked = policy.observed_parts(parts)
                self.assertEqual(len(masked), len(parts))
                self.assertLessEqual(words("\n".join(masked)), left)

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

    def test_every_rule_stays_linear_on_a_long_line(self):
        from support import HANG
        run = """import time
from brain.egress import redact
n = 20000
for body in (%s):
    start = time.process_time()
    redact(body)
    assert time.process_time() - start < .1, body[:30]
"""
        for bodies in ("""'aB' * (n // 2), 'secret_' + 'aB' * (n // 2), 'Authorization: Token ' + 'a ' * (n // 2),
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
             '密码：' * (n // 3), '密码：' + 'a' * n + '位', '密码是' + ' ' * n, '密钥：' * (n // 3), 'パスワード：' + 'a' * n + '位', 'api key ' * (n // 8), 'gsk_' * (n // 4), '密码："' * (n // 4), 'hf_' * (n // 3), 'glpat-' * (n // 6),
             '１－' * (n // 2), 'a+1' * (n // 3), 'password=a，' + '[已遮蔽:电话]' * (n // 9)""",
             """"'--password=a" * (n // 13), " '--password=a b'" * (n // 17), ' "--password=' * (n // 13), "'--" + 'token-' * (n // 6), "'--token=" + "a'" * (n // 2), ' --password a' * (n // 13), '--password ' * (n // 11),
             ' --password "' * (n // 13), " '--password', " * (n // 15), ' --password ' + 'a\\\\' * (n // 2), " --token '" + "a'" * (n // 2),
             ' --password' + ' ' * n, "'--password'" + ' ' * n, ' --' + 'secret-a-' * (n // 9) + ' a', ' --token \\\\"a' * (n // 11), ' "--token=' + '\\\\"' * n,
             'password:\\n' * (n // 10), 'password:' + '\\n' * n + ',', 'token:\\n' + 'a' * n, '密码：\\n' + 'a' * n + '位',
             'Authorization:\\nToken a' + ' ' * n, '- token:\\n  "' + 'a' * n, 'PuTTY-User-Key-File-2:' * (n // 22),
             '_a' * (n // 2) + 'password:\\n1', 'a.' * (n // 2) + 'password:\\n"x',
             ('Authorization:\\nT a' + ' ' * 1000 + '\\n') * (n // 1020)"""):
            result = subprocess.run([sys.executable, '-c', run % bodies], cwd=Path(__file__).resolve().parents[1],
                                    text=True, capture_output=True, timeout=HANG, encoding="utf-8")
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_json_members_named_as_secrets_are_masked(self):
        from brain.egress import redact
        masked, counts = redact(json.dumps({"password": "hunter2", "Api-Key": "k1", "csrf_token": "x", "botToken": "123:ABC", "tokens": 3,
                                              "token_count": "7", "name": "token", "密码": "菠萝 pineapple", "忘记密码": "点这里"},
                                             ensure_ascii=False))
        self.assertEqual(json.loads(masked), {"password": "[已遮蔽:密钥]", "Api-Key": "[已遮蔽:密钥]", "csrf_token": "[已遮蔽:密钥]",
                                              "botToken": "[已遮蔽:密钥]", "tokens": 3,
                                              "token_count": "7", "name": "token", "密码": "[已遮蔽:密钥]", "忘记密码": "点这里"})
        self.assertEqual(counts, {"key": 5, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0})
        self.assertEqual(redact(masked), (masked, {"key": 0, "email": 0, "phone": 0, "private_key": 0, "card": 0, "id_card": 0, "ssn": 0}))

    def test_a_secret_with_a_character_some_programs_take_for_a_space_is_hidden_whole(self):
        from brain.egress import redact
        for character in "\x1c\x1f\x85\ufeff":
            with self.subTest(hex(ord(character))):
                self.assertNotRegex(redact(f"password=abc{character}def ok")[0], "abc|def")

    def test_without_keys_masks_private_keys_and_keeps_personal_numbers(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy()
        text = "我的卡 4111111111111111\n-----BEGIN PRIVATE KEY-----\nMIIEvQ\n-----END PRIVATE KEY-----"
        self.assertEqual(policy.without_keys(text), "我的卡 4111111111111111\n[已遮蔽:私钥]")
        self.assertEqual(policy.observed("屏幕上 4111111111111111"), "屏幕上 [已遮蔽:银行卡]")
        self.assertEqual(policy.redactions, {"key": 0, "email": 0, "phone": 0, "private_key": 1, "card": 1,
                                             "id_card": 0, "ssn": 0})

    def test_without_keys_masks_a_connection_strings_password_and_keeps_the_address(self):
        from brain.egress import EgressPolicy
        self.assertEqual(EgressPolicy().without_keys("连 postgres://admin:S3cretPw99@db.internal/prod，问题找 bob@example.com"),
                         "连 postgres://admin:[已遮蔽:密钥]@db.internal/prod，问题找 bob@example.com")

class EgressPolicyTest(unittest.TestCase):
    def test_secret_member_masks_every_value_that_can_hold_one(self):
        from brain.egress import EgressPolicy
        policy = EgressPolicy()
        for value in (True, None, ""):
            with self.subTest(value=value):
                masked = policy.without_keys(json.dumps({"password": value, "other": 1234}))
                self.assertEqual(json.loads(masked), {"password": value, "other": 1234})
        for value in ("hunter2", 1234, ["hunter2"], {"nested": "hunter2"}):
            with self.subTest(value=value):
                masked = policy.without_keys(json.dumps({"password": value, "other": 1234}))
                self.assertEqual(json.loads(masked), {"password": "[已遮蔽:密钥]", "other": 1234})
        self.assertEqual(policy.without_keys('{"password": ["hunter two", "x"], "other": NaN}'), '{"password":"[已遮蔽:密钥]","other":NaN}')

    def test_thought_evidence_is_redacted(self):
        from brain.egress import EgressPolicy
        from character.gate import Gate
        from character.thoughts import Thoughts, Trigger
        from support import NO_LOG
        from test_thoughts import FakeSemantic
        policy = EgressPolicy()
        semantic = FakeSemantic()
        semantic.replies.append('{"thought":"想法", "offer":null}')
        thoughts = Thoughts(Gate(enabled=True), None, semantic, consent=lambda: True,
                            context=lambda: '甲乙丙丁戊己庚 alice@example.com Bearer secret-value', egress=policy,
                            log=NO_LOG)
        self.assertEqual(thoughts._word(Trigger('activity', 1), 0), ({'text': '想法', 'offer': None, 'reply': None, 'emotion': None}, None))
        [sent] = semantic.calls
        self.assertNotIn('alice@example.com', sent['evidence']['observed'])
        self.assertEqual(policy.redactions, {'key': 1, 'email': 1, 'phone': 0, 'private_key': 0, 'card': 0, 'id_card': 0, 'ssn': 0})
