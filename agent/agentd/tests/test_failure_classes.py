"""Provider error texts, as each service or harness sends them, sort into the failure classes the user reads."""
import unittest

import support  # noqa: F401
from character_agent.harness.transport import classify_failure, failure_detail
from infra.errors_generated import ERRORS

# (reason, error texts, HTTP status, codex_info) -> code. Texts follow each provider's error-code page.
CASES = [
    # DeepSeek: 402 balance, 503 overload. The first is DeepSeek Harness's ACP error, word for word.
    (('acp_prompt_failed', ['Internal error: turn failed: Insufficient Balance (request_id: 2ea707e2-dd94-4230-97e5-096582cb6f0d)'], None, None), 'quota_exhausted'),
    (('model_error', ['402: {"error":{"message":"Insufficient Balance","type":"unknown_error"}}'], 402, None), 'quota_exhausted'),
    (('model_error', ['503: Server Overloaded'], 503, None), 'provider_overloaded'),
    (('model_error', ['422: Invalid Parameters'], 422, None), 'request_rejected'),
    # Anthropic: 529 overload, 402 billing, 403 permission, 400 "prompt is too long".
    (('model_error', ['529: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'], 529, None), 'provider_overloaded'),
    (('model_error', ['402: {"type":"error","error":{"type":"billing_error","message":"..."}}'], 402, None), 'quota_exhausted'),
    (('model_error', ['403: {"type":"error","error":{"type":"permission_error","message":"..."}}'], 403, None), 'access_denied'),
    (('model_error', ['400: {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}'], 400, None), 'context_too_long'),
    (('model_error', ['500: {"type":"error","error":{"type":"api_error","message":"Internal server error"}}'], 500, None), 'provider_error'),
    # OpenAI: 429 carries both quota and rate limit; 503 overload; 403 region.
    (('model_error', ['429: {"error":{"code":"credit_balance_exhausted","type":"insufficient_quota"}}'], 429, None), 'quota_exhausted'),
    (('model_error', ['429: {"error":{"code":"slow_down","type":"rate_limit_error"}}'], 429, None), 'rate_limited'),
    (('model_error', ['503: {"error":{"code":"server_is_overloaded","type":"service_unavailable_error"}}'], 503, None), 'provider_overloaded'),
    (('model_error', ['403: You are accessing the API from an unsupported country, region, or territory.'], 403, None), 'access_denied'),
    # Kimi: 429 carries quota, rate limit and overload; the type tells them apart.
    (('model_error', ['429: {"error":{"type":"engine_overloaded_error","message":"The engine is currently overloaded"}}'], 429, None), 'provider_overloaded'),
    (('model_error', ['429: {"error":{"type":"exceeded_current_quota_error","message":"Account balance is insufficient"}}'], 429, None), 'quota_exhausted'),
    (('model_error', ['400: {"error":{"type":"invalid_request_error","message":"Input token length too long"}}'], 400, None), 'context_too_long'),
    (('model_error', ['404: {"error":{"type":"resource_not_found_error","message":"Model not found"}}'], 404, None), 'model_unavailable'),
    # Zhipu: business codes under 429 and 400.
    (('model_error', ['429: {"error":{"code":"1113","message":"您的账户已欠费，请充值后重试"}}'], 429, None), 'quota_exhausted'),
    (('model_error', ['429: {"error":{"code":"1305","message":"该模型当前访问量过大，请您稍后再试"}}'], 429, None), 'provider_overloaded'),
    (('model_error', ['429: {"error":{"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}}'], 429, None), 'rate_limited'),
    (('model_error', ['400: {"error":{"code":"1211","message":"模型不存在，请检查模型代码"}}'], 400, None), 'model_unavailable'),
    # DashScope: arrears and content inspection are 400.
    (('model_error', ['400: {"code":"Arrearage","message":"Access denied, please make sure your account is in good standing."}'], 400, None), 'quota_exhausted'),
    (('model_error', ['400: {"code":"DataInspectionFailed","message":"Input or output data may contain inappropriate content."}'], 400, None), 'refusal'),
    # Gemini: 503 UNAVAILABLE overload; 429 RESOURCE_EXHAUSTED.
    (('model_error', ['503: {"error":{"status":"UNAVAILABLE","message":"The model is overloaded. Please try again later."}}'], 503, None), 'provider_overloaded'),
    (('model_error', ['429: {"error":{"status":"RESOURCE_EXHAUSTED","message":"Resource has been exhausted (e.g. check quota)."}}'], 429, None), 'rate_limited'),
    # OpenRouter: 402 credits, 502 model down.
    (('model_error', ['402: {"error":{"code":402,"message":"Your account or API key has insufficient credits."}}'], 402, None), 'quota_exhausted'),
    (('model_error', ['502: {"error":{"code":502,"message":"Your chosen model is down"}}'], 502, None), 'provider_error'),
    # Claude Code: the result text and api_error_status.
    (('success', ['API Error: Repeated 529 Overloaded errors'], 529, None), 'provider_overloaded'),
    (('success', ['Credit balance is too low'], 400, None), 'quota_exhausted'),
    # Codex app-server codexErrorInfo.
    ((None, [''], None, 'contextWindowExceeded'), 'context_too_long'),
    ((None, [''], None, 'serverOverloaded'), 'provider_overloaded'),
    ((None, [''], None, 'modelNotFound'), 'model_unavailable'),
    ((None, [''], None, 'internalServerError'), 'provider_error'),
    ((None, [''], None, 'badRequest'), 'request_rejected'),
    ((None, [''], None, 'organizationSpendLimitExceeded'), 'quota_exhausted'),
    ((None, [''], None, {'httpConnectionFailed': {'httpStatusCode': 503}}), 'provider_overloaded'),
    ((None, [''], None, {'responseStreamDisconnected': {'httpStatusCode': None}}), 'network'),
]


class FailureClassTests(unittest.TestCase):
    def test_provider_errors_sort_into_their_class(self):
        for (reason, errors, status, info), code in CASES:
            with self.subTest(errors=errors, info=info):
                self.assertEqual(classify_failure(reason, errors, status, info)['code'], code)

    def test_agentd_codes_that_name_a_part_of_it_are_not_provider_faults(self):
        for reason in ('pi_runtime_unavailable', 'tool_unavailable', 'runtime_unavailable', 'acp_agent_missing'):
            with self.subTest(reason=reason):
                self.assertEqual(classify_failure(reason)['code'], 'unknown')

    def test_a_busy_or_failing_service_is_worth_retrying(self):
        for code in ('provider_overloaded', 'provider_error'):
            [failure] = [classify_failure(*case) for case, c in CASES if c == code][:1]
            self.assertTrue(failure['retryable'])
        self.assertFalse(classify_failure('acp_prompt_failed', ['Insufficient Balance'])['retryable'])

    def test_every_class_has_words_for_the_user(self):
        for code in {c for _, c in CASES}:
            with self.subTest(code=code):
                self.assertIn(code, ERRORS)

    def test_a_rejected_key_is_not_an_expired_sign_in(self):
        self.assertEqual([classify_failure('model_error', ['401: Incorrect API key provided'], 401, auth_source=source)['code']
                          for source in ('api_key', 'existing_login', None)], ['credentials_rejected', 'auth_expired', 'auth_expired'])
        self.assertIn('credentials_rejected', ERRORS)

    def test_the_detail_is_the_provider_text_without_credentials(self):
        failure = classify_failure('model_error', ['401: {"error":"Incorrect API key provided: sk-abcdefgh12345678"}'], 401)
        self.assertEqual(failure['detail'], '401: {"error":"Incorrect API key provided: [redacted]"}')
        for text, shown in (('Authorization: Bearer abc.def', 'Authorization: [redacted]'),
                            ('url?api_key=xyz123 failed', 'url?[redacted] failed'),
                            ('quota of tp-cn12345678abcdef', 'quota of [redacted]'),
                            ('saved key in text', 'saved [redacted] in text')):
            with self.subTest(text=text):
                self.assertEqual(failure_detail(text, secrets=('key',) if 'saved' in text else ()), shown)
        self.assertEqual(len(failure_detail('x' * 900)), 500)
        self.assertNotIn('detail', classify_failure('model_error', [], 500))


if __name__ == '__main__':
    unittest.main()
