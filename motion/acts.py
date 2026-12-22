"""What a prompt tells about its act."""
import re

# Acts that go somewhere or turn her around.
GOES = re.compile(r"\b(?:walk|run|jog|sprint|step|stroll|march|tiptoe|skip|crawl|sneak|stagger|stumble|wander|approach"
                  r"|spin|twirl|turn(?:s|ing)? (?:around|to|and))\w*\b|\b(?:goes|comes|going|coming|pac(?:es|ing))\b", re.IGNORECASE)
