"""ARDY and Kimodo in one service, sharing ARDY's text encoder: a single act done on the spot comes from Kimodo, which follows
the text better there, and all else from ARDY, which keeps to a route in fewer steps and goes on from one act to the next."""
import re

from backend_ardy import ArdyBackend
from backend_kimodo import KimodoBackend

# Acts that go somewhere or turn her around.
_GOES = re.compile(r"\b(?:walk|run|jog|sprint|step|stroll|march|tiptoe|skip|crawl|sneak|stagger|stumble|wander|approach"
                   r"|spin|twirl|turn(?:s|ing)? (?:around|to|and))\w*\b|\b(?:goes|comes|going|coming|pac(?:es|ing))\b", re.IGNORECASE)
KIMODO_STEPS = 25 / 8  # Kimodo's steps for each of ARDY's: at 25 it follows the text better than ARDY at 8, at 10 no better


class BothBackend(ArdyBackend):
    backend_name = 'both'

    def __init__(self, device, **options):
        super().__init__(device, **options)
        self.kimodo = KimodoBackend(device, half='none' if device == 'cpu' else 'fp16', fast_sampler=True, encode=self._encode)
        self.model_name = f'{self.model_name} + {self.kimodo.model_name}'

    def generate(self, segments, seed, steps, weights, root, effectors, keyframes=(), style=None):
        if len(segments) == 1 and segments[0][0].strip() and not _GOES.search(segments[0][0]) \
                and not effectors and not keyframes and not any(k['frame'] for k in root):
            steps = min(max(round(steps * KIMODO_STEPS), self.kimodo.min_steps), self.kimodo.max_steps)
            return self.kimodo.generate(segments, seed, steps, weights, root, effectors, keyframes, style)
        return super().generate(segments, seed, steps, weights, root, effectors, keyframes, style)
