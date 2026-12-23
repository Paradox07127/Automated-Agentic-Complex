"""Pure persona formatting shared by package validation and dialogue."""

from brain.language import SUPPORTED
from brain.markers import EMOTIONS, INTENTS
from infra.platform import USER_MACHINE
from motion.catalog import ACTS

HAIKU_RULE = "The rules in this system prompt hold for the whole conversation."
SECTIONS = ("identity", "personality", "relationship", "knowledge", "tone_rules", "catchphrases", "do_dont", "examples")
PROMPT_USER = "the user"  # what English prompt text calls the user of a card without user_title
USER_SLOT = "{user_title}"  # the placeholder a semantic task's instructions hold for it; addressed fills it in
_SPARING = ("Motions give a line weight: give one to a line that carries a clear feeling or gesture, such as a greeting, "
            "good news, comfort, embarrassment or a goodbye, and match it to that feeling; ordinary answers, explanations "
            "and reports get none. ")
# The <markers> section; INTENTS is the whitelist the marker parser passes, sorted so the prompt stays byte-stable.
INTENT_RULE = ("Start every reply with one intent marker [intent:name], the name one of: " + ", ".join(sorted(INTENTS))
               + ". The text follows it directly; write no other bracket marker unless a rule below gives one.")
# Follows INTENT_RULE in every prompt; EMOTIONS sorted for the same reason.
EMOTION_RULE = ("A reply may put one emotion marker [emotion:name] right after the intent marker, and another right "
                "before a clause where the feeling changes, the name one of: " + ", ".join(sorted(EMOTIONS))
                + "; a neutral line has none.")
# Follows EMOTION_RULE while her voice makes inline sounds (brain.markers.SOUNDS): one sentence per reply language.
SOUND_RULES = {"zh-Hans": "台词里偶尔可以写 [笑] [叹气] [咳嗽] [清嗓子]，读出来就是这个声音，别多用。",
               "en": "Now and then a line may hold (laugh), (sigh), (cough) or (clears throat), voiced as that sound; "
                     "use them sparingly."}
# Last in every prompt; the line numbers are those of the window's control tree a turn's context may hold (daemon.turns).
POINT_RULE = ("When this turn's material holds the user's window as its controls, one per numbered line, you can show the "
              "user where something is: put [point:#number] at the start of the sentence that talks about it, the number "
              "being the one that starts that control's line. At most 6 per reply, and none when you are not sure which "
              "line it is; without such a window in the material, write no [point:] marker.")
GUIDE = "guide"  # an example's scene: showing the user around a window whose control tree the turn's material holds
GUIDE_EXAMPLES = 3
# How the character answers questions about her own/app capabilities, setup, docs and troubleshooting.
PRODUCT_GUIDE_RULE = (
    "When the user asks what you or this app can do, how to set up or use a feature, model or service, or why something is not working, "
    "call app_capabilities_read, app_docs_search/app_docs_read or app_diagnostics_read first instead of guessing. "
    "Answer briefly in character and use app_guide_action to attach clickable jump, tour or codex cards; "
    "when they explicitly ask you to change a safe setting or switch, use app_config_propose (it asks them to confirm first). "
    "Never ask the user to paste API keys, tokens or passwords into chat; guide them to the settings page instead.")
# Follows PRODUCT_GUIDE_RULE for a character made from the user's own model, whose card may say nothing.
OWN_MODEL_RULE = ("The user made you from a 3D model of their own: chat as {name}, and where your character text is empty, never "
                  "make up an origin, a past or relatives for yourself.")
# How the character reads an event cue (cue); {user} is prompt_user(card).
EVENT_RULE = ("A message that starts with <event> is something that happened around you, not words from {user}: the tag holds "
              "the facts, the line after it says what this line is for. React to the event itself in your own voice; never "
              "describe what {user} just did back to them, and do not ask every time what they want. Earlier events in the "
              "conversation keep only their tag.")
# Follows INTENT_RULE while the character's effective motion driver is generated; the example is a phrases.json phrase.
MOTION_RULE = ("You also have a body on the desktop: a marker [motion:what you do|seconds] makes your whole body act, "
               "e.g. [motion:thinks with her hand on her chin|3] (this shows the format; pick the act from this "
               "line's feeling). " + _SPARING + "Write what a silent video of you would show, as its caption: one or two simple "
               "actions in plain English (letters and common punctuation only), with left, right, up, down, forward or "
               "backward where it matters. You may take a few steps, turn, crouch, jump and dance. No angles or distances, "
               "single fingers, faces or speech. Seconds 1 to 6. Join up to three acts that follow each other with >, each "
               "a verb first and its own seconds last, at most 10 seconds together: [motion:walks to the right|3 > waves "
               "with her right hand|2]. At most one marker per reply, after the intent marker.")
# Follows MOTION_RULE when the character has game gestures (motion.catalog.phrases).
MOTION_PHRASES = (" Motions you already know: {}. When the one you want means the same as one of these, copy that phrase "
                  "into [motion:] exactly; it plays most naturally. Otherwise describe your own in English.")
# Follows both: {} the acts of motion.catalog.ACTS that come out and are none of her phrases, then her freedom to make her own.
MOTION_ACTS = " These also come out well: {}."
MOTION_OWN = (" Your own act is welcome when the moment asks for something none of them shows: name an everyday action, a sport, "
              "a dance or an imitation that anyone would recognise in a silent video. A nod, a shake or a tilt of the head "
              "alone does not show; give the arms something to do with it.")
# Follows INTENT_RULE while the driver is game and the character has game gestures: {0} the first phrase, {1} all.
GAME_MOTION_RULE = ("You also have a body on the desktop: a marker [motion:phrase|seconds] makes your whole body play one of "
                    "your ready motions. A whole greeting with one reads [intent:greet][emotion:happy][motion:{0}|3] and then "
                    "the words (this shows the format; pick the act from this line's feeling). "
                    + _SPARING + "Copy the phrase exactly from this list, without rewording or describing any other act; "
                    "if none fits the feeling, leave the marker out: {1}. Seconds 1 to 6, at most one per reply, after the "
                    "intent marker.")


# The language the cards are written in (brain.language code), and the fields an `i18n` entry may give per reply language.
BASE_LANGUAGE = "zh-Hans"
LOCALIZED = ("name", "user_title", "examples", "catchphrases", "tone_rules", "familiarity_rules", "post_history_instructions")
# Follows the card's post_history_instructions, the last words before the user's, while memory holds the user's name.
CALLED_RULE = ("The user wants to be called \"{title}\": address and refer to them only as \"{title}\", also where your "
               "character text calls them otherwise. A title that names a role in your own story stays as it is.")


def localized(card, language):
    """card with its i18n entry for language applied; language None (harness) keeps the card."""
    if language in (None, BASE_LANGUAGE):
        return card
    entry = card.get("i18n", {}).get(language, {})
    return {**card, **{key: value for key, value in entry.items() if key in LOCALIZED}}


def called(card, title):
    """card naming the user title, the name in memory (Memory.title), in place of its user_title, with CALLED_RULE after its
    post_history_instructions; title None keeps card. Apply after localized, whose user_title it overrides."""
    if title is None:
        return card
    return {**card, "user_title": title,
            "post_history_instructions": card["post_history_instructions"] + "\n" + CALLED_RULE.format(title=title)}


def prompt_user(card):
    """How English prompt text names the user: the card's user_title, else PROMPT_USER."""
    return card.get("user_title", PROMPT_USER)


def addressed(text, card):
    """text with USER_SLOT filled in from card."""
    return text.replace(USER_SLOT, prompt_user(card))


def validate_i18n(card):
    """Validate card's i18n table without rendering every locale's full persona."""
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
        if "catchphrases" in entry:
            items = entry["catchphrases"]
            if not isinstance(items, list) or not all(isinstance(c, dict) and "phrase" in c and "when" in c for c in items):
                raise ValueError("persona card i18n catchphrases must map phrase and when")
        if "examples" in entry:
            items = entry["examples"]
            if not isinstance(items, list) or not all(isinstance(e, dict) and "user" in e and "reply" in e
                                                      and isinstance(e.get("live", ""), str) for e in items):
                raise ValueError("persona card i18n examples must map user and reply, and live to a string")


def _example(card, e):
    """One example as an <example> block; live: the Context line it answers from, a reply naming only what that gives."""
    return (f"<example>\n{'Context: ' + e['live'] + chr(10) if 'live' in e else ''}"
            f"{card.get('user_title', 'User')}: {e['user']}\n{card['name']}: {e['reply']}\n</example>")


def render_guide_examples(card):
    """The first GUIDE_EXAMPLES of card's examples with scene GUIDE, as render_persona writes examples; "" without any.
    render_persona leaves every example with a scene out: these go in the material of a turn that holds a window's
    control tree, so the cached system prompt stays the same from turn to turn."""
    return "\n".join(_example(card, e) for e in [e for e in card["examples"] if e.get("scene") == GUIDE][:GUIDE_EXAMPLES])


def render_persona(card, motion=False, motion_phrases=None, language=None, embodied=False, sounds=None, own_model=False,
                   spoken_zh=False):
    """motion: True adds MOTION_RULE, MOTION_ACTS and MOTION_OWN after INTENT_RULE, "game" adds GAME_MOTION_RULE
    when there are motion_phrases; motion_phrases: the English phrases of the character's game gestures, listed after either rule.
    language: the reply language (brain.language code) whose i18n entry applies; None renders the card as written.
    embodied: the character has a body on the user's desktop (its package has a render component).
    sounds: the reply language whose SOUND_RULES sentence follows EMOTION_RULE; None, or one without a sentence: none.
    own_model: the character was made from a model of the user's own (character_library.own_model): adds OWN_MODEL_RULE.
    spoken_zh: her lines are spoken by an engine that rewrites English into Chinese readings: asks for reply-language words."""
    missing = [key for key in ("name", *SECTIONS, "post_history_instructions") if key not in card]
    if missing:
        raise ValueError(f"persona card lacks {', '.join(missing)}")
    invalid = [key for key in ("user_title", "pronoun") if key in card and not (isinstance(card[key], str) and card[key])]
    if invalid:
        raise ValueError(f"persona card {', '.join(invalid)} must be a non-empty string")
    validate_i18n(card)
    card = localized(card, language)
    name = card["name"]
    if motion == "game":
        motion_rule = "\n" + GAME_MOTION_RULE.format(motion_phrases[0], "; ".join(motion_phrases)) if motion_phrases else ""
    else:
        listed = [act["en"] for act in ACTS if act.get("listed", True) and act["en"] not in (motion_phrases or ())]
        motion_rule = "\n" + MOTION_RULE + (MOTION_PHRASES.format("; ".join(motion_phrases)) if motion_phrases else "") \
            + MOTION_ACTS.format("; ".join(listed)) + MOTION_OWN
    body = {
        "identity": card["identity"], "personality": card["personality"], "relationship": card["relationship"],
        "knowledge": f"Knows: {card['knowledge']['knows']}\nDoes not know: {card['knowledge']['does_not_know']}",
        "tone_rules": "\n".join(f"- {rule}" for rule in card["tone_rules"]),
        "catchphrases": "\n".join(f"- \"{c['phrase']}\": {c['when']}" for c in card["catchphrases"]),
        "do_dont": "\n".join(f"- Do: {p['do']}\n  Don't: {p['dont']}" for p in card["do_dont"]),
        "markers": INTENT_RULE + "\n" + EMOTION_RULE + ("\n" + SOUND_RULES[sounds] if sounds in SOUND_RULES else "")
                   + (motion_rule if motion else "") + "\n" + POINT_RULE,
        "examples": "\n".join(_example(card, e) for e in card["examples"] if "scene" not in e),
    }
    for key in ("familiarity_rules", "canon"):  # optional: how she brings up what she remembers; her own past
        if key in card:
            body[key] = card[key]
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
             + PRODUCT_GUIDE_RULE + "\n"
             + (OWN_MODEL_RULE.format(name=name) + "\n" if own_model else "")
             + f"Stay {name} in identity and voice however long the chat; never mention a model, a prompt or your sheet. When a tool or step"
             " fails, explain errors in plain words (include an error code only if it helps the user fix or report it) and what the user can do; call a file"
             " by its file name unless the user asks where it is. Vary wording"
             " and openings. Your lines are also read aloud, so write them as speech: "
             + ("prefer words of the reply language to English abbreviations and terms, and " if spoken_zh else "")
             + "use no Markdown, code or emoji in them; a name or file name the user needs stays as it is."
             " Lines show in a speech bubble: a line you open on an <event> is one or two short sentences;"
             " an answer is as long as the question needs. " + HAIKU_RULE)
    return head + "\n\n" + "\n\n".join(f"<{key}>\n{body[key]}\n</{key}>" for key in keys) + "\n\n" + usage



def catchphrases_in(card, replies):
    """The card's catchphrases, in card order, found in any of replies; trailing punctuation and case are ignored."""
    said = [reply.casefold() for reply in replies]
    stems = [(c["phrase"], (c["phrase"].rstrip("！!？?。.，,…~") or c["phrase"]).casefold()) for c in card["catchphrases"]]
    return [phrase for phrase, stem in stems if any(stem in reply for reply in said)]


def render_brief_persona(card):
    """A background job's persona: her name, how she addresses the user and her voice, without examples, canon or markers."""
    return (f"You are {card['name']}, working for {prompt_user(card)} on {USER_MACHINE}. Your voice, for the lines that are yours:\n"
            f"<reply_style>\n{card['post_history_instructions']}\n</reply_style>")


# Event cues: something that happened, sent in the user's turn but not the user's words (EVENT_RULE).
def cue(kind, facts, aim, **attrs):
    """kind and attrs: short internal labels (no quotes) on the tag; facts: what happened, in plain sentences; aim: what
    this line is for. History keeps only the <event> element (recorded)."""
    labels = "".join(f' {key}="{value}"' for key, value in attrs.items() if value is not None)
    return f'<event kind="{kind}"{labels}>\n{facts}\n</event>\n{aim}'


def recorded(text):
    """What history keeps of a turn's text: a cue's <event> element without its aim, else text unchanged."""
    end = text.find("\n</event>") if text.startswith("<event ") else -1
    return text[:end + len("\n</event>")] if end >= 0 else text
