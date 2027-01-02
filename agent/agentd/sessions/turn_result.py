"""What the last user turn in a shared transcript did."""
import os
import re
from pathlib import PurePath

from sessions import check_result
from sessions.coding_log import _paths
from sessions.events import command_text, tool_category


def last_turn(records, cwd, mask, *, until=None):
    """records: transcript.records, newest first. No shared prompt means no turn to report."""
    asked, calls, results = [], [], {}
    said = end = ended_at = None
    parts = ((at, part) for _, at, line in records if until is None or at <= until for part in reversed(line))
    for at, part in parts:
        role = part["role"]
        if role == "user":
            asked.append(part["text"])
            if not part.get("added"):
                started_at = at
                break
        if role == "end":
            if not (end or said or calls or results):  # work after it goes on with the turn
                end, ended_at, said = part["end"], at, part.get("said")
        elif role == "agent" and not said:
            said = part["text"]
        elif role == "tool":
            calls.append(part)
        elif role == "result":
            results.setdefault(part["id"], part)
    else:
        return None

    files, checks, plan, whole = {}, {}, {}, True
    for call in reversed(calls):
        name, given = call["name"], call["input"]
        result = results.get(call["id"])
        category = tool_category(name)
        if category == "command" and (command := _test_command(command_text(given, mask=mask) or "")):
            checks[command] = "unknown"
            if not result:
                continue
            body = {"tool_response": result["text"], "exit_code": result.get("exit_code")}
            if result["ok"] is False:
                body["hook_event_name"] = "PostToolUseFailure"
            parsed = check_result.parse(name, given, body)
            line = command_text(given)
            after = line[check_result.TEST_CMD.search(line).end():]
            # Of `pytest && build` either may have failed: only the output tells.
            if parsed and not (parsed[1] and "&&" in after and not check_result.FAILED.search(result["text"])):
                checks[command] = "failed" if parsed[1] else "passed"
            continue
        if not result or not result["ok"]:
            continue
        if category == "write":
            for path in isinstance(given, dict) and given.get("paths") or _paths(given, None):
                file = PurePath(os.path.normpath(path))
                if cwd and file.is_relative_to(cwd):
                    file = file.relative_to(cwd)
                files[str(file)] = None
        elif not isinstance(given, dict):
            continue
        elif name == "update_plan" and "plan" in given:
            plan = {i: (step["step"], step["status"]) for i, step in enumerate(given["plan"])}
        elif name == "TodoWrite" and "todos" in given:
            plan = {i: (todo["content"], todo["status"]) for i, todo in enumerate(given["todos"])}
        elif name == "TaskCreate" and result["task_id"]:
            plan[result["task_id"]] = given["subject"], "pending"
        elif name == "TaskUpdate":
            key = given["taskId"]
            whole = whole and key in plan
            if given.get("status") == "deleted":
                plan.pop(key, None)
            else:
                subject, status = plan.get(key, ("", "pending"))
                plan[key] = given.get("subject", subject), given.get("status", status)

    return {"asked": mask("\n".join(reversed(asked)))[:1000], "said": mask(said)[:4000] if said else None,
            "files": [mask(path) for path in files],
            "checks": [{"command": mask(command), "result": outcome} for command, outcome in checks.items()],
            "left": [mask(subject) for subject, status in plan.values() if whole and status != "completed"],
            "started_at": started_at, "ended_at": ended_at, "end": end}


def _test_command(command):
    """The part of a shell line that runs the tests, without its variables and redirects; None when none does."""
    command = command.replace("\\\n", " ")
    match = check_result.TEST_CMD.search(command)
    return match and re.match(r"""(?:'[^']*'|"(?:\\.|[^"\\])*"|(?!\s*(?:[;|\n]|&&|(?:(?<=\s)\d)?>)).)*""",
                              re.sub(r"^[;&|(\s]*(?:\w+=\S*\s+)*", "", command[match.start():]), re.S)[0]
