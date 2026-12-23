"""Provider error texts, as each service or harness sends them, sort into the failure classes the user reads."""
import unittest

import support  # noqa: F401
from character_agent.harness.transport import classify_failure, failure_detail

# (reason, error texts, HTTP status, codex_info) -> code, whether a retry may help. Texts follow each provider's error-code page.
CASES = [
    # DeepSeek Harness's ACP error, word for word.
    (('acp_prompt_failed', ['Internal error: turn failed: Insufficient Balance (request_id: 2ea707e2-dd94-4230-97e5-096582cb6f0d)'], None, None), 'quota_exhausted', False),
    # One status, told apart by its text: Kimi's and Zhipu's 429.
    (('model_error', ['429: {"error":{"type":"exceeded_current_quota_error","message":"Account balance is insufficient"}}'], 429, None), 'quota_exhausted', False),
    (('model_error', ['429: {"error":{"type":"engine_overloaded_error","message":"The engine is currently overloaded"}}'], 429, None), 'provider_overloaded', True),
    (('model_error', ['429: {"error":{"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}}'], 429, None), 'rate_limited', True),
    (('model_error', ['400: {"error":{"type":"invalid_request_error","message":"Input token length too long"}}'], 400, None), 'context_too_long', False),
    (('model_error', ['400: The selected model does not support tools'], 400, None), 'model_tools_unsupported', False),
    (('model_error', ['400: The selected model is not available'], 400, None), 'model_unavailable', False),
    ((None, [''], None, 'contextWindowExceeded'), 'context_too_long', False),
    # Node's fetch (undici) words for a connection that closed under a streaming reply.
    (('error', ['TypeError: terminated'], None, None), 'network', True),
    # A run stopped or killed on this machine: a stopped turn is never retried by itself.
    (('cancelled', [], None, None), 'unknown', False),
    (('error', ['process terminated by signal 15'], None, None), 'unknown', False),
]


class FailureClassTests(unittest.TestCase):
    def test_provider_errors_sort_into_their_class(self):
        for case, code, retryable in CASES:
            with self.subTest(case=case):
                failure = classify_failure(*case)
                self.assertEqual((failure['code'], failure['retryable']), (code, retryable))

    def test_the_detail_is_the_provider_text_without_credentials(self):
        for text, shown in (('401: {"error":"Incorrect API key provided: sk-abcdefgh12345678"}', '401: {"error":"Incorrect API key provided: [redacted]"}'),
                            ('url?api_key=xyz123 failed', 'url?[redacted] failed'),
                            ('quota of tp-cn12345678abcdef', 'quota of [redacted]'),
                            ('bad request: client_secret=SuperSecretValue123 invalid', 'bad request: client_secret=[redacted] invalid'),
                            ('Authorization: Basic dXNlcjpwYXNzd29yZA== denied', 'Authorization: Basic [redacted] denied'),
                            ('x: Authorization: Token abc password="line1\nLINE2SECRET" end', 'x: Authorization: [redacted]')):
            with self.subTest(text=text):
                self.assertEqual(classify_failure('model_error', [text], 401)['detail'], shown)
        self.assertEqual(failure_detail('saved key in text', secrets=('key',)), 'saved [redacted] in text')


if __name__ == '__main__':
    unittest.main()
