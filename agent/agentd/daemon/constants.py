VIEW_FRESH = 300.0  # seconds a look stays in the context of later turns
LOOK_WAIT = 20.0  # seconds a line waits for a picture, and for its description by another model, before it goes on without
RECEIPTS_KEPT = 256
SPEECH_TRACES = 64
LINE_ENTRIES = 32
RAW_PAST = 600.0  # seconds back a record sent late is still taken
MAX_MESSAGE = 8000


def say_text(text, limit):
    return isinstance(text, str) and 0 < len(text.strip()) <= limit
CLEARABLE = ("view", "window_text")
SEEN = (*CLEARABLE, "activity")
