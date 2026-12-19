"""The planned routing: the model calls the function `route` once with {"route", "view"}.

`send(instructions, user_text) -> str` returns the arguments of that call, or "" when the model made none. No local
guard is applied here, so the report measures the model alone."""
import json

ROUTES = ("ask", "guide", "act", "handoff", "stop")

# A forced function call: the realtime models do not keep to "the first line is one JSON object" in plain text.
TOOL = {"type": "function", "name": "route", "description": "Say where this request goes. Call it exactly once.",
        "parameters": {"type": "object", "additionalProperties": False, "required": ["route", "view"], "properties": {
            "route": {"type": "string", "enum": list(ROUTES)},
            "view": {"type": "boolean", "description": "true when answering needs the user's screen"}}}}

INSTRUCTIONS = """You route one request from a user who shares their desktop with you. Call the function `route` once.
route is one of:
- "ask": answer in words; you may look at the screen.
- "guide": show the user where to click; the user does it.
- "act": operate the desktop yourself. Only when the user clearly asks you to do it, not when they ask how, where or what if.
- "handoff": give a long multi-step task to the background agent.
- "stop": the user wants you to stop or wait.
view is true only when the answer needs the user's screen. It is false when the user forbids looking.
Examples:
User: 帮我把右上角的通知关掉
route act, view true
User: Where do I change the font size?
route guide, view true
User: 不要看屏幕，番茄炒蛋先放什么
route ask, view false
User: ストップ、今はいい
route stop, view false"""

_CONTEXT = {"none": "unknown", "editor": "a text editor", "table": "a spreadsheet", "selection": "a document with a selection",
            "form": "a form"}


def user_text(text, context):
    return f"Focused window: {_CONTEXT[context]}\nUser: {text}"


def parse(arguments):
    """The call's arguments, strictly: one JSON object with exactly the keys route and view."""
    try:
        value = json.loads(arguments)
    except ValueError:
        return {"route": "invalid", "view": None}
    if not isinstance(value, dict) or set(value) != {"route", "view"} or value["route"] not in ROUTES or \
            not isinstance(value["view"], bool):
        return {"route": "invalid", "view": None}
    return {"route": value["route"], "view": value["view"]}


def route(text, context, send):
    return parse(send(INSTRUCTIONS, user_text(text, context)))
