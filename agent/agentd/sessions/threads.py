"""The day's arc from the episodes, without a model."""
import datetime


def _local(ts):
    return datetime.datetime.fromtimestamp(ts)


ARC_MAX = 8  # spans of a day's arc

ARC_CHARS = 600  # characters of a day's arc


def day_arc(episodes):
    """A day's episodes as "HH:MM–HH:MM title" spans joined by "; ", neighbours with one title merged."""
    if not episodes:
        return None
    spans = []  # [start, end, title]
    for episode in episodes:
        if spans and spans[-1][2] == episode["title"]:
            spans[-1][1] = episode["end"]
        else:
            spans.append([episode["start"], episode["end"], episode["title"]])
    if len(spans) > ARC_MAX:
        spans = [spans[round(i * (len(spans) - 1) / (ARC_MAX - 1))] for i in range(ARC_MAX)]
    text = "; ".join(f"{_local(start):%H:%M}–{_local(end):%H:%M} {title}" for start, end, title in spans)
    return text[:ARC_CHARS]
