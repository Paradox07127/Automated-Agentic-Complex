import re

from sessions.events import command_text, tool_category

# A runner's name counts where a command starts, not in what another command looks for.
TEST_CMD = re.compile(r"(?:^|[;&|\n(]|\s-\w*c\s+['\"]?)\s*"
                      r"(?:\w+=\S*\s+|(?:env|time|nohup|timeout\s+\S+|(?:uv|poetry|pipenv)\s+run|bash|sh|zsh)\s+)*"
                      r"(?:(?:\S*python\S*|py)\s+(?:-[\w.]+\s+)*-m\s+|[^\s'\"]*[/\\])?[\w.-]*?"
                      r"(unittest|pytest|swift test|xcodebuild\b.*\btest|_gate\.sh|\bgate\.sh|npm (?:run )?test|cargo test|go test)"
                      r"(?:\.exe|(?<=npm run test):[\w:-]+)?(?=[\s'\";|&)]|$)")
COUNT = re.compile(r"Ran \d+ tests?|\d+ passed|\d+ failed|\d+ errors?\b|GATE PASS|GATE FAIL|\bFAILED\b|Executed \d+ tests?|^OK\b")
ANSI = re.compile(r"\x1b\[[0-9;]*m")
# "2 failed, 3 passed" and "1 error in 0.1s" are a runner's totals; "3 failed logins" is not.
FAILED = re.compile(r"\bFAILED\b|GATE FAIL|\b[1-9]\d* failed\b(?! (?!in\b)\w)|\b[1-9]\d* errors? in \d|with [1-9]\d* failures?\b")
PASSED = re.compile(r"\b\d+ passed\b|GATE PASS|Executed \d+ tests?\b|^OK\b|^PASS$|\*\* TEST SUCCEEDED \*\*", re.M)
EXIT_TEXT = re.compile(r"(?:Exit code:?|Process exited with code) (\d+)")


def parse(tool_name, tool_input, body):
    """(what ran, whether it failed); None for a command that runs no tests or whose end is not told."""
    if tool_category(tool_name) != 'command':
        return None
    match = TEST_CMD.search(command_text(tool_input) or '')
    if match is None:
        return None
    label = match[1]
    if body.get('hook_event_name') == 'PostToolUseFailure':
        return label, True
    response, text, exit_code = body.get('tool_response'), body.get('error'), body.get('exit_code')
    if isinstance(response, dict):
        if response.get('is_error') is True:
            return label, True
        exit_code = response.get('exit_code', response.get('exit', exit_code))
        response = '\n'.join(response[k] for k in ('stdout', 'stderr') if isinstance(response.get(k), str))
    if not isinstance(text, str):
        text = response if isinstance(response, str) else ''
    text = ANSI.sub('', text)
    if not isinstance(exit_code, int):
        exits = EXIT_TEXT.findall(text)
        exit_code = int(exits[-1]) if exits else None
    if exit_code is None and 'Process running with session ID' in text:
        return None
    if exit_code not in (0, None) or FAILED.search(text):
        return label, True
    if exit_code == 0 or PASSED.search(text):
        return label, False
    return None
