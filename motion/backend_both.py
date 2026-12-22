"""ARDY and Kimodo in one service, sharing ARDY's text encoder: an act done on the spot and several acts in a row come from
Kimodo, which follows the text better there, and a single act that goes somewhere or a route from ARDY, which keeps to it."""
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
        if all(texts) and (len(texts) > 1 or not goes(self.english(texts[0]))) \
                and not effectors and not keyframes and not any(k['frame'] for k in root):
            steps = min(max(round(steps * KIMODO_STEPS), self.kimodo.min_steps), self.kimodo.max_steps)
            return self.kimodo.generate(segments, seed, steps, weights, root, effectors, keyframes, style)
        return super().generate(segments, seed, steps, weights, root, effectors, keyframes, style)
