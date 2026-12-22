"""What a prompt tells about its act."""
import re

# Acts that go somewhere or turn her around: a verb with its endings only (spin, not spine; runs, not runs a hand through).
GOES = re.compile(r"\b(?:(?:walk|jog|sprint|step|stroll|march|tiptoe|skip|crawl|sneak|stagger|stumble|wander|approach|spin|twirl)"
                  r"(?:[gnp]?(?:ed|ing)|e?s|d)?|stumbling|run(?:s|ning)?(?! (?:\w+ )?(?:hands?|fingers?)\b)"
                  r"|turn(?:s|ing)? (?:around|to|and))\b|\b(?:goes|comes|going|coming|pac(?:es|ing))\b", re.IGNORECASE)
