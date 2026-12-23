"""The few phrases of a request that are read on this computer: what it quotes, and what it asks to be spared or asked."""
import re

# Literal text is data. Its verbs, question marks and takeover phrases grant no authority.
LITERAL = re.compile(r'''(?<!「)「[^」]*」|(?<!『)『[^』]*』|(?<!“)“[^”]*”|(?<!‘)‘[^’]*’|"(?:\\.|[^"\\])*"|(?<!\w)'[^'\n]*'(?!\w)|\x60[^\x60]*\x60''')


def outside(text):
    return LITERAL.sub(" … ", text or "").strip()


_NO_LIVE = re.compile(
    r"(?:不要|别|不用|不许|禁止|无需|不必|不走|不想|不使用|不需要)(?:再|调用|走|用|使用|开启|转交给|转到|切到|切换到|\s)*"
    r"(?:实时|付费|realtime|api)|"
    r"\b(?:do not|don['’]?t|never|without|avoid|no)\s+(?:(?:use|using|start|switch to|send to|the|a|paid)\s+)*"
    r"(?:real[ -]?time|live|api)\b|(?:リアルタイム|API)[^。！？\n]{0,10}(?:使わず|使わない|しないで)", re.I)


def forbids_live(text):
    return bool(_NO_LIVE.search(outside(text)))


_ASK_FIRST = re.compile(r"先(?:问|跟|和|让)(?:一?下|过|问)?我|问过我|问我一下再|(?:经|等)(?:过)?我(?:确认|同意)|我确认了再|(?<![点按击])确认后再|"
                        r"\bask me first\b|\bask (?:me )?before\b|\b(?:check|confirm) with me\b|\bafter i confirm\b|"
                        r"先に(?:聞い|確認)|確認してから", re.I)


def wants_confirmation(text):
    return bool(_ASK_FIRST.search(outside(text)))
