"""The approval card for her forgetting a memory is in the app's display language, whatever language she replies in."""
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra import plugins  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402
from test_character_agent_runtime import chat  # noqa: E402
from support import until  # noqa: E402


class MemoryCardLanguageTests(integration.IntegrationFixture):
    def test_a_japanese_display_gets_a_japanese_card_while_she_replies_in_chinese(self):
        ident = self.server.memory.add('报告先给结论', 'asserted_by_user', kind='preference')

        def script(session, prompt, options):
            options['tool_handler']('memory_propose', {'operation': 'forget', 'fact_id': ident, 'expected_version': 1})
            yield from chat(session, prompt, options)
        self.script = script
        self.server.ui_language = 'ja'
        with patch.dict(plugins.resolved, plugins.DEFAULTS), patch.object(self.controller.semantic, 'reply', lambda: 'zh-Hans'):
            self.assertEqual(self.request('POST', '/say', {'text': '忘掉报告那条'})[0], 202)
            stack = self.server.stack_view

            def cards():
                stack.refresh()
                return [c for c in stack.view()['cards'] if c['kind'] == 'question']
            until(self, cards, timeout=3)
            data = cards()[0]['request']['data']
        self.assertEqual((data['preview']['title'], data['preview']['raw_input']), ('記憶を忘れる', {'内容': '报告先给结论'}))
        self.assertEqual(data['questions'][0]['question'], '今回のこの操作を許可しますか？')


if __name__ == '__main__':
    unittest.main()
