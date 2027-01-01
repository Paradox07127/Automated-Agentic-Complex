"""Batch-1 AR decode for the vendored Text2SemanticDecoder with the whole step (24 blocks + sampling) compiled,
the KV cache preallocated head-major, and the next step queued before the host reads the current token.
Same maths and stopping rule as Text2SemanticDecoder.infer; the random stream differs (GPU categorical)."""
from collections import OrderedDict

import mlx.core as mx

from gsvmlx.gpt.mixed_gemv import _launch as gemv

NEG = -1e9
CAP_STEP = 256  # KV capacity granularity; one compiled step per capacity
STEPS_KEPT = 4  # compiled steps kept, newest used first; two capacities for two sampling settings
STOP_LAG = 4  # steps queued ahead of the stop flag the host reads; up to this many are computed and dropped

# One simdgroup per head: writes the new key and value into the cache at pos, then online-softmax attention of the new
# query over cache positions 0..pos. The write goes through the const kv input, which MLX takes as unchanged: an
# out-of-place cache update made MLX copy every block's whole cache each step (step time grew with capacity).
_ATTN_SRC = r"""
const uint head = threadgroup_position_in_grid.x;
const uint lane = thread_index_in_simdgroup;
const int p = pos;  // a 0-d input arrives as a scalar reference
const float SCALE = metal::rsqrt(float(HD));
device float* KW = (device float*)(kv) + head * CAP * HD + p * HD;
device float* VW = (device float*)(kv) + (H + head) * CAP * HD + p * HD;
for (int d = int(lane); d < HD; d += 32) {
    KW[d] = qkv[H * HD + head * HD + d];
    VW[d] = qkv[2 * H * HD + head * HD + d];
}
threadgroup_barrier(mem_flags::mem_device);
float qv[HD];
for (int d = 0; d < HD; ++d) qv[d] = qkv[head * HD + d] * SCALE;
float m = -INFINITY, l = 0.0f, acc[HD];
for (int d = 0; d < HD; ++d) acc[d] = 0.0f;
const device float* K = kv + head * CAP * HD;
const device float* V = kv + (H + head) * CAP * HD;
for (int j = int(lane); j <= p; j += 32) {
    float s = 0.0f;
    for (int d = 0; d < HD; ++d) s += qv[d] * K[j * HD + d];
    float mn = metal::max(m, s), c = metal::exp(m - mn), e = metal::exp(s - mn);
    l = l * c + e;
    for (int d = 0; d < HD; ++d) acc[d] = acc[d] * c + e * V[j * HD + d];
    m = mn;
}
float M = simd_max(m);
float c = (m == -INFINITY) ? 0.0f : metal::exp(m - M);
float L = simd_sum(l * c);
for (int d = 0; d < HD; ++d) {
    float t = simd_sum(acc[d] * c);
    if (lane == 0) out[head * HD + d] = t / L;
}
"""
_ATTN = None


def _attend(qkv, kv, pos, h, hd, cap):
    global _ATTN
    if _ATTN is None:
        _ATTN = mx.fast.metal_kernel(name="gsv_ar_decode_attn", input_names=["qkv", "kv", "pos"],
                                     output_names=["out"], source=_ATTN_SRC)
    return _ATTN(inputs=[qkv, kv, pos], template=[("H", h), ("HD", hd), ("CAP", cap)],
                 grid=(h * 32, 1, 1), threadgroup=(32, 1, 1), output_shapes=[(1, 1, h * hd)],
                 output_dtypes=[mx.float32])[0]


def _ln(x, g, b):
    return mx.fast.layer_norm(x, g, b, 1e-5)


class FastAR:
    def __init__(self, gpt):
        self.g = gpt
        self.blocks = gpt.blocks
        self.h, self.hd = gpt.num_head, gpt.model_dim // gpt.num_head
        self.eos = gpt.EOS
        self.predict = gpt.ar_predict_layer_w
        self.predict32 = self.predict.astype(mx.float32)
        self.pe = gpt.ar_audio_position.pe[0]  # [4096, D] float32
        self._steps = OrderedDict()

    def _block(self, blk, x, kv, pos):
        """kv: [2, H, cap, hd] float32 (K then V) for this block, row-contiguous and its own buffer: the attention
        kernel writes position pos into it."""
        qkv = gemv(x, blk.qkv_w, blk.qkv_b)  # [1, 1, 3D] = q | k | v, each head-major
        a = _attend(qkv, kv, pos, self.h, self.hd, kv.shape[2])
        x = _ln(gemv(a, blk.out_w, blk.out_b, residual=x), blk.norm1_g, blk.norm1_b)
        hmid = gemv(x, blk.linear1_w, blk.linear1_b, relu=True)
        return _ln(gemv(hmid, blk.linear2_w, blk.linear2_b, residual=x), blk.norm2_g, blk.norm2_b)

    def _sample(self, logits, seen, allow_eos, key, top_k, top_p, temperature, rep):
        logits = logits.astype(mx.float32)
        logits = mx.where(mx.arange(logits.shape[-1]) == self.eos, mx.where(allow_eos, logits, NEG), logits)
        amax = mx.argmax(logits, axis=-1)
        if rep != 1.0:
            logits = mx.where(seen > 0, mx.where(logits < 0, logits * rep, logits / rep), logits)
        if top_p < 1.0:
            order = mx.argsort(-logits, axis=-1)
            sorted_l = mx.take_along_axis(logits, order, axis=-1)
            drop = mx.cumsum(mx.softmax(sorted_l, axis=-1), axis=-1) > top_p
            drop = mx.concatenate([mx.zeros_like(drop[:, :1]), drop[:, 1:]], axis=-1)
            logits = mx.where(mx.put_along_axis(mx.zeros_like(drop), order, drop, axis=-1), NEG, logits)
        logits = logits / max(temperature, 1e-5)
        if top_k > 0:
            kth = mx.sort(logits, axis=-1)[:, -top_k][:, None]
            logits = mx.where(logits < kth, NEG, logits)
        tok = mx.random.categorical(logits, key=key).astype(mx.int32)
        stop = (amax == self.eos) | (tok == self.eos)
        return tok, stop

    def _step_fn(self, cap, cfg):
        """The compiled step for KV capacity cap and sampling settings cfg."""
        key_ = (cap, cfg)
        if key_ not in self._steps:
            top_k, top_p, temperature, rep = cfg

            def step(tok, pos, apos, seen, allow_eos, key, kvs):
                x = (self.g.ar_audio_embedding[tok].astype(mx.float32)
                     + self.g.ar_audio_position.alpha * self.pe[apos])[None]  # [1, 1, D]; apos counts audio tokens only
                for blk, kv in zip(self.blocks, kvs):
                    x = self._block(blk, x, kv, pos)
                logits = x[:, 0] @ self.predict32.T  # 1025 rows: mixed_gemv only writes multiples of 16 (EOS is row 1024)
                key, sub = mx.random.split(key)
                nxt, stop = self._sample(logits, seen, allow_eos, sub, top_k, top_p, temperature, rep)
                seen = seen + (mx.arange(seen.shape[0]) == nxt[0]).astype(seen.dtype)
                return nxt, stop, seen, key
            self._steps[key_] = mx.compile(step)
            if len(self._steps) > STEPS_KEPT:
                self._steps.popitem(last=False)
        self._steps.move_to_end(key_)
        return self._steps[key_]

    def warm(self, cfg, caps=(1792, 2048)):
        """Traces and runs the compiled step once per KV capacity for sampling settings cfg. With max_steps 1500,
        1792 and 2048 cover prompt plus text phones of 35 to 546."""
        for cap in caps:
            kvs = [mx.zeros((2, self.h, cap, self.hd), mx.float32) for _ in self.blocks]
            mx.eval(kvs)
            out = self._step_fn(cap, cfg)(mx.array([0], mx.int32), mx.array(0), mx.array(0),
                                          mx.zeros((self.g.vocab_size,), mx.float32), mx.array(False),
                                          mx.random.key(0), kvs)
            mx.eval(out)

    def infer(self, phones, bert, prompt, top_k=15, top_p=1.0, temperature=1.0, repetition_penalty=1.35,
              early_stop_num=1500, key=None):
        g = self.g
        cfg = (int(top_k), float(top_p), float(temperature), float(repetition_penalty))
        key = mx.random.key(0) if key is None else key
        # Prefill as Text2SemanticDecoder.infer does (idx 0), then copy K/V into head-major buffers.
        x = g._text_embed(phones, bert)
        y_emb = g.ar_audio_position.full(g.ar_audio_embedding[prompt])
        out = mx.concatenate([x, y_emb], axis=1)
        xl, pl = x.shape[1], prompt.shape[1]
        src = xl + pl
        early_stop_num = min(early_stop_num, self.pe.shape[0] - pl)
        xr = mx.concatenate([mx.zeros((xl, xl)), mx.full((xl, pl), NEG)], axis=1)
        yr = mx.concatenate([mx.zeros((pl, xl)), mx.triu(mx.full((pl, pl), NEG), k=1)], axis=1)
        mask = mx.concatenate([xr, yr], axis=0)[None, None]
        cap = -(-(src + early_stop_num + 2) // CAP_STEP) * CAP_STEP
        kvs = []
        for blk in self.blocks:
            out, k, v = blk.run(out, mask)
            kv = mx.stack([k[0], v[0]]).reshape(2, src, self.h, self.hd).transpose(0, 2, 1, 3).astype(mx.float32)
            kvs.append(mx.slice_update(mx.zeros((2, self.h, cap, self.hd), mx.float32), kv, mx.array(0), axes=(2,)))
        seen = mx.zeros((g.vocab_size,), mx.float32)
        seen = seen + mx.sum(mx.arange(g.vocab_size)[None, :] == prompt[0][:, None], axis=0).astype(mx.float32)
        logits = out[:, -1] @ self.predict.astype(out.dtype).T
        key, sub = mx.random.split(key)
        tok, stop = self._sample(logits, seen, mx.array(False), sub, *cfg)
        seen = seen + (mx.arange(g.vocab_size) == tok[0]).astype(mx.float32)
        tokens, stops = [tok], [stop]
        mx.eval(kvs)  # the step writes into these buffers, so they must exist before it is queued
        mx.async_eval(tok, stop, seen)
        # A step's stop flag is read only once STOP_LAG later steps are queued, so the GPU never waits on the host;
        # the steps queued past the first stop are dropped.
        checked, end = 0, None
        step = self._step_fn(cap, cfg)
        for idx in range(1, early_stop_num + 1):
            tok, stop, seen, key = step(tok, mx.array(src + idx - 1), mx.array(pl + idx - 1), seen, mx.array(idx >= 11),
                                        key, kvs)
            mx.async_eval(tok, stop, seen, key)
            tokens.append(tok)
            stops.append(stop)
            while end is None and checked < len(stops) - STOP_LAG:
                end = checked if stops[checked].item() else None
                checked += 1
            if end is not None:
                break
        while end is None and checked < len(stops):
            end = checked if stops[checked].item() else None
            checked += 1
        # As upstream (y[:, :-1]): the token sampled at the stopping step is dropped; it is EOS, or the sample drawn
        # when the argmax was EOS. Decoding EOS (1024, past the 1024-entry codebook) garbles the segment's tail.
        tokens = tokens[:max(1, len(tokens) - 1 if end is None else end)]
        return mx.concatenate([t[None] for t in tokens], axis=1)
