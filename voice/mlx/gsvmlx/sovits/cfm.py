"""v5turbo's flow matching in rolling chunks. The evals only bound memory: without them every step's graph stays alive until
the caller's last eval."""

import mlx.core as mx

TEMPERATURE = 0.875
ROLLING_TAIL_FRAMES = 32
MAX_TARGET_CHUNK_FRAMES = 640
REFERENCE_FRAMES = 500
TOTAL_CHUNK_FRAMES = 1000
SPEC_MIN = -12.0
SPEC_MAX = 2.0


def norm_spec(x):
    return (x - SPEC_MIN) / (SPEC_MAX - SPEC_MIN) * 2 - 1


def denorm_spec(x):
    return (x + 1) / 2 * (SPEC_MAX - SPEC_MIN) + SPEC_MIN


def _flow(dit, features, prompt, steps, cfg, key):
    """The mel (1, 100, T) for features (1, C, T) that begin with prompt's."""
    prompt_len = prompt.shape[-1]
    x = mx.random.normal((1, prompt.shape[1], features.shape[-1]), key=key) * TEMPERATURE
    x[:, :, :prompt_len] = 0
    prompt_x = mx.zeros_like(x)
    prompt_x[:, :, :prompt_len] = prompt
    condition, no_audio, rope = dit.conditions(prompt_x, features)
    mx.eval(condition, no_audio, rope)
    for mods in dit.timesteps(steps):
        velocity = dit(x, condition, rope, mods)
        if cfg > 1e-5:
            velocity = velocity + cfg * (velocity - dit(x, no_audio, rope, mods))
        x = x + (1.0 / steps) * velocity
        x[:, :, :prompt_len] = 0
        mx.eval(x)
    return x


def synthesize_v5_mel(dit, ref_features, features, ref_mel, steps, cfg, key):
    """The normalized mel of features (1, C, T) in the voice of the reference's features and mel."""
    frames = min(ref_mel.shape[-1], ref_features.shape[-1])
    ref_mel = ref_mel[:, :, :frames][:, :, -REFERENCE_FRAMES:]
    ref_features = ref_features[:, :, :frames][:, :, -REFERENCE_FRAMES:]
    frames = ref_mel.shape[-1]
    chunk = min(TOTAL_CHUNK_FRAMES - frames, MAX_TARGET_CHUNK_FRAMES)
    prompt, prompt_features, results = ref_mel, ref_features, []
    for start in range(0, features.shape[-1], chunk):
        target = features[:, :, start:start + chunk]
        generated = _flow(dit, mx.concatenate([prompt_features, target], axis=-1), prompt, steps, cfg, key)[:, :, frames:]
        results.append(generated)
        # The next chunk's prompt is the reference with its end replaced by this chunk's.
        tail = min(ROLLING_TAIL_FRAMES, frames, target.shape[-1])
        prompt = mx.concatenate([ref_mel[:, :, :frames - tail], generated[:, :, -tail:]], axis=-1)
        prompt_features = mx.concatenate([ref_features[:, :, :frames - tail], target[:, :, -tail:]], axis=-1)
        mx.eval(prompt, prompt_features, generated)
    return mx.concatenate(results, axis=-1)
