import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import eval_tmr  # noqa: E402


def unit(*rows):
    m = np.asarray(rows, dtype=np.float32)
    return m / np.linalg.norm(m, axis=1, keepdims=True)


class TmrInputTest(unittest.TestCase):
    def test_service_npz_batch_of_one_becomes_frames_by_joints(self):
        joints = np.arange(1*5*30*3, dtype=np.float64).reshape(1, 5, 30, 3)
        out = eval_tmr.tmr_input(joints, 30)
        self.assertEqual(out.shape, (5, 30, 3))
        self.assertEqual(out.dtype, np.float32)
        np.testing.assert_array_equal(out, joints[0].astype(np.float32))

    def test_unbatched_clip_is_kept(self):
        joints = np.zeros((300, 30, 3), np.float32)
        self.assertEqual(eval_tmr.tmr_input(joints, 30).shape, (300, 30, 3))

    def test_refuses_what_tmr_was_not_trained_on(self):
        for joints, fps in ((np.zeros((10, 77, 3)), 30), (np.zeros((10, 30, 3)), 60), (np.zeros((301, 30, 3)), 30),
                            (np.zeros((1, 30, 3)), 30), (np.zeros((2, 10, 30, 3)), 30)):
            with self.subTest(shape=joints.shape, fps=fps), self.assertRaises(ValueError):
                eval_tmr.tmr_input(joints, fps)


class ScoreTest(unittest.TestCase):
    def test_similarity_is_cosine_rescaled_to_unit_interval(self):
        text = unit([1, 0], [1, 0], [0, 1])
        motion = unit([1, 0], [-1, 0], [1, 0])
        np.testing.assert_allclose(eval_tmr.t2m_sim(text, motion), [1.0, 0.0, 0.5], atol=1e-6)

    def test_recall_counts_motions_whose_own_prompt_ranks_within_k(self):
        texts = unit([1, 0, 0], [0, 1, 0], [0, 0, 1])
        # motion 0 and 1 sit nearest their own prompt; motion 2 is nearest prompt 0, then prompt 2, then prompt 1
        motions = unit([1, 0.1, 0], [0, 1, 0.1], [1, 0, 0.5])
        recall, ranks = eval_tmr.recall_at_k(motions, texts, [0, 1, 2], (1, 2, 3))
        self.assertEqual(ranks.tolist(), [1, 1, 2])
        self.assertEqual(recall, {'R@1': 2/3, 'R@2': 1.0, 'R@3': 1.0})

    def test_tied_scores_rank_the_own_prompt_first(self):
        texts = unit([1, 1], [1, 1])
        _, ranks = eval_tmr.recall_at_k(unit([1, 0]), texts, [1], (1,))
        self.assertEqual(ranks.tolist(), [1])

    def test_score_retrieves_each_motion_among_the_batch_s_distinct_prompts(self):
        prompts = ['wave', 'sit', 'wave', 'sit']  # two seeds of two prompts
        texts = {'wave': [1, 0], 'sit': [0, 1]}
        motions = unit([1, 0.2], [0.1, 1], [0.2, 1], [0, 1])
        result = eval_tmr.score(prompts, motions, list(texts), unit(*texts.values()))
        self.assertEqual(result['n'], 4)
        self.assertEqual(result['prompts'], 2)
        self.assertEqual(result['R@1'], 0.75)
        self.assertEqual(result['R@3'], 1.0)
        sims = eval_tmr.t2m_sim(unit([1, 0], [0, 1], [1, 0], [0, 1]), motions)
        self.assertAlmostEqual(result['t2m_sim']['mean'], float(sims.mean()), places=6)
        self.assertAlmostEqual(result['t2m_sim']['median'], float(np.median(sims)), places=6)
        self.assertEqual([s['rank'] for s in result['samples']], [1, 1, 2, 1])
        self.assertEqual([s['prompt'] for s in result['samples']], prompts)


class MotionDirTest(unittest.TestCase):
    def test_reads_a_bench_text_dir_as_prompt_and_clip_pairs(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            a, b = np.zeros((2, 4, 30, 3), np.float32), np.ones((2, 4, 30, 3), np.float32)
            np.savez_compressed(d / 'joints.npz', **{'qwen-seed0': a, 'qwen-seed1': b})
            (d / 'meta.json').write_text(json.dumps({'texts': ['wave', 'sit'], 'fps': 30}))
            prompts, clips = eval_tmr.load_motion_dir(d)
        self.assertEqual(prompts, ['wave', 'sit', 'wave', 'sit'])
        self.assertEqual([c.shape for c in clips], [(4, 30, 3)]*4)
        self.assertEqual([float(c.mean()) for c in clips], [0, 0, 1, 1])


if __name__ == '__main__':
    unittest.main()
