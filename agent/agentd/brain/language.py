"""The language the character replies in: code picks it from the setting, her voice and the user's own words, the model
is told by tag."""
import re

SUPPORTED = {"zh-Hans": "Simplified Chinese", "en": "English", "ja": "Japanese"}
# runtime setting `reply_language`; "harness" sends no language and leaves it to the harness's own configuration.
SETTINGS = ("auto", "zh-Hans", "en", "ja", "harness")
VOICE_LANGUAGES = {"zh": "zh-Hans", "en": "en", "ja": "ja"}  # a voice's language -> the reply language it reads
SYSTEM_RULE = ("Write everything the user will read or hear in the language named by the latest <reply_language> tag; "
               "keep code, identifiers, file names, product names and quoted material as they are.")

_FENCE = re.compile(r"```.*?(?:```|\Z)", re.S)
_INLINE = re.compile(r"`[^`\n]*`")
_URL = re.compile(r"\b[A-Za-z][A-Za-z0-9+.-]*://\S+|\bwww\.\S+")
_KANA = re.compile(r"[぀-ヿ]")
_HAN = re.compile(r"[㐀-䶿一-鿿豈-﫿]")
# A word of a file name, path or identifier (`main.py`, `config_file`) is not English.
_WORD = re.compile(r"(?<![\w./\\-])[A-Za-z]+(?![\w/\\-]|\.\w)")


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
    if han >= 2:
        return "zh-Hans"
    if not han and _WORD.search(text):
        return "en"
    return None


def mismatch(code, text):
    """True when the text clearly is a supported language other than code."""
    found = detect(text)
    if found is None or found == code:
        return False
    if code == "ja" and found == "zh-Hans" and _short_kanji(text):
        return False
    return True


class ReplyLanguage:
    """The language "auto" replies in: her voice's while she speaks with one, else the one pinned from the user's
    messages, which starts in the app's display language. voice() -> the language (zh, en, ja) of the voice she speaks
    with now, None while she has none."""

    def __init__(self, display="zh-Hans", voice=lambda: None):
        self.pinned = display
        self.voice = voice

    def follow(self, display):
        """The user changed the display language: "auto" replies in it until their words pin another."""
        self.pinned = display

    def observe(self, setting, user_text):
        if setting == "auto":
            found = detect(user_text)
            if found and not (self.pinned == "ja" and found == "zh-Hans" and _short_kanji(user_text)):
                self.pinned = found

    def current(self, setting):
        if setting == "harness":
            return None
        if setting != "auto":
            return setting
        return VOICE_LANGUAGES.get(self.voice()) or self.pinned

    def tag(self, setting):
        language = self.current(setting)
        return f"<reply_language>{SUPPORTED[language]}</reply_language>" if language else ""
