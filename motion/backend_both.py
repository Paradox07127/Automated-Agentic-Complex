"""ARDY and Kimodo in one service, sharing ARDY's text encoder: an act done on the spot and several acts in a row come from
Kimodo, which follows the text better there, and a single act that goes somewhere or a route from ARDY, which keeps to it."""
import time

from acts import goes
from backend_ardy import ArdyBackend
from backend_kimodo import KimodoBackend

KIMODO_STEPS = 25 / 8  # Kimodo's steps for each of ARDY's: at 25 it follows the text better than ARDY at 8, at 10 no better


class BothBackend(ArdyBackend):
    backend_name = 'both'

    def __init__(self, device, **options):
        super().__init__(device, **options)
        self.kimodo = KimodoBackend(device, half='none' if device == 'cpu' else 'fp16', fast_sampler=True, encode=self._encode,
                                    english=self.english)
        self.fast_sampler = self.kimodo.fast_sampler  # ARDY has no sampler option; Kimodo's is the one in use
        self.model_name = f'{self.model_name} + {self.kimodo.model_name}'

    def generate(self, segments, seed, steps, weights, root, effectors, keyframes=(), style=None):
        texts = [text.strip() for text, _ in segments]
        t0 = time.perf_counter()
        # english loads the text encoder, translates and embeds a prompt not yet cached: encode time, as in the models.
        spot = all(texts) and not effectors and not keyframes and not any(k['frame'] for k in root) \
            and (len(texts) > 1 or not goes(self.english(texts[0])))
        english_ms = (time.perf_counter() - t0) * 1000
        if spot:
            steps = min(max(round(steps * KIMODO_STEPS), self.kimodo.min_steps), self.kimodo.max_steps)
            motion, encode_ms, generate_ms = self.kimodo.generate(segments, seed, steps, weights, root, effectors, keyframes, style)
        else:
            motion, encode_ms, generate_ms = super().generate(segments, seed, steps, weights, root, effectors, keyframes, style)
        return motion, english_ms + encode_ms, generate_ms
