"""Provider error texts, as each service or harness sends them, sort into the failure classes the user reads."""
import unittest

import support  # noqa: F401
from character_agent.harness.transport import UNSERVED, classify_failure, failure_detail, unserved

# (reason, error texts, HTTP status, codex_info) -> code. Texts follow each provider's error-code page.
CASES = [
    # DeepSeek Harness's ACP error, word for word.
    (('acp_prompt_failed', ['Internal error: turn failed: Insufficient Balance (request_id: 2ea707e2-dd94-4230-97e5-096582cb6f0d)'], None, None), 'quota_exhausted'),
    # One status, told apart by its text: Kimi's and Zhipu's 429.
    (('model_error', ['429: {"error":{"type":"exceeded_current_quota_error","message":"Account balance is insufficient"}}'], 429, None), 'quota_exhausted'),
    (('model_error', ['429: {"error":{"type":"engine_overloaded_error","message":"The engine is currently overloaded"}}'], 429, None), 'provider_overloaded'),
    (('model_error', ['429: {"error":{"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}}'], 429, None), 'rate_limited'),
    (('model_error', ['400: {"error":{"type":"invalid_request_error","message":"Input token length too long"}}'], 400, None), 'context_too_long'),
    # Gemini's words, and Claude's for a long answer asked of a full window.
    (('acp_prompt_failed', ['The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).'], None, None), 'context_too_long'),
    (('success', ['input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000'], None, None), 'context_too_long'),
    (('model_error', ['400: The selected model does not support tools'], 400, None), 'model_tools_unsupported'),
    (('model_error', ['400: The selected model is not available'], 400, None), 'model_unavailable'),
    ((None, [''], None, 'contextWindowExceeded'), 'context_too_long'),
    # A word inside a parameter's name or a sentence is no class of its own.
    (('model_error', ['400: `max_tokens` must be greater than `thinking.budget_tokens`'], 400, None), 'request_rejected'),
    (('model_error', ['400: Unable to process image: connection field missing'], 400, None), 'request_rejected'),
    (('model_error', ['Invalid request: connection_id missing'], None, None), 'request_rejected'),
    (('model_error', ['400: Your billing plan does not include this parameter'], 400, None), 'request_rejected'),
    (('model_error', ['400: Billing hard limit has been reached'], 400, None), 'quota_exhausted'),
    # A status that says it all goes before the words.
    (('model_error', ['503: The selected model is at capacity'], 503, None), 'provider_overloaded'),
    # Claude Code's own words.
    (('success', ["There's an issue with the selected model (x). It may not exist or you may not have access to it."], None, None), 'model_unavailable'),
    (('success', ['API Error: Unable to connect to API (ConnectionRefused)'], None, None), 'network'),
    (('error_max_budget_usd', [], None, None), 'quota_exhausted'),
    (('billing_error', [], None, None), 'quota_exhausted'),
    (('success', ['Not logged in · Please run /login'], None, None), 'auth_expired'),
    (('success', ["You've hit your weekly limit · resets 4am (America/New_York)"], None, None), 'rate_limited'),
    # Node's fetch (undici) words for a connection that closed under a streaming reply.
    (('error', ['TypeError: terminated'], None, None), 'network'),
    # A run stopped or killed on this machine: a stopped turn is never retried by itself.
    (('cancelled', [], None, None), 'unknown'),
    (('error', ['process terminated by signal 15'], None, None), 'unknown'),
]


class FailureClassTests(unittest.TestCase):
    def test_provider_errors_sort_into_their_class(self):
        for case, code in CASES:
            with self.subTest(case=case):
                self.assertEqual(classify_failure(*case)['code'], code)

    def test_a_service_that_did_not_take_the_work_is_known_by_every_code_for_it(self):
        self.assertEqual({code: classify_failure(code)['code'] for code in UNSERVED}, {code: code for code in UNSERVED})
        for code in ('run_timeout', 'sdk_startup_timeout', 'missing_provider_api_key', 'product_login_required'):
            self.assertTrue(unserved(code), code)
        self.assertFalse(unserved('interaction_pending'))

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
