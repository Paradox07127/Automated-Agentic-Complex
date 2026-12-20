"""CFMV5 rolling-chunk sampler. Pure MLX.

Memory notes: the Euler loop evals the flow state ``x`` every step and
realizes the static cache once after creation. Without this, every step's
DiT graph stays referenced by the next step's inputs and the whole graph
materializes at the caller's final eval — the end-of-run footprint spike.
Evals are placement-only: noise is drawn once per ``inference`` call, so
trajectories are bitwise identical to the un-evaluated graph.
"""

from __future__ import annotations

import mlx.core as mx

V5_TEMPERATURE = 0.875
V5_ROLLING_TAIL_FRAMES = 32
V5_MAX_TARGET_CHUNK_FRAMES = 640
V5_REFERENCE_FRAMES = 500
V5_TOTAL_CHUNK_FRAMES = 1000


class CFMV5:
    """v5_inference.CFMV5."""

    def __init__(self, in_channels: int, estimator):
        self.in_channels = in_channels
        self.estimator = estimator

    def inference(self, mu: mx.array, prompt: mx.array, steps: int, cfg: float, key: mx.array | None = None):
        batch, frames = mu.shape[0], mu.shape[1]
        prompt_len = prompt.shape[-1]
        # Pure-fp16 semantics: state follows mu.dtype, matching CUDA
        # v5_inference `state_dtype = mu.dtype`.
        dtype = mu.dtype
        x = mx.random.normal((batch, self.in_channels, frames), key=key).astype(dtype) * V5_TEMPERATURE
        x[:, :, :prompt_len] = 0
        prompt_x = mx.zeros_like(x).astype(dtype)
        prompt_x[:, :, :prompt_len] = prompt.astype(dtype)
        condition = mx.transpose(mu, (0, 2, 1))
        cache = self.estimator.prepare_static_cache(prompt_x, condition)
        mx.eval(*cache.values())
        timetable = self.estimator.prepare_timestep_cache(steps, batch, dtype, cache["condition"].dtype)
        step = 1.0 / steps
        for index in range(steps):
            entry = timetable[index]
            velocity = mx.transpose(self.estimator(x, cache, entry), (0, 2, 1))
            if cfg > 1e-5:
                negative = mx.transpose(self.estimator(x, cache, entry, drop_audio_cond=True), (0, 2, 1))
                velocity = velocity + cfg * (velocity - negative)
            x = x + step * velocity
            x[:, :, :prompt_len] = 0
            # Realize the flow state now (covers the static-cache inputs of
            # this step); keeps residency at one step.
            mx.eval(x)
        return x


def synthesize_v5_mel(model, reference_features: mx.array, target_features: mx.array,
                      reference_mel: mx.array, sample_steps: int, cfg_rate: float,
                      key: mx.array | None = None) -> mx.array:
    """model: SynthesizerTrnV3 (v5 family). reference_features: fea_ref (B,C,Tref)."""
    reference_frames = min(reference_mel.shape[-1], reference_features.shape[-1])
    if reference_frames < 1:
        raise ValueError("V5 requires nonempty reference mel and semantic features")
    reference_mel = reference_mel[:, :, :reference_frames][:, :, -V5_REFERENCE_FRAMES:]
    reference_features = reference_features[:, :, :reference_frames][:, :, -V5_REFERENCE_FRAMES:]
    reference_frames = reference_mel.shape[-1]
    chunk_frames = min(V5_TOTAL_CHUNK_FRAMES - reference_frames, V5_MAX_TARGET_CHUNK_FRAMES)
    original_mel = reference_mel
    original_features = reference_features
    rolling_mel = reference_mel
    rolling_features = reference_features
    results = []
    for index, start in enumerate(range(0, target_features.shape[-1], chunk_frames)):
        target = target_features[:, :, start : start + chunk_frames]
        if index == 0:
            prompt = original_mel
            features = original_features
        else:
            tail = min(V5_ROLLING_TAIL_FRAMES, reference_frames,
                       rolling_mel.shape[-1], rolling_features.shape[-1])
            prefix = reference_frames - tail
            prompt = mx.concatenate([original_mel[:, :, :prefix], rolling_mel[:, :, -tail:]], axis=-1)
            features = mx.concatenate([original_features[:, :, :prefix], rolling_features[:, :, -tail:]], axis=-1)
        mu = mx.transpose(mx.concatenate([features, target], axis=-1), (0, 2, 1))
        generated = model.cfm.inference(mu, prompt, sample_steps, cfg_rate, key=key)
        generated = generated[:, :, prompt.shape[-1]:]
        results.append(generated)
        rolling_mel = generated[:, :, -reference_frames:].astype(reference_mel.dtype)
        rolling_features = target[:, :, -reference_frames:]
        # Realize the chunk now: the rolling prompts above must not keep the
        # whole chunk's DiT graph alive until the final concatenate.
        mx.eval(rolling_mel, rolling_features, *results)
    if not results:
        raise ValueError("V5 requires nonempty target semantic features")
    return mx.concatenate(results, axis=-1)
