"""The lyrics of a dance. An LRC or SRT file is when each line shows, its rows and, where it has them, the times of their words; an ASS or SSA file says how
its lines look and move and stays as it is, with the fonts it names."""
from functools import cache
from itertools import zip_longest
import math
import re
import struct

SCRIPTS = {".ass", ".ssa"}
FILES = {".lrc", ".srt", *SCRIPTS}
FONTS = {".ttf", ".otf", ".ttc", ".otc"}
WORD_S = 1  # how long the last word of a line is sung where the file does not say
TOGETHER_S = 0.1  # lines that start this close are one, and one that ends this much into the next ends as that starts
STAMP = r"(\d+):(\d+)(?:[.:](\d+))?"
SPAN = re.compile(r"\s*-->\s*".join([r"(\d+):(\d+):(\d+)[,.](\d+)"] * 2))
EVENT = "layer,start,end,style,name,marginl,marginr,marginv,effect,text".split(",")


def decoded(data):
    if data.startswith((b"\xff\xfe", b"\xfe\xff")): return data.decode("utf-16")
    if b"\0" in data: return data.decode("utf-16-be" if data.startswith(b"\0") else "utf-16-le")
    # A few short words of Chinese in GB18030, as 谢谢, are UTF-8 too: letters past the Latin ones, each of two high bytes.
    if data.isascii() or not re.fullmatch(rb"(?:[\0-\x7f]|[\xc9-\xdf][\xa1-\xbf])*", data):
        try: return data.decode("utf-8-sig")
        except UnicodeDecodeError: pass
    try: text = data.decode("cp932")
    except UnicodeDecodeError: return data.decode("gb18030")
    # Chinese in GB18030 reads as Japanese too, full of half-width signs.
    if len(re.findall("[ぁ-ヶ]", text)) >= len(re.findall("[｡-ﾟ]", text)): return text
    try: return data.decode("gb18030")
    except UnicodeDecodeError: return text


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
            yield start - earlier, None, [[at + by, None if to is None else to + by, word] for at, to, word in zip_longest(times, times[1:], words)] if rest else first


def srt(text):
    rows, start, to = None, 0, 0
    for line in text.splitlines():
        span = SPAN.search(line)
        if span: start, to, rows = clock(*span.groups()[:4]), clock(*span.groups()[4:]), True
        elif not line.strip(): rows = None
        elif rows: yield start, to, re.sub(r"</?[a-zA-Z][^>]*>|\{\\[^}]*\}", "", line)


def script_rows(text):
    """(kind, its fields) of the styles and the lines of an ASS file."""
    order = EVENT
    for line in text.splitlines():
        kind, _, rest = line.partition(":")
        if kind == "Format": order = [name.strip().lower() for name in rest.split(",")]
        elif kind in ("Style", "Dialogue"): yield kind, {key: value.strip() for key, value in zip(order, rest.split(",", len(order) - 1))}


def script_fonts(text):
    """{lower-case name: the name} of the fonts the words of an ASS file are in."""
    styles, named = {}, []
    for kind, row in script_rows(text):
        if kind == "Style": styles[row.get("name", "").lstrip("*")] = row.get("fontname", "")
        # From \p1 to \p0 a line draws a shape.
        elif re.sub(r"\{[^}]*\}", "", said := re.sub(r"\{[^}]*\\p[1-9].*?(\{[^}]*\\p0|$)", r"\1", row.get("text", ""))).strip():
            named += [styles.get(name, styles.get("Default", "")) for name in (row.get("style", "").lstrip("*"), *re.findall(r"\\r([^\\})]+)", said))]
            named += re.findall(r"\\fn([^\\})]+)", said)
    # @ turns the letters of a font for upright text.
    return {name.casefold(): name for name in (name.strip().lstrip("@") for name in named) if name}


def font_names(path):
    """The lower-case names libass knows the faces in a font file by: the family, full and PostScript names for Windows, those for a Mac only of a face without;
    none where the file does not read."""
    names = set()
    try:
        with path.open("rb") as file:
            def at(place, size): file.seek(place); return file.read(size)
            faces = struct.unpack(">%dI" % (count := int.from_bytes(at(8, 4))), at(12, 4 * count)) if at(0, 4) == b"ttcf" else (0,)
            for face in faces:
                tables = {tag: place for tag, _, place, _ in struct.iter_unpack(">4s3I", at(face + 12, 16 * int.from_bytes(at(face + 4, 2))))}
                count, words = struct.unpack(">2H", at(tables[b"name"] + 2, 4)); by = {}
                for system, _, _, what, size, place in struct.iter_unpack(">6H", at(tables[b"name"] + 6, 12 * count)):
                    if what in (1, 4, 6): by.setdefault(system, set()).add(at(tables[b"name"] + words + place, size).decode("mac_roman" if system == 1 else "utf-16-be", "replace").casefold())
                names |= by.get(3) or by.get(1, set())
    except (OSError, KeyError, struct.error, MemoryError): return set()
    return names


known_names = cache(font_names)  # a scan and an import look through one folder for each of its scripts


def font_files(names, paths):
    """The files among paths that have a font of names, which loses the names they have."""
    found = {path: names.keys() & known_names(path) for path in sorted(paths) if path.suffix.lower() in FONTS}
    for had in found.values():
        for name in had: names.pop(name, None)
    return [path for path, had in found.items() if had]


def beside(path):
    """The files in the folder of path, the folders in that and a folder of fonts next to it."""
    folder = path.parent
    return {*folder.glob("*"), *folder.glob("*/*"), *(file for near in folder.parent.glob("*/") if re.search("font|字体|字體|フォント", near.name, re.I) for file in near.glob("*"))}


def read(path):
    """The text of an ASS or SSA file, else the lines of the file path: [{from, to, rows: [{text, words?: [[from, to, text]]}]}] in seconds of the music, `to` None for as long as it
    lasts. Lines that start together are the rows of one; others may overlap."""
    found = []
    text = decoded(path.read_bytes())
    if path.suffix.lower() in SCRIPTS:
        if any(kind == "Dialogue" and SPAN.match("%s-->%s" % (row.get("start"), row.get("end"))) for kind, row in script_rows(text)): return text
        raise ValueError("bad_lyrics: no lines with times in " + path.name)
    for start, to, row in sorted((lrc if path.suffix.lower() == ".lrc" else srt)(text), key=lambda line: line[0]):
        start, to = round(start, 3), to and round(to, 3)
        line = found[-1] if found else None
        # Short lines may follow each other as fast, but do not overlap.
        if not line or round(start - line["from"], 3) >= TOGETHER_S or line["to"] is not None and line["to"] <= start: found.append(line := {"from": start, "to": to, "rows": []})
        if to is not None: line["to"] = max(line["to"], to)
        words = [] if isinstance(row, str) else [word for word in row if word[2]]
        said = {"text": (row if isinstance(row, str) else "".join(word for *_, word in words)).strip()}
        if words: said["words"] = words
        if said["text"] and said not in line["rows"]: line["rows"].append(said)
    for line, after in zip_longest(found, found[1:]):
        # A line of an LRC file lasts until the next, which may be empty to end it.
        if after and (line["to"] is None or 0 < round(line["to"] - after["from"], 3) < TOGETHER_S): line["to"] = after["from"]
        for row in line["rows"]:
            for word in row.get("words", []):
                word[:2] = [round(s, 3) for s in (word[0], min(word[0] + WORD_S, math.inf if line["to"] is None else line["to"]) if word[1] is None else word[1])]
    found = [line for line in found if line["rows"]]
    if not found: raise ValueError("bad_lyrics: no lines with times in " + path.name)
    return found
