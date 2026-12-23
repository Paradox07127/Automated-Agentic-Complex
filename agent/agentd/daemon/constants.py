VIEW_FRESH = 300.0  # seconds a vision description stays in the mouth's context
RECEIPTS_KEPT = 256
SPEECH_TRACES = 64
LINE_ENTRIES = 32
FEEDBACK = ("useful", "dont_disturb", "dismissed", "less")
RAW_KINDS = ("app", "window", "focus", "value", "selection")
RAW_TEXT = {"app": 128, "bundle_id": 256, "window": 256, "doc": 512, "role": 64, "subrole": 64, "label": 120,
            "value": 2_000_000}
RAW_PAST = 600.0
MAX_SAY = 2000
MAX_MESSAGE = 8000


def say_text(text, limit):
    return isinstance(text, str) and 0 < len(text.strip()) <= limit
NO_HISTORY = {"error": "no_history", "detail": "对话记录未开启"}
CLEARABLE = ("view", "window_text", "page", "selection")
SEEN = (*CLEARABLE, "activity")
