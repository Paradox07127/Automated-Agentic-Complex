"""The text of a web page as Markdown: all of it but its menus."""
from itertools import chain, islice
import math
import re

from lxml import etree, html

CJK = re.compile("[\u3040-\u30ff\u3400-\u9fff]")  # such a character weighs as much as two others
DECLARED = re.compile(rb"""(?:charset|encoding)=["']?([\w-]+)""", re.I)
HEADINGS = ("h1", "h2", "h3", "h4", "h5", "h6")
NOT_TEXT = ("script", "style", "title", "meta", "link", "iframe", "object", "canvas", "video", "audio", "textarea", "input",
            "select", "option", "include-fragment")  # the last: what GitHub shows until a script has loaded a part
MENUS = {"nav", "footer", "dialog", "menu"}  # a list of long links in one of these is a menu too
BLOCKS = {"address", "article", "aside", "blockquote", "body", "caption", "center", "dd", "details", "div", "dl", "dt", "fieldset",
          "figcaption", "figure", "form", "head", "header", "hr", "html", "li", "main", "noscript", "ol", "p", "pre", "section",
          "summary", "table", "tbody", "template", "tfoot", "thead", "tr", "ul", *HEADINGS}
PARAGRAPH = 60  # from this weight a block is running text, not a label, a date or a button
HEADLINE = 20  # links of this weight on average are headlines, shorter ones a menu
MOST = 0.75
PRIME = 314159265358979323846264338327950292779  # not near a power of two: there, powers of 256 repeat within a sentence


def _line(text):
    """text in one line; its indent stays, for a page of code can put each line into a block of its own."""
    return re.match(r"(?:[ \t\xa0]{2,}(?=\S))?", text)[0] + " ".join(text.split())


def decoded(body, charset):
    """The text in body; charset is what its server says."""
    declared = DECLARED.search(body[:4096])
    names = charset, declared and declared[1].decode("ascii"), "utf-8"
    for name, errors in ("utf-8", "strict"), *((name.lower(), "replace") for name in names if name):
        try:
            # What a page calls gb2312 or gbk also uses characters that only gb18030 has.
            return body.decode("gb18030" if name in ("gb2312", "gbk") else name, errors=errors)
        except (LookupError, UnicodeError):  # not utf-8, or no name of an encoding
            pass


def _closed(element):
    """Whether element is hidden until the reader or a script opens it, as a tab or a collapsed part is."""
    return element.tag == "template" or element.get("hidden") is not None or "display:none" in element.get("style", "").replace(" ", "")


def _strip(root):
    """Removes what no reader sees."""
    for element in list(root.iter(*NOT_TEXT)):
        element.drop_tree()
    for element in list(root.iter()):
        if element.tag == "sup" or _closed(element) and element is not root:
            start = "".join(islice(chain.from_iterable(element.itertext()), PARAGRAPH))  # shorter than that, it is all there is
            in_cell = element.tag == "span" and next(element.iterancestors("td", "th"), None) is not None
            if element.tag == "sup" and start.strip()[:1].isalnum():
                element.text = "^" + (element.text or "")  # 10 to the 6th is not 106
            # The number that puts a cell of a table in order, or data for a script.
            elif _closed(element) and (in_cell and len(start) < PARAGRAPH and not any(map(str.isalpha, start)) or
                                       element.tag not in ("pre", "code") and not len(element) and (element.text or "").strip().startswith('{"')):
                element.drop_tree()


def _weights(root):
    """element -> (weight of its paragraphs, of all its text outside links, of its links, number of its links, its words as a number, their size)
    That number is the bytes of the words, without spaces, read as one large number, modulo PRIME: by chance no two parts of a page share it."""
    block, linked, texts, weights, number, size = {}, {}, {}, {}, 0, 0
    for event, element in etree.iterwalk(root, events=("start", "end")):
        parent = element.getparent()
        if event == "start":
            block[element] = element if parent is None or element.tag in BLOCKS else block[parent]
            linked[element] = element.tag == "a" or parent is not None and linked[parent]
            weights[element] = number, size  # of all words before it
            text, holder = element.text, element
        else:
            own = [" ".join(" ".join(part).split()) for part in texts.get(element, ("", ""))]
            outside, links = (len(words) + len(CJK.findall(words)) for words in own)
            own = outside if outside >= PARAGRAPH else 0, outside, links, element.tag == "a" and any(map(str.strip, element.itertext()))
            before, start = weights[element]
            words = (number - before * pow(256, size - start, PRIME)) % PRIME, size - start
            weights[element] = *map(sum, zip(own, *(weights[child] for child in element))), *words
            text, holder = element.tail, parent
        if text and holder is not None:
            texts.setdefault(block[holder], ([], []))[linked[holder]].append(text)
            words = "".join(text.split()).encode()
            number, size = (number * pow(256, len(words), PRIME) + int.from_bytes(words)) % PRIME, size + len(words)
    return weights


def _left_out(root):
    """The parts that are mostly links and hold no paragraph, and a second copy that is closed or stands right after the first.
    Nothing else is left out, wherever it stands: the same words under another heading say something new."""
    weights = _weights(root)
    # The smallest part with most of the paragraphs keeps its links. A page that is a list, a table or a shop window is that part as a whole.
    paragraphs, outside, *_ = weights[root]
    *_, main = root, *(element for element in root.iter() if 2 * paragraphs > outside and weights[element][0] >= MOST * paragraphs)
    seen, least = set(), {}  # least: links of this weight, on average, are no menu; what is left out is not in it
    for element in root.iter():
        parent = element.getparent()
        if parent is not None and parent not in least:
            continue
        paragraphs, outside, links, count, *_ = weights[element]
        around = HEADLINE if parent is None else least[parent]
        least[element] = 0 if element is main else math.inf if element.tag in MENUS or element.get("role") == "navigation" else \
            max(around, HEADLINE) if _closed(element) else around
        if element is root or element.tag not in BLOCKS or element.tag in ("li", "tr", "pre"):  # half a list or a table misleads
            continue
        if not paragraphs:
            drop = links > MOST * (links + outside) and 2 < count and links < least[element] * count
        else:  # a wrapper weighs the same as the one part in it
            drop = weights[element] != weights[parent] and weights[element] in (seen if _closed(element) else [weights.get(element.getprevious())])
            seen.add(weights[element])
        if drop:
            del least[element]
    return weights.keys() - least


def _code(element):
    """The text of element with a line break where the page has a br or gives a line a block of its own."""
    last = {}  # part -> the last character in it
    for part in reversed(list(element.iterdescendants())):
        last[part] = next((text for child in reversed(part) for text in (child.tail, last[child]) if text), part.text or "")[-1:]
        if (part.tag == "br" or part.tag in BLOCKS) and last[part] != "\n" and not (part.tail or "").startswith("\n"):
            part.tail = "\n" + (part.tail or "")
    return "".join(element.itertext()).strip("\n")


def _markdown(root, left_out):
    """lists: for each list that is open, the number of its next item, None when it has none."""
    lines, line, marks, quotes, lists, code = [], [], [""], 0, [], ""

    def end():
        text = "".join(line)
        line.clear()
        if text.strip() and text.strip() == code.strip():  # nothing but code
            lines.append(f"```\n{code}\n```")
        elif text := _line(text):
            lines.append("> " * quotes + marks[-1] + text)
            if marks[-1].endswith(("- ", ". ")):
                marks[-1] = " " * len(marks[-1])

    walk = etree.iterwalk(root, events=("start", "end"))
    for event, element in walk:
        tag = element.tag
        if tag in BLOCKS or tag == "br":
            end()
            code = ""
        if element in left_out:
            if event == "start":
                walk.skip_subtree()
            else:
                line.append(element.tail or "")
        elif event == "start":
            if tag == "blockquote":
                quotes += 1
            elif tag in ("ul", "ol"):
                start = element.get("start", "")
                lists.append(None if tag == "ul" else int(start) if start.isdecimal() else 1)
            elif tag == "li":
                number = lists[-1] if lists else None
                marks.append("  " * (len(lists) - 1) + ("- " if number is None else f"{number}. "))
                if number is not None:
                    lists[-1] += 1
            elif tag in HEADINGS:
                marks.append("#" * int(tag[1]) + " ")
            text = element.text or ""
            if tag == "pre" or tag == "code" and next(element.iterancestors("code"), None) is None and "\n" in "".join(element.itertext()).strip():
                text = code = _code(element)
                walk.skip_subtree()
            elif tag == "tr" and not any(cell.tag in BLOCKS or cell.tag == "br" for cell in element.iterdescendants()):
                cells = [_line("".join(cell.itertext()) + (cell.tail or "")) for cell in element]
                if any(cells):
                    lines.append(f"| {' | '.join(cells)} |")
                walk.skip_subtree()
            elif tag == "math":
                text = element.get("alttext") or element.findtext(".//annotation") or "".join(element.itertext())
                walk.skip_subtree()
            line.append(text)
        else:
            if tag == "blockquote":
                quotes -= 1
            elif tag in ("ul", "ol"):
                lists.pop()
            elif tag == "li" or tag in HEADINGS:
                marks.pop()
            elif tag in ("td", "th"):
                line.append(" ")
            if element is not root:
                line.append(element.tail or "")
    end()
    return "\n".join(lines)


def page_text(body, charset=None):
    """(title, text) of the HTML page in body."""
    try:
        root = html.document_fromstring(decoded(body, charset).encode("utf-8"), parser=html.HTMLParser(
            encoding="utf-8", remove_comments=True, remove_pis=True, huge_tree=True))
    except etree.ParserError:  # nothing in it
        return None, ""
    title = " ".join((root.findtext(".//title") or "").split())
    _strip(root)
    return title or None, _markdown(root, _left_out(root))
