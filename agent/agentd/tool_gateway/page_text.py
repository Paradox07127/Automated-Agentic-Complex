"""The text of a web page as Markdown: all of it but its menus."""
from itertools import chain, islice
import math
import re

from lxml import etree, html

from tool_gateway.web import CJK  # such a character weighs as much as two others

MARKS = ((b"\xef\xbb\xbf", "utf-8"), (b"\xff\xfe", "utf-16"), (b"\xfe\xff", "utf-16"))  # what a text in one of these may begin with
LATIN = {"iso-8859-1", "latin-1", "latin1", "windows-1252"}  # some servers say this of every page, and any bytes pass for it
DECLARED = re.compile(rb"""(?:charset|encoding)=["']?([\w-]+)""", re.I)
HEADINGS = ("h1", "h2", "h3", "h4", "h5", "h6")
NOT_TEXT = ("script", "style", "title", "meta", "link", "iframe", "object", "canvas", "video", "audio", "textarea", "input",
            "select", "option", "include-fragment")  # the last: what GitHub shows until a script has loaded a part
MENUS = {"nav", "footer", "dialog", "menu"}  # a list of long links in one of these is a menu too
BLOCKS = {"address", "article", "aside", "blockquote", "body", "caption", "center", "dd", "details", "div", "dl", "dt", "fieldset",
          "figcaption", "figure", "form", "head", "header", "hr", "html", "li", "main", "noscript", "ol", "p", "pre", "section",
          "summary", "table", "tbody", "template", "tfoot", "thead", "tr", "ul", *HEADINGS, *MENUS}
PARAGRAPH = 60  # from this weight a block is running text, not a label, a date or a button
HEADLINE = 20  # links of this weight on average are headlines, shorter ones a menu
MOST = 0.75
WIDEST = 30  # columns: a span moves no cell further right than this, for a page could ask for millions of empty cells
PRIME = 314159265358979323846264338327950292779  # not near a power of two: there, powers of 256 repeat within a sentence


def _added(mark):
    """mark, set apart from the page's own words as web.ADDED finds it."""
    return f"\ufde0{mark}\ufde1" if mark else ""


def _line(text):
    """text in one line; its indent stays, for a page of code can put each line into a block of its own."""
    return re.match(r"(?:[ \t\xa0]{2,}(?=\S))?", text)[0] + " ".join(text.split())


def decoded(body, charset):
    """The text in body; charset is what its server says."""
    declared = DECLARED.search(body[:4096])
    declared = declared[1].decode("ascii").lower() if declared else "utf-8"
    said = next((name for mark, name in MARKS if body.startswith(mark)), charset.lower() if charset else declared)
    first = "utf-8" if said in LATIN or not charset else said
    for name, errors in (first, "strict"), ("utf-8", "strict"), (said, "replace"), (declared, "replace"), ("utf-8", "replace"):
        try:
            # What a page calls gb2312 or gbk also uses characters that only gb18030 has.
            return body.decode("gb18030" if name in ("gb2312", "gbk") else name, errors=errors)
        except (LookupError, UnicodeError):  # not utf-8, or no name of an encoding
            pass


def _closed(element):
    """Whether element is hidden until the reader or a script opens it, as a tab or a collapsed part is."""
    return element.tag == "template" or element.get("hidden") is not None or "display:none" in element.get("style", "").replace(" ", "")


def _around(element, before, after):
    element.text = before + (element.text or "")
    if len(element):
        element[-1].tail = (element[-1].tail or "") + after
    else:
        element.text += after


def _strip(root):
    """Removes what no reader sees, and writes as text what a reader sees in another way."""
    for element in list(root.iter(*NOT_TEXT)):
        element.drop_tree()
    for formula in root.xpath("//math[not(ancestor::math)]"):
        formula.text = formula.get("alttext") or formula.findtext(".//annotation") or "".join(formula.itertext())
        del formula[:]
    code = set()  # what stands in code: there, nothing is added
    for element in list(root.iter()):
        if element.tag in ("pre", "code") or element.getparent() in code:
            code.add(element)
        elif element.tag in ("del", "s", "strike") and any(map(str.strip, element.itertext())):
            _around(element, _added("~~"), _added("~~"))
        elif element.tag == "a" and not element.tail and (following := element.getnext()) is not None and following.tag == "a":
            element.tail = " "  # a style keeps them apart
        if element.tag == "sup" or _closed(element) and element is not root:
            start = "".join(islice(chain.from_iterable(element.itertext()), PARAGRAPH))  # shorter than that, it is all there is
            in_cell = element.tag == "span" and next(element.iterancestors("td", "th"), None) is not None
            if element.tag == "sup" and re.match(r"[\w(+\-\u2212\u2013]", start.strip()):  # a note, [2] or *, begins with none of these
                # 10 to the 6th is not 106, and 2 to the n+1 not 2^n+1
                _around(element, *map(_added, ("^(", ")") if re.fullmatch(r"[+\-\u2212\u2013]?\w[\w.]*[^\w.)].*", start.strip(), re.S) else ("^", "")))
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
            # An answer under each of two questions is no copy; one that brings its question along is.
            drop = weights[element] != weights[parent] and (weights[element] == weights.get(element.getprevious()) or
                _closed(element) and weights[element] in seen and next(element.iter(*HEADINGS, "dt", "summary"), None) is not None)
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
    return "".join(element.itertext())


def _integer(text, otherwise):
    return int(text) if re.fullmatch(r"\s*[+-]?[0-9]{1,9}\s*", text or "") else otherwise


def _rough(root, left_out):
    """The rows of tables that hold more than paragraphs and line breaks, a list or another table say: each is a part of the page, no line."""
    rows, rough = {}, set()
    for element in root.iter():
        row = rows.get(element.getparent())
        if element in left_out or element.tag in BLOCKS and element.tag not in ("p", "div"):
            rough.add(row)
        rows[element] = element if element.tag == "tr" else row
    return rough


def _cell(cell):
    """The lines of the text in cell."""
    parts = []
    walk = etree.iterwalk(cell, events=("start", "end"))
    for event, part in walk:
        if part.tag == "br" or part.tag in BLOCKS:
            parts.append("\u2028")
        if event == "start" and part.tag == "code":
            # A line break at its edge parts it from what stands beside it; one that only the source has is a space.
            edge = "\u2028" if next(part.iterdescendants("br", *BLOCKS), None) is not None else " "
            code = _code(part)
            text = code.strip("\n")
            parts.append((edge if code[:1] == "\n" else "") + text.replace("\n", "\u2028") + (edge if code[-1:] == "\n" else ""))
            walk.skip_subtree()
        else:
            parts.append((part.text if event == "start" else part.tail) or "")
    return [line.replace("|", "\\|") for text in "".join(parts).split("\u2028") if (line := _line(text))]


def _columns(row, held):
    """(column -> the cell of row in it, held for the next row). held: column -> for how many rows more a cell from above fills it."""
    cells, below, column = {}, {}, 0
    for cell in row:
        while column in held:
            column += 1
        cells[column] = cell
        end = max(column + 1, min(column + _integer(cell.get("colspan"), 1), WIDEST))
        below.update(dict.fromkeys(range(column, min(end, WIDEST)), _integer(cell.get("rowspan"), 1)))
        column = end
    return cells, {column: rows - 1 for column, rows in {**held, **below}.items() if rows > 1}


def _markdown(root, left_out):
    """lists: for each list that is open, the number of its next item, None when it has none, and the step to the one after it."""
    lines, line, marks, quotes, lists, code = [], [], [""], 0, [], ""

    def end():
        text = "".join(line)
        line.clear()
        if text.strip() and text.strip() == code.strip():  # nothing but code
            lines.append(_added("```\n") + code + _added("\n```"))
        elif text := _line(text):
            lines.append(_added("> " * quotes + marks[-1]) + text)
            if marks[-1].endswith(("- ", ". ")):
                marks[-1] = " " * len(marks[-1])

    rough, held = _rough(root, left_out), {}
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
                back = element.get("reversed") is not None
                first = _integer(element.get("start"), len(element.findall("li")) if back else 1)
                lists.append((None if tag == "ul" else first, -1 if back else 1))
            elif tag == "li":
                number, step = lists[-1] if lists else (None, 0)
                if number is not None:
                    number = _integer(element.get("value"), number)
                    lists[-1] = number + step, step
                marks.append("  " * (len(lists) - 1) + ("- " if number is None else f"{number}. "))
            elif tag in HEADINGS:
                marks.append("#" * int(tag[1]) + " ")
            text = element.text or ""
            if tag == "pre" or tag == "code" and next(element.iterancestors("code"), None) is None and "\n" in "".join(element.itertext()).strip():
                text = code = _code(element).strip("\n")
                walk.skip_subtree()
            elif tag == "tr":
                above = held.get(element.getparent(), {})
                cells, held[element.getparent()] = _columns(element, above)
                texts = {} if element in rough else {column: found for column, cell in cells.items() if (found := _cell(cell))}
                # A row of one cell with blocks in it, or a long cell with many, is a frame around a part of the page.
                if element not in rough and (next(element.iterdescendants(*BLOCKS, "br"), None) is None or
                                             len(cells) > 1 and all(len(text) == 1 or sum(map(len, text)) < 5 * PARAGRAPH for text in texts.values())):
                    if texts:
                        columns = (f" {_added('<br>').join(texts[column])} " if column in texts else "" for column in range(max(*cells, *above, 0) + 1))
                        lines.append(_added("|") + _added("|").join(columns) + _added("|"))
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
    """(title, text, whether it has scripts) of the HTML page in body. web.ADDED finds in the text what does not stand on the page."""
    try:
        root = html.document_fromstring(decoded(body, charset).encode("utf-8"), parser=html.HTMLParser(
            encoding="utf-8", remove_comments=True, remove_pis=True, huge_tree=True))
    except etree.ParserError:  # nothing in it
        return None, "", False
    title = " ".join((root.findtext(".//title") or "").split())
    scripts = root.find(".//script") is not None
    _strip(root)
    left_out = _left_out(root)
    for image in root.iter("img"):  # not before: what stands for an icon would make a menu weigh more
        if image.get("alt", "").strip() and image.get("aria-hidden") != "true":
            image.text = _added(f"![{image.get('alt')}]")
    return title or None, _markdown(root, left_out), scripts
