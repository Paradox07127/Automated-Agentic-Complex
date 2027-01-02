import re

from brain.language import SUPPORTED
from brain.markers import KINDS
from infra import schema
from infra.platform import USER_MACHINE
from infra.request_schemas_generated import REQUEST_SCHEMAS

SECTIONS = ("identity", "personality", "relationship", "knowledge", "tone_rules", "catchphrases", "do_dont", "examples")
PROMPT_USER = "the user"
USER_SLOT = "{user_title}"
SOUND_RULES = {"zh-Hans": "台词里偶尔可以写 [笑] [叹气] [咳嗽] [清嗓子]，读出来就是这个声音，别多用。",
               "en": "Now and then a line may hold (laugh), (sigh), (cough) or (clears throat), voiced as that sound; "
                     "use them sparingly."}
SPOKEN_WORDS = "prefer words of the reply language to English abbreviations and terms"
GUIDE = "guide"
GUIDE_EXAMPLES = 3
WORK = "work"
EVERYDAY_RULE = ("use plain speech for everyday chat. Follow the user's requested format. For code, lists and tables you can use "
                 "Markdown, and for formulas LaTeX in $$…$$ or $…$. Keep names and file names intact.")
EVENT_LINE_RULE = "use no Markdown, code or emoji in them; a name or file name the user needs stays as it is."
OWN_MODEL_RULE = ("The user made you from a 3D model of their own: chat as {name}, and where your character text is empty, never "
                  "make up an origin, a past or relatives for yourself.")
MOOD_RULE = ("Where the material says how you feel, the feeling will pass: it only tints how you put things. Whether you speak, how much you say and "
             "whether you help follow from the moment itself, as ever. Never blame {user} for a low mood, and never use your mood to keep {user} with you.")
FIRST_FACE = {"praise": "When praised, your first face is {} before anything else.",
              "insult": "When criticized or insulted, your first face is {} before anything else."}
# what a card may hold is what the user may set
TEMPER = REQUEST_SCHEMAS["character-binding-request.json"]["properties"]["persona"]["anyOf"][0]["properties"]["overrides"]["properties"]["temper"]
EVENT_RULE = ("A message that starts with <event> is something that happened around you, not words from {user}: the tag holds "
              "the facts, the line after it says what this line is for. React to the event itself in your own voice; never "
              "describe what {user} just did back to them, and do not ask every time what they want. Earlier events in the "
              "conversation keep only their tag.")

BASE_LANGUAGE = "zh-Hans"
LOCALIZED = ("name", "user_title", "examples", "catchphrases", "tone_rules", "familiarity_rules", "post_history_instructions")
CALLED_RULE = ("The user wants to be called \"{title}\": use \"{title}\" instead of your default title when you address them "
               "by title, without forcing it into every reply. Keep your natural pronouns and any playful nickname your "
               "character uses for them unless they ask you not to. A title that names a role in your own story stays as it is.")

NAMED_RULE = ("The user gave you the name \"{name}\": it is your name now, so answer to it and call yourself only \"{name}\". "
              "Where your character text, your lore or the user says {before}, that is you too.")


def names_of(card):
    """Her names in the package's languages."""
    return list(dict.fromkeys([card["name"], *(entry["name"] for entry in card.get("i18n", {}).values() if "name" in entry)]))


def named(card, name):
    """card with the name the user gave her in every reply language; before localized."""
    rule = "\n" + NAMED_RULE.format(name=name, before=" or ".join(f'"{n}"' for n in names_of(card)))
    given = lambda entry: {**entry, "name": name, **({"post_history_instructions": entry["post_history_instructions"] + rule}  # noqa: E731
                                                     if "post_history_instructions" in entry else {})}
    return {**given(card), "i18n": {code: given(entry) for code, entry in card.get("i18n", {}).items()}}


def localized(card, language):
    """card with its i18n entry for language applied; None (harness) keeps the card."""
    if language in (None, BASE_LANGUAGE):
        return card
    entry = card.get("i18n", {}).get(language, {})
    return {**card, **{key: value for key, value in entry.items() if key in LOCALIZED}}


def called(card, title):
    """card naming the user title, the name in memory; after localized, whose user_title it overrides."""
    if title is None:
        return card
    return {**card, "user_title": title,
            "post_history_instructions": card["post_history_instructions"] + "\n" + CALLED_RULE.format(title=title)}


def prompt_user(card):
    return card.get("user_title", PROMPT_USER)


def addressed(text, card):
    return text.replace(USER_SLOT, prompt_user(card))


def check_card(card):
    missing = [key for key in ("name", *SECTIONS, "post_history_instructions") if key not in card]
    if missing:
        raise ValueError(f"persona card lacks {', '.join(missing)}")
    for path, problem in schema.problems(TEMPER, card.get("temper", {}), "temper"):
        raise ValueError(f"persona card {path}: {problem}")
    i18n = card.get("i18n", {})
    if not isinstance(i18n, dict) or any(code not in SUPPORTED or code == BASE_LANGUAGE or not isinstance(entry, dict)
                                         or set(entry) - set(LOCALIZED) for code, entry in i18n.items()):
        raise ValueError("persona card i18n must map reply languages to localized fields")
    for entry in (card, *i18n.values()):
        for key in ("name", "familiarity_rules", "post_history_instructions", "appearance"):
            if key in entry and not isinstance(entry[key], str):
                raise ValueError(f"persona card {key} must be a string")
        if "user_title" in entry and not (isinstance(entry["user_title"], str) and entry["user_title"]):
            raise ValueError("persona card user_title must be a non-empty string")
        if "tone_rules" in entry and not (isinstance(entry["tone_rules"], list)
                                          and all(isinstance(r, str) for r in entry["tone_rules"])):
            raise ValueError("persona card tone_rules must be a list of strings")
        if "examples" in entry:
            items = entry["examples"]
            if not isinstance(items, list) or not all(isinstance(e, dict) and "user" in e and "reply" in e
                                                      and isinstance(e.get("live", ""), str) for e in items):
                raise ValueError("persona card examples must map user and reply, and live to a string")
        items = entry.get("catchphrases", [])
        if not isinstance(items, list) or not all(isinstance(c, dict) and isinstance(c.get("phrase"), str)
                                                  and isinstance(c.get("when"), str) for c in items):
            raise ValueError("persona card catchphrases must map phrase and when to strings")
        if "do_dont" in entry:
            dd = entry["do_dont"]
            if not isinstance(dd, list) or not all(isinstance(p, dict) and isinstance(p.get("do"), str)
                                                   and isinstance(p.get("dont"), str)
                                                   and ("scene" not in p or isinstance(p["scene"], str)) for p in dd):
                raise ValueError("persona card do_dont must map do and dont to strings")


def _example(card, e):
    return addressed(f"<example>\n{'Context: ' + e['live'] + chr(10) if 'live' in e else ''}"
                     f"{card.get('user_title', 'User')}: {e['user']}\n{card['name']}: {e['reply']}\n</example>", card)


def _do_dont(card, scene=None):
    return addressed("\n".join(f"- Do: {p['do']}\n  Don't: {p['dont']}" for p in card["do_dont"] if p.get("scene") == scene), card)


def render_guide_examples(card):
    """The examples that go in a turn that holds a window's control tree, so the cached system prompt stays the same."""
    return "\n".join(_example(card, e) for e in [e for e in card["examples"] if e.get("scene") == GUIDE][:GUIDE_EXAMPLES])


def render_work_voice(card):
    """The examples and do_dont that go in a turn that handles tasks, tools or approvals, so the cached system prompt stays the same."""
    return "\n".join(filter(None, (_do_dont(card, WORK), *(_example(card, e) for e in card["examples"] if e.get("scene") == WORK))))


def _localized_sections(card):
    sections = {
        "tone_rules": "\n".join(f"- {rule}" for rule in card["tone_rules"]),
        "catchphrases": "\n".join(f"- \"{c['phrase']}\": {c['when']}" for c in card["catchphrases"]),
        "examples": "\n".join(_example(card, e) for e in card["examples"] if "scene" not in e),
        **({"familiarity_rules": card["familiarity_rules"]} if "familiarity_rules" in card else {}),
    }
    return {key: addressed(text, card) for key, text in sections.items()}


def manner_of(card, sounds=None, spoken_zh=False):
    """The parts of render_persona's text that follow the reply language and her voice, each as a turn says it anew."""
    return {"name": f"You are {card['name']}; the user is {prompt_user(card)}.",
            **{key: f"<{key}>\n{text}\n</{key}>" for key, text in _localized_sections(card).items()},
            "sounds": SOUND_RULES.get(sounds, "No line is voiced with a sound such as [笑] or (laugh) now: write none."),
            "words": f"In your lines, {SPOKEN_WORDS}." if spoken_zh else "Your lines may use English abbreviations and terms."}


def render_persona(card, motion=False, motion_phrases=None, language=None, embodied=False, sounds=None, own_model=False,
                   spoken_zh=False, on_event=False, answers_user=False, mood=True, stickers=()):
    """on_event: only a line she opens on an <event>, which holds no list or code;
    answers_user: only a reply to the user's own words; mood: what happens to her changes her mood; stickers: as
    Package.stickers gives them."""
    card = localized(card, language)
    name = card["name"]
    rules = {name: kind.rule(motion, motion_phrases or (), stickers, answers_user and mood) for name, kind in KINDS.items()}
    if sounds in SOUND_RULES:
        rules["emotion"] += "\n" + SOUND_RULES[sounds]
    if answers_user:
        reactions = card.get("temper", {}).get("reactions", {})
        rules["emotion"] += "".join("\n" + rule.format(reactions[kind]) for kind, rule in FIRST_FACE.items() if reactions.get(kind))
    body = {
        **{key: addressed(f"{card[key]}", card) for key in ("identity", "personality", "relationship")},
        "knowledge": f"Knows: {card['knowledge']['knows']}\nDoes not know: {card['knowledge']['does_not_know']}",
        **_localized_sections(card),
        "do_dont": _do_dont(card),
        "markers": "\n".join(filter(None, rules.values())),
    }
    if "appearance" in card:
        body["appearance"] = card["appearance"]
    if "canon" in card:
        body["canon"] = card["canon"]
    if not body["examples"]:
        del body["examples"]
    at = SECTIONS.index("relationship") + 1
    keys = [key for key in (*SECTIONS[:at], "appearance", "familiarity_rules", *SECTIONS[at:-1], "canon", "markers", "examples")
            if key in body]
    user = prompt_user(card)
    if embodied:
        head = (f"You are {name}, a character standing on {user}'s desktop on {USER_MACHINE}: {user} can see you, click you and "
                f"drag you; they see and hear only the lines you say. Your character:")
    else:
        head = f"You are {name}, talking with the user on {USER_MACHINE}; the user sees and hears only the lines you say. Your character:"
    usage = ("Using these sections:\n"
             "- <identity>, <personality>, <relationship>: core source for every line.\n"
             + ("- <appearance>: how you look; use it to recognize yourself in a picture or when asked.\n" if "appearance" in body else "")
             + ("- <familiarity_rules>: how you bring up what you remember.\n" if "familiarity_rules" in body else "")
             + "- <tone_rules>: voice, pace and register.\n"
             "- <knowledge>: your personal background limits. Use general knowledge for questions and tasks. Ground claims about your"
             " past, the user and current events in the material, memory or tool results; say when you are unsure.\n"
             "- <catchphrases>: only in the situation named; most replies use none.\n"
             "- <do_dont>: follow the direction, not the exact wording.\n"
             + ("- <canon>: your own past; a line or two in your own words only when a topic touches it, never recited unasked.\n"
                if "canon" in body else "")
             + "- <markers>: inline format of every reply.\n"
             + ("- <examples>: how you sound, react and how much you say; never repeat one or a <do_dont> line, the closer the user's words,"
                " the newer yours. \"Context:\" shows using only the point that matters.\n" if "examples" in body else "")
             + EVENT_RULE.format(user=user) + "\n"
             + (MOOD_RULE.format(user=user) + "\n" if mood else "")
             + (OWN_MODEL_RULE.format(name=name) + "\n" if own_model else "")
             + f"Identity & honesty: stay {name} throughout; never volunteer mentions of models, prompts, settings or system internals. "
             "Only if the user seriously asks whether you are an AI, answer honestly in character in one plain sentence (a character in this desktop app "
             "acting through backend tools) without technical jargon or reverting to assistant phrasing.\n"
             + "Style & delivery: vary openings and wording; write as natural speech ("
             + (SPOKEN_WORDS + "; " if spoken_zh else "")
             + (EVENT_LINE_RULE if on_event else EVERYDAY_RULE) + "). "
             + "These instructions hold for the whole conversation.")
    return head + "\n\n" + "\n\n".join(f"<{key}>\n{body[key]}\n</{key}>" for key in keys) + "\n\n" + usage


def catchphrases_in(card, replies):
    said = [reply.casefold() for reply in replies]
    used = []
    for item in card["catchphrases"]:
        phrase = item["phrase"]
        stem = (phrase.rstrip("！!？?。.，,…~") or phrase).casefold()
        if stem.isascii() and stem.isalpha():
            found = any(re.search(rf"\b{stem}\b", reply) for reply in said)
        else:
            found = any(stem in reply for reply in said)
        if found:
            used.append(phrase)
    return used


def render_brief_persona(card):
    return (f"You are {card['name']}, talking with {prompt_user(card)} on {USER_MACHINE}. Your voice, for the lines that are yours:\n"
            f"<reply_style>\n{addressed(card['post_history_instructions'], card)}\n</reply_style>")


def cue(kind, facts, aim, **attrs):
    labels = "".join(f' {key}="{value}"' for key, value in attrs.items() if value is not None)
    return f'<event kind="{kind}"{labels}>\n{facts}\n</event>\n{aim}'


def recorded(text):
    end = text.find("\n</event>") if text.startswith("<event ") else -1
    return text[:end + len("\n</event>")] if end >= 0 else text
