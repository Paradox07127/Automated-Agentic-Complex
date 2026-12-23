import re

SUPPORTED = {"zh-Hans": "Simplified Chinese", "en": "English", "ja": "Japanese"}
# runtime setting `reply_language`; "harness" sends no language and leaves it to the harness's own configuration.
SETTINGS = ("auto", "zh-Hans", "en", "ja", "harness")
SYSTEM_RULE = ("Write everything the user will read or hear in the language named by the latest <reply_language> tag; "
               "keep code, identifiers, file names, product names and quoted material as they are.")

_FENCE = re.compile(r"```.*?(?:```|\Z)", re.S)
_INLINE = re.compile(r"`[^`\n]*`")
_URL = re.compile(r"\b[A-Za-z][A-Za-z0-9+.-]*://\S+|\bwww\.\S+")
_KANA = re.compile(r"[぀-ヿ]")
_HAN = re.compile(r"[㐀-䶿一-鿿豈-﫿]")
_WORD = re.compile(r"(?<![\w./\\'’-])([A-Za-z]+)(?:['’][A-Za-z]+)?(?![\w/\\-]|\.\w)")
# Words of English sentences that commands, error codes and the English in other languages' messages seldom hold.
_ENGLISH = frozenset("""I a an the my me you your we our us he she it its they them this that these those is are am was were
    be been does did can could will would should have has had what why how when where who which there please thank
    thanks let good morning afternoon evening night play some tell""".split())


def _clean(text):
    return _URL.sub(" ", _INLINE.sub(" ", _FENCE.sub(" ", text or "")))


def _short_kanji(text):
    # Shift_JIS has no simplified-only character such as 开, so such text is Chinese however short.
    han = "".join(_HAN.findall(_clean(text)))
    try:
        han.encode("shift_jis")
    except UnicodeEncodeError:
        return False
    return len(han) <= 4


def _english(text):
    """Three or more English words with one of them in _ENGLISH, or two that both are: "ok", "lol" and "npm run build"
    are not."""
    known = [w in _ENGLISH or w != "i" and w.lower() in _ENGLISH for w in _WORD.findall(text)]
    return any(known) if len(known) >= 3 else len(known) == 2 and all(known)


def localized(table, code):
    """The table's entry for the language code, Chinese when the table has none for it."""
    return table.get(code, table["zh-Hans"])


def detect(text):
    """'ja', 'zh-Hans' or 'en' when the text clearly is that language, else None; code and URLs do not count."""
    text = _clean(text)
    kana, han = len(_KANA.findall(text)), len(_HAN.findall(text))
    if kana >= 2 and (han == 0 or kana * 3 >= han):
        return "ja"
    # Han with a stray kana is Japanese written in kanji as often as Chinese with a borrowed の.
    if kana:
        return None
    english = _english(text)
    if han >= 2 or han and not english:
        return "zh-Hans"
    return "en" if english and not han else None


def mismatch(code, text):
    found = detect(text)
    if found is None or found == code:
        return False
    if code == "ja" and found == "zh-Hans" and _short_kanji(text):
        return False
    return True


class ReplyLanguage:
    def __init__(self, display="zh-Hans"):
        self.follow(display)

    def follow(self, display):
        self.pinned = display  # the language of the user's latest clear message, the display language before any
        # The language her speech recognition expects: that of two clear typed messages in a row. A spoken one was
        # heard in this language already and proves nothing.
        self.listened = display
        self._typed = None  # the language of the latest clear typed message

    def observe(self, setting, user_text, typed=True):
        if setting != "auto":
            return
        found = detect(user_text)
        if not found or self.pinned == "ja" and found == "zh-Hans" and _short_kanji(user_text):
            return
        self.pinned = found
        if typed:
            if found == self._typed:
                self.listened = found
            self._typed = found

    def current(self, setting):
        if setting == "harness":
            return None
        return self.pinned if setting == "auto" else setting

    def listening(self, setting):
        return self.listened if setting == "auto" else self.current(setting)

    def tag(self, setting):
        language = self.current(setting)
        return f"<reply_language>{SUPPORTED[language]}</reply_language>" if language else ""
