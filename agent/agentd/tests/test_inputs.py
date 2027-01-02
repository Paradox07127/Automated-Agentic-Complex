import unittest

import support  # noqa: F401

from infra.inputs import clean_domain, clean_model_id, clean_secret, clean_url, valid_header_secret


class InputCleaningTest(unittest.TestCase):
    def test_clean_secret_strips_copy_paste_noise_without_breaking_values(self):
        cases = (
            ("sk-abc123", "sk-abc123"),
            ("\ufeff\u200bsk-abc123\u200c", "sk-abc123"),
            ("Bearer sk-abc123", "sk-abc123"),
            ("Authorization: Bearer sk-abc123", "sk-abc123"),
            ("authorization=bearer 'sk-abc123'", "sk-abc123"),
            ('export DEEPSEEK_API_KEY="sk-abc123";', "sk-abc123"),
            ("set OPENAI_API_KEY=sk-abc123", "sk-abc123"),
            ("DEEPSEEK_API_KEY=sk-abc123", "sk-abc123"),
            ('API_KEY: "sk-abc123",', "sk-abc123"),
            ("“sk-abc123”", "sk-abc123"),
            ("「sk-abc123」", "sk-abc123"),
            # Base64 padding and lowercase key=value are not env assignments.
            ("dXNlcjpwYXNz==", "dXNlcjpwYXNz=="),
            ("foo=bar==", "foo=bar=="),
            # Multiline and control chars stay intact so validation still refuses them.
            ("sk-1\nsk-2", "sk-1\nsk-2"),
            ("sk-1\x00sk-2", "sk-1\x00sk-2"),
        )
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(clean_secret(raw), expected)

    def test_valid_header_secret(self):
        for good in ("", "sk-abc_123.XYZ+=", "dXNlcjpwYXNz=="):
            self.assertTrue(valid_header_secret(good), good)
        for bad in ("sk-a sk-b", "sk-1\nsk-2", "sk-1\x00sk-2", "密钥", "ｓｋ-123"):
            self.assertFalse(valid_header_secret(bad), bad)

    def test_clean_url(self):
        cases = (
            ("127.0.0.1:11434/v1", ("http", "https"), ("/chat/completions",), "http://127.0.0.1:11434/v1"),
            ("localhost:8080/v1/chat/completions/", ("http", "https"), ("/chat/completions", "/responses"), "http://localhost:8080/v1"),
            ("api.example.com/v1/responses", ("http", "https"), ("/chat/completions", "/responses"), "https://api.example.com/v1"),
            ("“https://api.example.com/v1/messages/”", ("http", "https"), ("/v1/messages", "/messages"), "https://api.example.com"),
            ("https://relay.example/one/v1/", ("http", "https"), ("/v1/messages", "/messages"), "https://relay.example/one/v1"),
            ("http://127.0.0.1:8888/search/", ("http", "https"), ("/search",), "http://127.0.0.1:8888"),
            ("127.0.0.1:6199/ws", ("ws", "wss"), (), "ws://127.0.0.1:6199/ws"),
            ("bot.example.com/ws", ("ws", "wss"), (), "wss://bot.example.com/ws"),
            ("https：//api.example.com／v1／", ("http", "https"), (), "https://api.example.com/v1"),
            # Non-web schemes, credentials, and queries remain intact for validation to reject.
            ("ftp://api.example.com", ("http", "https"), (), "ftp://api.example.com"),
            ("https://user:pass@api.example/v1", ("http", "https"), (), "https://user:pass@api.example/v1"),
            ("https://api.example.com/v1?k=1", ("http", "https"), (), "https://api.example.com/v1?k=1"),
            ("http://remote.example/v1", ("http", "https"), (), "http://remote.example/v1"),
        )
        for raw, schemes, suffixes, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(clean_url(raw, schemes=schemes, endpoint_suffixes=suffixes), expected)

    def test_clean_model_id_and_domain(self):
        self.assertEqual(clean_model_id('  \u200b"deepseek-flash",  '), "deepseek-flash")
        self.assertEqual(clean_model_id("`gpt-5`"), "gpt-5")
        self.assertEqual(clean_domain("https://Mail.Example.com/inbox?a=1#x"), "mail.example.com")
        self.assertEqual(clean_domain("*.sub.example.com."), "sub.example.com")
        self.assertEqual(clean_domain("http://[::1]:8080/x"), "[::1]")
        self.assertEqual(clean_domain("[::1]"), "[::1]")
        self.assertEqual(clean_domain("München.DE."), "München.DE")
        self.assertEqual(clean_domain("mail.example.com:443"), "mail.example.com")
