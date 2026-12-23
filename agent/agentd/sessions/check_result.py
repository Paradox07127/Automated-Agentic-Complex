import re

from sessions.events import command_text, tool_category

TEST_CMD = re.compile(r"unittest|pytest|swift test|xcodebuild\b.*\btest|_gate\.sh|\bgate\.sh|npm (run )?test|cargo test"
                      r"|go test")
COUNT = re.compile(r"Ran \d+ tests?|\d+ passed|\d+ failed|\d+ errors?\b|GATE PASS|GATE FAIL|\bFAILED\b|Executed \d+ tests?|^OK\b")
FAILED = re.compile(r"\bFAILED\b")
EXIT_TEXT = re.compile(r"Exit code (\d+)")


def parse(tool_name, tool_input, body):
    """(what ran, whether it failed); None for a command that runs no tests or whose end is not told."""
    match = TEST_CMD.search(command_text(tool_input) or '')
    if tool_category(tool_name) != 'command' or match is None:
        return None
    response, text, exit_code = body.get('tool_response'), body.get('error'), body.get('exit_code')
    if isinstance(response, dict):
        exit_code = response.get('exit_code', response.get('exit', exit_code))
        response = '\n'.join(response[k] for k in ('stdout', 'stderr') if isinstance(response.get(k), str))
    if not isinstance(text, str):
        text = response if isinstance(response, str) else ''
    if not isinstance(exit_code, int):
        exits = EXIT_TEXT.findall(text)
        exit_code = int(exits[-1]) if exits else None
    if not text and exit_code is None:
        return None
    return match[0], exit_code not in (0, None) or FAILED.search(text) is not None
