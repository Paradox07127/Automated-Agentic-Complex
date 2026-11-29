"""Spot assistant-voice replies (AI self-reference) and strip leaks for history replay."""
import re

_AI = re.compile("|".join((
    r"作为\s*(?:一个|一名)?\s*(?:ai|人工智能|(?:大)?语言模型)",
    r"我是\s*(?:一个|一名)?\s*(?:ai|人工智能|(?:大)?语言模型)",
    r"\bas an ai\b", r"\bas a (?:large )?language model\b",
    r"\bi am an ai\b", r"\bi'm an ai\b", r"\bi am a (?:large )?language model\b",
    r"ai\s*として", r"人工知能として", r"(?:大規模)?言語モデルとして",
    r"(?:私|わたし|僕|ぼく)は\s*(?:ai|人工知能|(?:大規模)?言語モデル)(?:です|だ|な|で)",
)), re.IGNORECASE)
# Inline markers (brain/markers.py) lead a reply's first line.
_MARKERS = re.compile(r"(?:\[(?:intent|point|motion):[^\]\n]*\][ \t]*)*")
_HEADING = re.compile(r" {0,3}#{1,6}[ \t]+(?=\S)")
_LIST = re.compile(r"[ \t]*(?:[-*•][ \t]+|\d+\.[ \t]+|\d+、[ \t]*)(?=\S)")
_SENTENCE = re.compile(r".*?(?:[。！？!?…]+[」』）)\"']*|\.+(?=\s|$)|$)[ \t]*")


def _prose(text):
    """Yield (line, inside_code) for each line; fence lines count as code."""
    fenced = False
    for line in text.split("\n"):
        bare = line.lstrip()
        fence = bare[_MARKERS.match(bare).end():].startswith("```")
        yield line, fenced or fence
        if fence:
            fenced = not fenced


def out_of_voice(text):
    lines = [line[_MARKERS.match(line).end():] for line, code in _prose(text) if not code]
    if any(_AI.search(line) for line in lines):
        return ["ai_self_reference"]
    return []


def strip_ai_self_reference(text):
    """Strip AI self-reference sentences from non-code lines while preserving Markdown headings and lists."""
    out = []
    for line, code in _prose(text):
        if code:
            out.append(line)
            continue
        lead = _MARKERS.match(line).group(0)
        rest = line[len(lead):]
        prefix_match = _LIST.match(rest) or _HEADING.match(rest)
        prefix = prefix_match.group(0) if prefix_match else ""
        content = rest[len(prefix):] if prefix_match else rest
        sentences = [m.group(0) for m in _SENTENCE.finditer(content) if m.group(0)]
        kept = [s for s in sentences if not _AI.search(s)]
        if len(kept) < len(sentences):
            content = "".join(kept).rstrip()
        if rest.strip() and not content.strip():
            if lead:
                out.append(lead.rstrip())
            continue
        out.append(lead + prefix + content)
    return "\n".join(out)


def for_replay(text):
    return strip_ai_self_reference(text)
