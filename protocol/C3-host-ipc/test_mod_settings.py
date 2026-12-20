import json
import unittest
import validate

C2A_HELLO = dict(v=1, type='hello', role='companion', pid=4243, protocol=1,
                 capabilities=['capsules_global', 'watchdog', 'actions', 'mod_settings'], build=dict(git='9e3c2555'))


def session(direction, *messages):
    return validate.check_lines(b''.join(json.dumps(m, ensure_ascii=False).encode() + b'\n' for m in messages), direction, session=True)


class ModSettingsContractTests(unittest.TestCase):
    def test_whole_line_is_at_most_65536_bytes(self):
        values = {f's{i:02d}' + 's' * 29: 255 for i in range(64)}
        appearances = {f'look{i}': values for i in range(40)}
        errors = session('c2a', C2A_HELLO, dict(v=1, type='set_character', id='aster', mod_settings=appearances))
        self.assertTrue(any('longer than 65536' in e for e in errors), errors)

    def test_text_with_nul_is_refused(self):
        hello = dict(v=1, type='hello', role='avatar', pid=51234, protocol=1, capabilities=[], character='bi\0rch')
        self.assertTrue(any('NUL' in e for e in session('a2c', hello)))
        self.assertTrue(any('NUL' in e for e in session('c2a', C2A_HELLO, dict(v=1, type='set_character', id='as\0ter'))))

if __name__ == '__main__':
    unittest.main()
