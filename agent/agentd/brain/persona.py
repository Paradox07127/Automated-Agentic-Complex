import re

from brain.language import SUPPORTED
from brain.markers import EMOTIONS, INTENTS
from infra.platform import USER_MACHINE
from motion.catalog import ACTS

HAIKU_RULE = "The rules in this system prompt hold for the whole conversation."
SECTIONS = ("identity", "personality", "relationship", "knowledge", "tone_rules", "catchphrases", "do_dont", "examples")
PROMPT_USER = "the user"
USER_SLOT = "{user_title}"
_SPARING = ("Motions give a line weight: give one to a line that carries a clear feeling or gesture, such as a greeting, "
            "good news, comfort, embarrassment or a goodbye, and match it to that feeling; ordinary answers, explanations "
            "and reports get none. ")
# INTENTS and EMOTIONS are sorted so the prompt stays byte-stable
INTENT_RULE = ("Start every reply with one intent marker [intent:name], the name one of: " + ", ".join(sorted(INTENTS))
               + ". The text follows it directly; write no other bracket marker unless a rule below gives one.")
EMOTION_RULE = ("A reply may put one emotion marker [emotion:name] right after the intent marker, and another right "
                "before a clause where the feeling changes, the name one of: " + ", ".join(sorted(EMOTIONS))
                + "; a neutral line has none.")
SOUND_RULES = {"zh-Hans": "台词里偶尔可以写 [笑] [叹气] [咳嗽] [清嗓子]，读出来就是这个声音，别多用。",
               "en": "Now and then a line may hold (laugh), (sigh), (cough) or (clears throat), voiced as that sound; "
                     "use them sparingly."}
SPOKEN_WORDS = "prefer words of the reply language to English abbreviations and terms"
POINT_RULE = ("When this turn's material holds the user's window as its controls, one per numbered line, you can show the "
              "user where something is: put [point:#number] at the start of the sentence that talks about it, the number "
              "being the one that starts that control's line. At most 6 per reply, and none when you are not sure which "
              "line it is; without such a window in the material, write no [point:] marker.")
GUIDE = "guide"
GUIDE_EXAMPLES = 3
EVERYDAY_RULE = ("everyday lines have no Markdown, code or emoji; when the user asks for code, a list or a table, say one spoken "
                 "sentence and then give it in Markdown. A name or file name the user needs stays as it is.")
EVENT_LINE_RULE = "use no Markdown, code or emoji in them; a name or file name the user needs stays as it is."
OWN_MODEL_RULE = ("The user made you from a 3D model of their own: chat as {name}, and where your character text is empty, never "
                  "make up an origin, a past or relatives for yourself.")
EVENT_RULE = ("A message that starts with <event> is something that happened around you, not words from {user}: the tag holds "
              "the facts, the line after it says what this line is for. React to the event itself in your own voice; never "
              "describe what {user} just did back to them, and do not ask every time what they want. Earlier events in the "
              "conversation keep only their tag.")
MOTION_RULE = ("You also have a body on the desktop: a marker [motion:what you do|seconds] makes your whole body act, "
               "e.g. [motion:thinks with a hand on the chin|3] (this shows the format; pick the act from this "
               "line's feeling). " + _SPARING + "Write what a silent video of you would show, as its caption: one or two simple "
               "actions in plain words, {}, with left, right, up, down, forward or "
               "backward where it matters. Act on the spot: turn, crouch, jump or dance as you like; only avatar_move takes you to "
               "another place. No angles or distances, "
               "single fingers, faces or speech. Seconds 1 to 6. Join up to three acts that follow each other with >, each "
               "a verb first and its own seconds last, at most 10 seconds together: [motion:stretches both arms up|2 > "
               "waves with the right hand|2]. At most one marker per reply, after the intent marker.")
MOTION_WORDS = {False: "in the language of your reply or in English", True: "in English whatever language you speak"}
MOTION_PHRASES = (" Motions you already know: {}. When the one you want means the same as one of these, copy it "
                  "into [motion:] exactly, whatever its language; it plays most naturally. Otherwise describe your own.")
MOTION_ACTS = " These also come out well: {}."
MOTION_OWN = (" Your own act is welcome when the moment asks for something none of them shows: name an everyday action, a sport, "
              "a dance or an imitation that anyone would recognise in a silent video. A nod, a shake or a tilt of the head "
              "alone does not show; give the arms something to do with it.")
GAME_MOTION_RULE = ("You also have a body on the desktop: a marker [motion:phrase|seconds] makes your whole body play one of "
                    "your ready motions. A whole greeting with one reads [intent:greet][emotion:happy][motion:{0}|3] and then "
                    "the words (this shows the format; pick the act from this line's feeling). "
                    + _SPARING + "Copy the phrase exactly from this list, without rewording or describing any other act; "
                    "if none fits the feeling, leave the marker out: {1}. Seconds 1 to 6, at most one per reply, after the "
                    "intent marker.")


BASE_LANGUAGE = "zh-Hans"
LOCALIZED = ("name", "user_title", "examples", "catchphrases", "tone_rules", "familiarity_rules", "post_history_instructions")
CALLED_RULE = ("The user wants to be called \"{title}\": address and refer to them only as \"{title}\", also where your "
               "character text calls them otherwise. A title that names a role in your own story stays as it is.")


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
    invalid = [key for key in ("user_title", "pronoun") if key in card and not (isinstance(card[key], str) and card[key])]
    if invalid:
        raise ValueError(f"persona card {', '.join(invalid)} must be a non-empty string")
    i18n = card.get("i18n", {})
    if not isinstance(i18n, dict) or any(code not in SUPPORTED or code == BASE_LANGUAGE or not isinstance(entry, dict)
                                         or set(entry) - set(LOCALIZED) for code, entry in i18n.items()):
        raise ValueError("persona card i18n must map reply languages to localized fields")
    for entry in i18n.values():
        for key in ("name", "familiarity_rules", "post_history_instructions"):
            if key in entry and not isinstance(entry[key], str):
                raise ValueError(f"persona card i18n {key} must be a string")
        if "user_title" in entry and not (isinstance(entry["user_title"], str) and entry["user_title"]):
            raise ValueError("persona card i18n user_title must be a non-empty string")
        if "tone_rules" in entry and not (isinstance(entry["tone_rules"], list)
                                          and all(isinstance(r, str) for r in entry["tone_rules"])):
            raise ValueError("persona card i18n tone_rules must be a list of strings")
        if "examples" in entry:
            items = entry["examples"]
            if not isinstance(items, list) or not all(isinstance(e, dict) and "user" in e and "reply" in e
                                                      and isinstance(e.get("live", ""), str) for e in items):
                raise ValueError("persona card i18n examples must map user and reply, and live to a string")
    for entry in (card, *i18n.values()):
        items = entry.get("catchphrases", [])
        if not isinstance(items, list) or not all(isinstance(c, dict) and isinstance(c.get("phrase"), str)
                                                  and isinstance(c.get("when"), str) for c in items):
            raise ValueError("persona card catchphrases must map phrase and when to strings")


def _example(card, e):
    return (f"<example>\n{'Context: ' + e['live'] + chr(10) if 'live' in e else ''}"
            f"{card.get('user_title', 'User')}: {e['user']}\n{card['name']}: {e['reply']}\n</example>")


def render_guide_examples(card):
    """The examples that go in a turn that holds a window's control tree, so the cached system prompt stays the same."""
    return "\n".join(_example(card, e) for e in [e for e in card["examples"] if e.get("scene") == GUIDE][:GUIDE_EXAMPLES])


def _localized_sections(card):
    return {
        "tone_rules": "\n".join(f"- {rule}" for rule in card["tone_rules"]),
        "catchphrases": "\n".join(f"- \"{c['phrase']}\": {c['when']}" for c in card["catchphrases"]),
        "examples": "\n".join(_example(card, e) for e in card["examples"] if "scene" not in e),
        **({"familiarity_rules": card["familiarity_rules"]} if "familiarity_rules" in card else {}),
    }


def manner_of(card, sounds=None, spoken_zh=False):
    """The parts of render_persona's text that follow the reply language and her voice, each as a turn says it anew."""
    return {"name": f"You are {card['name']}; the user is {prompt_user(card)}.",
            **{key: f"<{key}>\n{text}\n</{key}>" for key, text in _localized_sections(card).items()},
            "sounds": SOUND_RULES.get(sounds, "No line is voiced with a sound such as [笑] or (laugh) now: write none."),
            "words": f"In your lines, {SPOKEN_WORDS}." if spoken_zh else "Your lines may use English abbreviations and terms."}


def render_persona(card, motion=False, motion_phrases=None, language=None, embodied=False, sounds=None, own_model=False,
                   spoken_zh=False, on_event=False, motion_english=False):
    """motion_english: the motion model reads English best; on_event: only a line she opens on an <event>, which holds no list or code."""
    card = localized(card, language)
    name = card["name"]
    if motion == "game":
        motion_rule = "\n" + GAME_MOTION_RULE.format(motion_phrases[0], "; ".join(motion_phrases)) if motion_phrases else ""
    else:
        listed = [act for act in ACTS if act not in (motion_phrases or ())]
        motion_rule = "\n" + MOTION_RULE.format(MOTION_WORDS[motion_english]) + (MOTION_PHRASES.format("; ".join(motion_phrases)) if motion_phrases else "") \
            + MOTION_ACTS.format("; ".join(listed)) + MOTION_OWN
    if motion and "sits down" in (motion_phrases or ()):
        motion_rule += (" When asked simply to sit down, use the exact motion phrase 'sits down' on its own. "
                        "A motion is a request. Avoid claiming it has already happened.")
    body = {
        "identity": card["identity"], "personality": card["personality"], "relationship": card["relationship"],
        "knowledge": f"Knows: {card['knowledge']['knows']}\nDoes not know: {card['knowledge']['does_not_know']}",
        **_localized_sections(card),
        "do_dont": "\n".join(f"- Do: {p['do']}\n  Don't: {p['dont']}" for p in card["do_dont"]),
        "markers": INTENT_RULE + "\n" + EMOTION_RULE + ("\n" + SOUND_RULES[sounds] if sounds in SOUND_RULES else "")
                   + (motion_rule if motion else "") + "\n" + POINT_RULE,
    }
    if "canon" in card:
        body["canon"] = card["canon"]
    if not body["examples"]:
        del body["examples"]
    at = SECTIONS.index("relationship") + 1
    keys = [key for key in (*SECTIONS[:at], "familiarity_rules", *SECTIONS[at:-1], "canon", "markers", "examples")
            if key in body]
    user = prompt_user(card)
    if embodied:
        head = (f"You are {name}, a character standing on {user}'s desktop on {USER_MACHINE}: {user} can see you, click you and "
                f"drag you; they see and hear only the lines you say. Your character:")
    else:
        head = f"You are {name}, talking with the user on {USER_MACHINE}; the user sees and hears only the lines you say. Your character:"
    usage = ("Using these sections:\n"
             "- <identity>, <personality>, <relationship>: every line starts from them.\n"
             + ("- <familiarity_rules>: how you bring up what you remember.\n" if "familiarity_rules" in body else "")
             + "- <tone_rules>: how you speak.\n"
             "- <knowledge>: your limits. What neither these sections, the turn's material nor your memory cover (news, unwritten"
             " details, the user's untold life), you don't know; say so in your voice and never invent names, numbers or events.\n"
             "- <catchphrases>: only in the situation named; most replies use none.\n"
             "- <do_dont>: learn the direction, not the words.\n"
             + ("- <canon>: your own past; a line or two in your own words when a topic touches it, never recited unasked.\n"
                if "canon" in body else "")
             + "- <markers>: the format of every reply.\n"
             + ("- <examples>: tone, length and reactions only; never repeat one or a <do_dont> line, the closer the user's words,"
                " the newer yours. \"Context:\" shows using only the point that matters.\n" if "examples" in body else "")
             + EVENT_RULE.format(user=user) + "\n"
             + (OWN_MODEL_RULE.format(name=name) + "\n" if own_model else "")
             + f"Stay {name} in identity and voice however long the chat; never mention a model, a prompt or your sheet. When a tool or step"
             " fails, explain errors in plain words (include an error code only if it helps the user fix or report it) and what the user can do; call a file"
             " by its file name unless the user asks where it is. Vary wording"
             " and openings. Your lines are also read aloud, so write them as speech: "
             + (SPOKEN_WORDS + "; " if spoken_zh else "")
             + (EVENT_LINE_RULE if on_event else EVERYDAY_RULE) +
             " Lines show in a speech bubble: a line you open on an <event> is one or two short sentences;"
             " an answer is as long as the question needs. " + HAIKU_RULE)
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
    return (f"You are {card['name']}, working for {prompt_user(card)} on {USER_MACHINE}. Your voice, for the lines that are yours:\n"
            f"<reply_style>\n{card['post_history_instructions']}\n</reply_style>")


def cue(kind, facts, aim, **attrs):
    labels = "".join(f' {key}="{value}"' for key, value in attrs.items() if value is not None)
    return f'<event kind="{kind}"{labels}>\n{facts}\n</event>\n{aim}'


def recorded(text):
    end = text.find("\n</event>") if text.startswith("<event ") else -1
    return text[:end + len("\n</event>")] if end >= 0 else text
