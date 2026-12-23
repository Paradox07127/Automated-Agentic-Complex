#!/usr/bin/env python3
"""Text-motion scores of generated SOMA-30 motions with NVIDIA's TMR-SOMA-RP-v1 retrieval model.

Per batch of (prompt, motion) pairs: t2m_sim, kimodo's text-motion similarity (cosine of the unit TMR embeddings,
rescaled to [0, 1]; mean and median), and R@1 / R@3, the share of motions whose own prompt ranks within the top k when
each motion retrieves among the batch's distinct prompts.
TMR_DIR holds the weights (TMR-SOMA-RP-v1/) and kimodo's source (kimodo/), which has the TMR code. MODELS_DIR is
run_mac.sh's: TMR's text side takes the 4096-d prompt feature from the same Qwen3-Embedding-0.6B + adapter encoder the
motion service uses, standing in for the LLM2Vec encoder TMR was trained with.
usage: eval_tmr.py --tmr TMR_DIR MODELS_DIR --out DIR --motions TEXT_DIR
         (a bench.py text dir: meta.json + joints.npz)
       eval_tmr.py --tmr TMR_DIR MODELS_DIR --out DIR --prompts PROMPTS.json --steps N [N ...] --seeds S [S ...]
         (JSON list of prompts; ARDY generates each in-process on mps, bench.py's 4 s and start constraint, into
          <out>/ardy-steps<N>/ as text dirs; run with
          CHECKPOINTS_DIR=MODELS_DIR PYTORCH_ENABLE_MPS_FALLBACK=1 HF_HUB_OFFLINE=1)
Writes <out>/tmr.json and prints it without the per-sample rows.
"""
import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

FPS = 30
JOINTS = 30
MAX_FRAMES = 300  # TMR-SOMA-RP-v1's longest input, 10 s at 30 fps
KS = (1, 3)
TMR_MODEL = 'TMR-SOMA-RP-v1'


def text_paths(models_dir):
    """(text model, adapter, translator) as run_mac.sh names them in models_dir."""
    return (models_dir / 'Qwen3-Embedding-0.6B', models_dir / 'kimodo-qwen3-0.6b-adapter/adapter.safetensors',
            models_dir / 'Qwen3.5-2B-8bit')


def tmr_input(posed_joints, fps):
    """[T, 30, 3] float32 TMR input from a motion NPZ's posed_joints ([1, T, 30, 3] or [T, 30, 3]).

    The service's posed_joints already is what TMR's encode_motion takes: global joint positions on the same
    SOMASkeleton30 (joint order, parents and neutral pose equal kimodo's), in metres, Y up, the body facing +Z at
    heading 0. TMRMotionRep itself moves the first frame's root to the origin, turns it to face +Z, and takes
    velocities at 30 fps, the rate its normalisation statistics were made at, so clips at another rate are refused.
    """
    j = np.asarray(posed_joints, dtype=np.float32)
    if j.ndim == 4 and j.shape[0] == 1:
        j = j[0]
    if j.ndim != 3 or j.shape[1:] != (JOINTS, 3):
        raise ValueError(f'posed_joints must be [T, {JOINTS}, 3] or [1, T, {JOINTS}, 3], got {list(np.shape(posed_joints))}')
    if fps != FPS:
        raise ValueError(f'TMR takes {FPS} fps motion, got {fps}')
    if not 2 <= len(j) <= MAX_FRAMES:
        raise ValueError(f'TMR takes 2 to {MAX_FRAMES} frames, got {len(j)}')
    return j


def t2m_sim(text_emb, motion_emb):
    """Row-paired cosine of unit embeddings, rescaled to [0, 1] as kimodo's TMR/t2m_sim."""
    return np.einsum('ni,ni->n', text_emb, motion_emb) / 2 + 0.5


def recall_at_k(motion_emb, text_emb, targets, ks=KS):
    """({'R@k': share}, ranks): rank of each motion's own prompt targets[i] among all rows of text_emb; ties go to it."""
    scores = motion_emb @ text_emb.T
    own = scores[np.arange(len(scores)), targets]
    ranks = 1 + (scores > own[:, None]).sum(1)
    return {f'R@{k}': float((ranks <= k).mean()) for k in ks}, ranks


def score(prompts, motion_emb, texts, text_emb):
    """Batch scores of motions motion_emb [N, D] generated from prompts, against distinct texts with text_emb [P, D]."""
    targets = np.array([texts.index(p) for p in prompts])
    sims = t2m_sim(text_emb[targets], motion_emb)
    recall, ranks = recall_at_k(motion_emb, text_emb, targets)
    return {'n': len(prompts), 'prompts': len(texts), 't2m_sim': {'mean': float(sims.mean()), 'median': float(np.median(sims))},
            **recall, 'samples': [{'prompt': p, 't2m_sim': float(s), 'rank': int(r)} for p, s, r in zip(prompts, sims, ranks)]}


def load_motion_dir(path):
    """(prompts, [T, 30, 3] clips) of a bench.py text dir: every joints.npz entry is [len(texts), T, 30, 3]."""
    path = Path(path)
    meta = json.loads((path / 'meta.json').read_text(encoding='utf-8'))
    prompts, clips = [], []
    with np.load(path / 'joints.npz', allow_pickle=False) as z:
        for key in z.files:
            for text, clip in zip(meta['texts'], z[key], strict=True):
                prompts.append(text)
                clips.append(tmr_input(clip, meta['fps']))
    return prompts, clips


class Tmr:
    """TMR-SOMA-RP-v1 on the cpu, built from its config.yaml the way kimodo's load_model does."""

    def __init__(self, tmr_dir, models_dir):
        import torch
        from omegaconf import OmegaConf
        sys.path.insert(0, str(Path(tmr_dir) / 'kimodo'))
        from kimodo.model.loading import instantiate_from_dict
        ckpt = Path(tmr_dir) / TMR_MODEL
        cfg = OmegaConf.to_container(OmegaConf.merge(OmegaConf.load(ckpt / 'config.yaml'), {'checkpoint_dir': str(ckpt)}), resolve=True)
        cfg.pop('checkpoint_dir')
        self.torch = torch
        self.model = instantiate_from_dict(cfg, overrides={'device': 'cpu'}).eval()
        self.models_dir = Path(models_dir)

    def texts(self, prompts):
        """[P, 256] unit embeddings; the text encoder loads for the call and is closed after it."""
        from kimodo.sanitize import sanitize_text
        from text_encoder_adapter import AdapterEncoder
        from text_encoder_mlx import CJK
        encoder = AdapterEncoder(*text_paths(self.models_dir), 'cpu')
        try:
            # kimodo's TMR sanitizes a prompt before its text encoder
            texts = [sanitize_text(p) for p in prompts]
            feats = np.stack([encoder.embed(encoder.translate(t) if CJK.search(t) else t) for t in texts])
        finally:
            encoder.close()
        x = self.torch.from_numpy(feats.astype(np.float32))[:, None]
        mask = self.torch.ones((len(prompts), 1), dtype=self.torch.bool)
        return self.model.encode_text({'x': x, 'mask': mask}, unit_vector=True).numpy()

    def motions(self, clips):
        """[N, 256] unit embeddings of tmr_input clips."""
        return np.concatenate([self.model.encode_motion(self.torch.from_numpy(c)[None], unit_vector=True).numpy() for c in clips])

    def evaluate(self, prompts, clips, text_emb=None):
        """score() of one batch; text_emb, when given, holds the batch's distinct prompts in first-seen order."""
        texts = list(dict.fromkeys(prompts))
        return score(prompts, self.motions(clips), texts, self.texts(texts) if text_emb is None else text_emb)


def generate(tmr, models_dir, prompts, steps_list, seeds, out):
    """{'ardy-steps<N>': score() + latency} for ARDY generating every prompt x seed at each step count."""
    from backend_ardy import ArdyBackend
    from bench import SECONDS, START, pct
    texts = list(dict.fromkeys(prompts))
    text_emb = tmr.texts(texts)
    text_model, text_projection, translate_model = text_paths(models_dir)
    backend = ArdyBackend('mps', text_encoder='adapter', text_model=text_model, text_projection=text_projection,
                          translate_model=translate_model)
    root = [{'frame': round(k['t']*FPS), 'x': k['x'], 'z': k['z'], 'yaw': k['yaw']} for k in START]
    results = {}
    for steps in steps_list:
        backend.generate([(texts[0], SECONDS*FPS)], 0, steps, backend.default_weights, root, [])  # warm-up, not timed
        joints, records, batch_prompts, clips = {}, [], [], []
        for seed in seeds:
            batch = []
            for text in texts:
                t = time.perf_counter()
                motion, encode_ms, generate_ms = backend.generate([(text, SECONDS*FPS)], seed, steps, backend.default_weights, root, [])
                records.append({'seed': seed, 'prompt': text, 'wall_ms': (time.perf_counter()-t)*1e3, 'encode_ms': encode_ms, 'generate_ms': generate_ms})
                batch.append(tmr_input(motion['posed_joints'], FPS))
            joints[f'qwen-seed{seed}'] = np.stack(batch)
            batch_prompts += texts
            clips += batch
        text_dir = out / f'ardy-steps{steps}'
        text_dir.mkdir(parents=True, exist_ok=True)
        np.savez_compressed(text_dir / 'joints.npz', **joints)
        (text_dir / 'meta.json').write_text(json.dumps({'framework': 'ardy', 'model': backend.model_name, 'steps': steps, 'frames': SECONDS*FPS,
                                                        'fps': FPS, 'texts': texts, 'records': records}, indent=1), encoding='utf-8')
        results[text_dir.name] = {'steps': steps, 'seeds': list(seeds), **tmr.evaluate(batch_prompts, clips, text_emb),
                                  'generate_ms': pct([r['generate_ms'] for r in records]), 'wall_ms': pct([r['wall_ms'] for r in records])}
    return results


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    p = argparse.ArgumentParser()
    p.add_argument('--tmr', nargs=2, required=True, metavar=('TMR_DIR', 'MODELS_DIR'))
    p.add_argument('--out', required=True)
    p.add_argument('--motions')
    p.add_argument('--prompts')
    p.add_argument('--steps', type=int, nargs='+')
    p.add_argument('--seeds', type=int, nargs='+')
    a = p.parse_args()
    if bool(a.motions) == bool(a.prompts) or bool(a.prompts) != bool(a.steps and a.seeds):
        p.error('give --motions, or --prompts with --steps and --seeds')
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    tmr = Tmr(*a.tmr)
    if a.motions:
        result = {Path(a.motions).name: tmr.evaluate(*load_motion_dir(a.motions))}
    else:
        result = generate(tmr, Path(a.tmr[1]), json.loads(Path(a.prompts).read_text(encoding='utf-8')), a.steps, a.seeds, out)
    (out / 'tmr.json').write_text(json.dumps(result, indent=1), encoding='utf-8')
    print(json.dumps({k: {kk: vv for kk, vv in v.items() if kk != 'samples'} for k, v in result.items()}, indent=1))


if __name__ == '__main__':
    main()
