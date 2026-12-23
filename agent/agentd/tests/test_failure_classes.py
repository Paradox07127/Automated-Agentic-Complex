"""Provider error texts, as each service or harness sends them, sort into the failure classes the user reads."""
import unittest

import support  # noqa: F401
from character_agent.harness.transport import classify_failure, failure_detail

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
    # A model without tool calls: Ollama's and vLLM's own words; a retry gets the same answer.
    (('model_error', ['400 registry.ollama.ai/library/gemma3:1b does not support tools'], 400, None), 'model_tools_unsupported'),
    (('model_error', ['400: {"error":{"message":"registry.ollama.ai/library/gemma3:1b does not support tools","type":"api_error"}}'], 400, None), 'model_tools_unsupported'),
    (('model_error', ['400: {"object":"error","message":"\\"auto\\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set","type":"BadRequestError"}'], 400, None), 'model_tools_unsupported'),
    # A service that names the model "selected" and says it has no tools; the same words without tools stay a missing model.
    (('model_error', ['400: The selected model does not support tools'], 400, None), 'model_tools_unsupported'),
    (('model_error', ['400: The selected model is not available'], 400, None), 'model_unavailable'),
    (('model_error', ['fetch failed: connect ECONNREFUSED 203.0.113.7:443'], None, None), 'network'),
    (('model_error', ['Connection error.'], None, None), 'network'),
]


class FailureClassTests(unittest.TestCase):
    def test_provider_errors_sort_into_their_class(self):
        for (reason, errors, status, info), code in CASES:
            with self.subTest(errors=errors, info=info):
                self.assertEqual(classify_failure(reason, errors, status, info)['code'], code)

    def test_a_busy_or_failing_service_is_worth_retrying(self):
        for code in ('provider_overloaded', 'provider_error'):
            [failure] = [classify_failure(*case) for case, c in CASES if c == code][:1]
            self.assertTrue(failure['retryable'])
        self.assertFalse(classify_failure('acp_prompt_failed', ['Insufficient Balance'])['retryable'])
        for errors, status, retryable in ((['request timed out'], None, True), (['429: Too Many Requests'], 429, True),
                                          (['500: upstream failure'], 500, True),
                                          (['400 registry.ollama.ai/library/gemma3:1b does not support tools'], 400, False),
                                          (['fetch failed: connect ECONNREFUSED 203.0.113.7:443'], None, True)):
            with self.subTest(errors=errors):
                self.assertEqual(classify_failure('model_error', errors, status)['retryable'], retryable)

    def test_a_stream_the_network_cut_midway_is_a_retryable_network_failure(self):
        # Node's fetch (undici) words for a connection that closed under a streaming reply.
        for text in ('terminated', 'TypeError: terminated', 'SocketError: other side closed', 'fetch failed',
                     'Premature close', 'socket hang up'):
            with self.subTest(text=text):
                failure = classify_failure('error', [text])
                self.assertEqual((failure['code'], failure['retryable']), ('network', True))
        # A run stopped or killed on this machine keeps its class: a stopped turn is never retried by itself.
        for reason, errors in (('cancelled', []), ('run_cancelled', []), ('error', ['Run terminated by the user']),
                               ('error', ['process terminated by signal 15']), ('error', ['用户终止了'])):
            with self.subTest(reason=reason, errors=errors):
                self.assertEqual(classify_failure(reason, errors)['code'], 'unknown')

    def test_a_model_without_tools_and_a_local_service_that_is_off_say_what_to_change(self):
        self.assertIn('不支持工具调用', classify_failure('model_error', ['400 x does not support tools'], 400)['public_message'])
        self.assertIn('本机的模型服务没有运行', classify_failure('model_error', ['connect ECONNREFUSED 127.0.0.1:1234'],
                                                        endpoint='http://127.0.0.1:1234/v1')['public_message'])

    def test_only_a_refused_connect_to_the_service_on_this_machine_is_a_local_service_that_is_off(self):
        # Pi's fetch adds the refused socket's address; it is the configured service only at the configured port.
        for endpoint, text in (('http://127.0.0.1:11434/v1', 'Connection error.: connect ECONNREFUSED 127.0.0.1:11434'),
                               ('http://localhost:1234/v1', 'Connection error.: connect ECONNREFUSED ::1:1234'),
                               ('http://[::1]:8080', 'connect ECONNREFUSED [::1]:8080')):
            with self.subTest(endpoint=endpoint):
                failure = classify_failure('model_error', [text], endpoint=endpoint)
                self.assertEqual((failure['code'], failure['retryable']), ('local_model_offline', False))
        # Text a service that answered sends, or a refused address that is not the configured service, keeps its class.
        for endpoint, text, status, code in (
                ('https://gateway.example.com/v1', 'Bad gateway, upstream connection refused 127.0.0.1', 502, 'provider_error'),
                ('https://gateway.example.com/v1', 'Bad gateway, upstream connection refused 127.0.0.1', None, 'provider_error'),
                ('https://gateway.example.com/v1', 'connect ECONNREFUSED 127.0.0.1:11434', None, 'network'),
                ('http://127.0.0.1:4000/v1', '502: Bad gateway, upstream connect ECONNREFUSED 127.0.0.1:8000', 502, 'provider_error'),
                ('http://127.0.0.1:4000/v1', 'connect ECONNREFUSED 127.0.0.1:40001', None, 'network'),
                (None, 'connect ECONNREFUSED 127.0.0.1:11434', None, 'network')):
            with self.subTest(endpoint=endpoint, text=text):
                failure = classify_failure('model_error', [text], status, endpoint=endpoint)
                self.assertEqual((failure['code'], failure['retryable']), (code, True))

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

    def test_the_detail_masks_every_credential_agentds_egress_masks(self):
        for text, shown in (('401: header Authorization: Token abcdef1234567890 rejected', '401: header Authorization: [redacted]'),
                            ('bad request: client_secret=SuperSecretValue123 invalid', 'bad request: client_secret=[redacted] invalid'),
                            ('Authorization: Basic dXNlcjpwYXNzd29yZA== denied', 'Authorization: Basic [redacted] denied'),
                            ('x: Authorization: Token abc password="line1\nLINE2SECRET" end', 'x: Authorization: [redacted]'),
                            ('quota exceeded for model x', 'quota exceeded for model x')):
            with self.subTest(text=text):
                self.assertEqual(classify_failure('model_error', [text], 401)['detail'], shown)


if __name__ == '__main__':
    unittest.main()
