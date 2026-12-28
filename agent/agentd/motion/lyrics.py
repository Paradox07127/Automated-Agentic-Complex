"""An LRC, SRT, ASS or SSA file as the lyrics of a dance: when each line shows, its rows and, where the file has them, the times of their words."""
from itertools import zip_longest
import math
import re

FILES = {".lrc", ".srt", ".ass", ".ssa"}
WORD_S = 1  # how long the last word of a line is sung where the file does not say
TOGETHER_S = 0.1  # lines that start this close are one, and one that ends this much into the next ends as that starts
STAMP = r"(\d+):(\d+)(?:[.:](\d+))?"
SPAN = re.compile(r"\s*-->\s*".join([r"(\d+):(\d+):(\d+)[,.](\d+)"] * 2))
EVENT = "layer,start,end,style,name,marginl,marginr,marginv,effect,text".split(",")


def decoded(data):
    if data.startswith((b"\xff\xfe", b"\xfe\xff")): return data.decode("utf-16")
    if b"\0" in data: return data.decode("utf-16-be" if data.startswith(b"\0") else "utf-16-le")
    try: return data.decode("utf-8-sig")
    except UnicodeDecodeError: pass
    try: text = data.decode("cp932")
    except UnicodeDecodeError: return data.decode("gb18030")
    # Chinese in GB18030 reads as Japanese too, full of half-width signs.
    return text if len(re.findall("[ぁ-ヶ]", text)) >= len(re.findall("[｡-ﾟ]", text)) else data.decode("gb18030")


def clock(hours, minutes, seconds, fraction): return int(hours) * 3600 + int(minutes) * 60 + int(seconds) + float("0." + (fraction or "0"))


def lrc(text):
    offset = re.search(r"^\s*\[offset:\s*([+-]?\d+)\s*\]", text, re.I | re.M)
    earlier = int(offset[1]) / 1000 if offset else 0
    for line in text.splitlines():
        head = re.match(r"\s*(?:\[%s\]\s*)+" % STAMP, line)
        if not head: continue
        starts = [clock(0, *stamp) for stamp in re.findall(STAMP, head[0])]
        first, *rest = re.split(r"[<\[]%s[>\]]" % STAMP, line[head.end():])
        times, words = [starts[0], *(clock(0, *rest[i:i + 3]) for i in range(0, len(rest), 4))], [first, *rest[3::4]]
        for start in starts:
            # A line sung again has the times of its words from the first time.
            by = start - starts[0] - earlier
            yield start - earlier, None, [[at + by, to and to + by, word] for at, to, word in zip_longest(times, times[1:], words)] if rest else first


def srt(text):
    rows, start, to = None, 0, 0
    for line in text.splitlines():
        span = SPAN.search(line)
        if span: start, to, rows = clock(*span.groups()[:4]), clock(*span.groups()[4:]), True
        elif not line.strip(): rows = None
        elif rows: yield start, to, re.sub(r"</?[a-zA-Z][^>]*>|\{\\[^}]*\}", "", line)


def ass(text):
    order = EVENT
    for line in text.splitlines():
        kind, _, rest = line.partition(":")
        if kind == "Format": order = [name.strip().lower() for name in rest.split(",")]
        if kind not in ("Dialogue", "Comment"): continue
        event = dict(zip(order, rest.split(",", len(order) - 1)))
        effect, span = event.get("effect", "").strip().lower(), SPAN.match("%s-->%s" % (event.get("start"), event.get("end")))
        # An effect script keeps the sung line as a comment and writes its moving pieces as lines of their own.
        if not span or "text" not in event or effect == "fx" or kind == "Comment" and effect != "karaoke": continue
        start, to = clock(*span.groups()[:4]), clock(*span.groups()[4:])
        rows, sung, at, drawn = [[]], None, start, False
        for part in re.findall(r"\{[^}]*\}|[^{]+", event["text"]):
            if part[0] == "{":
                for tag, number in re.findall(r"\\([kK][fo]?|p)(\d+)", part):
                    if tag == "p": drawn = number != "0"
                    else: sung = [at, at + int(number) / 100]; at = sung[1]
            elif not drawn:
                for i, piece in enumerate(re.split(r"\\[Nn]", part.replace("\\h", " "))):
                    if i: rows.append([])
                    rows[-1].append([*(sung or [start, start]), piece])
        for row in rows: yield start, to, row if sung else "".join(piece for *_, piece in row)


def read(path):
    """The lines of the file path: [{from, to, rows: [{text, words?: [[from, to, text]]}]}] in seconds of the music, `to` None for as long as it
    lasts. Lines that start together are the rows of one; others may overlap."""
    found = []
    text = decoded(path.read_bytes())
    for start, to, row in sorted({".lrc": lrc, ".srt": srt}.get(path.suffix.lower(), ass)(text), key=lambda line: line[0]):
        start, to = round(start, 3), to and round(to, 3)
        line = found[-1] if found else None
        # The pieces of a moving line follow each other as fast, but do not overlap.
        if not line or start - line["from"] >= TOGETHER_S or line["to"] and line["to"] <= start: found.append(line := {"from": start, "to": to, "rows": []})
        if to: line["to"] = max(line["to"], to)
        words = [] if isinstance(row, str) else [word for word in row if word[2]]
        said = {"text": (row if isinstance(row, str) else "".join(word for *_, word in words)).strip()}
        if words: said["words"] = words
        if said["text"] and said not in line["rows"]: line["rows"].append(said)
    for line, after in zip_longest(found, found[1:]):
        # A line of an LRC file lasts until the next, which may be empty to end it.
        if after and (line["to"] is None or 0 < line["to"] - after["from"] < TOGETHER_S): line["to"] = after["from"]
        for row in line["rows"]:
            for word in row.get("words", []):
                word[:2] = [round(s, 3) for s in (word[0], word[1] or min(word[0] + WORD_S, line["to"] or math.inf))]
    found = [line for line in found if line["rows"]]
    if not found: raise ValueError("bad_lyrics: no lines with times in " + path.name)
    return found
