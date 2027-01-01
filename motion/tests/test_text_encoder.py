"""text_encoder_multilingual.py on a tiny model of random weights, which this packs as MLX does. Needs the service's own packages."""
import importlib.util
import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

WIDTH, HEADS, LAYERS, GROUP = 128, 2, 2, 64
WORDS = {word: i for i, word in enumerate(('[UNK]', 'Say:', 'left', 'right', 'walk'))}


def packed(matrix):
    """(weight, scales, biases) of matrix in 8 bits, GROUP values of a row together, four to a uint32."""
    groups = matrix.reshape(len(matrix), -1, GROUP)
    low, high = groups.min(-1), groups.max(-1)
    scales = (high-low)/255
    values = np.rint((groups-low[..., None])/scales[..., None]).astype(np.uint32).reshape(len(matrix), -1, 4)
    return (values << np.arange(0, 32, 8, dtype=np.uint32)).sum(-1, dtype=np.uint32), scales, low


@unittest.skipUnless(all(map(importlib.util.find_spec, ('torch', 'safetensors', 'tokenizers'))), "needs the motion service's packages")
class MultilingualEncoderTest(unittest.TestCase):
    def setUp(self):
        import torch
        from safetensors.torch import save_file
        from tokenizers import Tokenizer, models, pre_tokenizers
        import text_encoder_multilingual as module
        self.torch, self.module = torch, module
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        rng = np.random.default_rng(0)
        self.matrices = {'embed_tokens': rng.normal(size=(len(WORDS), WIDTH))}
        for i in range(LAYERS):
            for name in module.MATRICES:
                rows, columns = {'mlp.down_proj': (WIDTH, 2*WIDTH), 'mlp.gate_proj': (2*WIDTH, WIDTH), 'mlp.up_proj': (2*WIDTH, WIDTH)}.get(name, (WIDTH, WIDTH))
                self.matrices[f'layers.{i}.{name}'] = rng.normal(size=(rows, columns))/WIDTH**.5
        weights = {f'{name}.{part}': torch.from_numpy(array if part == 'weight' else array.astype('f4'))
                   for name, matrix in self.matrices.items() for part, array in zip(module.QUANTIZED, packed(matrix))}
        self.norms = {name: rng.uniform(.5, 1.5, WIDTH) for name in ('norm', *(f'layers.{i}.{n}' for i in range(LAYERS) for n in module.NORMS))}
        weights |= {f'{name}.weight': torch.from_numpy(norm.astype('f4')) for name, norm in self.norms.items()}
        self.heads = {name: (rng.normal(size=shape), rng.normal(size=shape[0]))
                      for name, shape in {'linear': (8, WIDTH), 'residual.0': (4, WIDTH), 'residual.2': (8, 4), 'acts': (2, WIDTH)}.items()}
        for name, head in self.heads.items():
            weights |= {f'heads.{name}.{part}': torch.from_numpy(array.astype('f4')) for part, array in zip(('weight', 'bias'), head)}
        save_file(weights, directory / 'model.safetensors')
        tokenizer = Tokenizer(models.WordLevel(WORDS, unk_token='[UNK]'))
        tokenizer.pre_tokenizer = pre_tokenizers.WhitespaceSplit()
        tokenizer.save(str(directory / 'tokenizer.json'))
        (directory / 'config.json').write_text(json.dumps({'hidden_size': WIDTH, 'num_attention_heads': HEADS, 'num_hidden_layers': LAYERS,
                                                           'rms_norm_eps': 1e-5, 'rope_parameters': {'rope_theta': 10000}}), encoding='utf-8')
        (directory / 'encoder.json').write_text(json.dumps({'bits': 8, 'prefix': 'Say: '}), encoding='utf-8')
        self.encoder = module.MultilingualEncoder(directory, 'cpu')

    def test_a_packed_matrix_comes_back_whole_and_row_by_row(self):
        for name, matrix in (('table', self.matrices['embed_tokens']), ('one row of groups', np.arange(3*GROUP, dtype=float)[None])):
            with self.subTest(name):
                parts = [self.torch.from_numpy(array) for array in packed(matrix)]
                whole = self.module.unpack(*parts)
                # Half a step of its group is the most that rounding moves a value, and float32 a little more.
                steps = np.ptp(matrix.reshape(len(matrix), -1, GROUP), -1)/255
                self.assertLess((np.abs(whole.numpy()-matrix)/np.repeat(steps, GROUP, -1)).max(), .501)
                rows = [len(matrix)-1, 0]
                self.assertTrue(self.torch.equal(self.module.unpack(*(part[rows] for part in parts)), whole[rows]))

    def sentence(self, *words):
        """The vector of the last word, by the same layers written out in float64, one token at a time."""
        def rms(x, name):
            return x/np.sqrt((x*x).mean(-1, keepdims=True)+1e-5)*self.norms[name]

        def turned(x):
            """x [tokens, width], each head's halves turned by the token's place."""
            half = WIDTH//HEADS//2
            angles = np.arange(len(x))[:, None]*10000.**(-np.arange(half)/half)
            pairs = x.reshape(len(x), HEADS, 2, half)
            z = (pairs[:, :, 0]+1j*pairs[:, :, 1])*np.exp(1j*angles)[:, None]
            return np.concatenate((z.real, z.imag), -1)
        ids = [WORDS[word] for word in ('Say:', *words)]
        x = self.matrices['embed_tokens'][ids]
        for i in range(LAYERS):
            layer = {name: self.matrices[f'layers.{i}.{name}'] for name in self.module.MATRICES}
            h = rms(x, f'layers.{i}.input_layernorm')
            q, k = (turned(h @ layer[f'self_attn.{name}'].T) for name in ('q_proj', 'k_proj'))
            v = (h @ layer['self_attn.v_proj'].T).reshape(len(ids), HEADS, -1)
            scores = np.exp(np.einsum('ahd,bhd->hab', q, k)/(WIDTH//HEADS)**.5)  # every token sees every other
            seen = np.einsum('hab,bhd->ahd', scores/scores.sum(-1, keepdims=True), v).reshape(len(ids), -1)
            x = x+seen @ layer['self_attn.o_proj'].T
            h = rms(x, f'layers.{i}.post_attention_layernorm')
            gate = h @ layer['mlp.gate_proj'].T
            x = x+(gate/(1+np.exp(-gate))*(h @ layer['mlp.up_proj'].T)) @ layer['mlp.down_proj'].T
        last = rms(x, 'norm')[-1]
        return last/np.linalg.norm(last)

    def test_the_last_token_is_read_with_the_words_before_it_in_both_directions_and_in_their_order(self):
        with self.torch.inference_mode():
            made = self.encoder._sentence('walk left right').numpy()
        # Matrices in 8 bits, layers in fp16.
        np.testing.assert_allclose(made, self.sentence('walk', 'left', 'right'), atol=.01)

    def test_a_prompt_gives_its_vector_and_two_answers(self):
        def linear(x, name):
            weight, bias = self.heads[name]
            return weight @ x+bias
        answers = set()
        for words in (('walk', 'left'), ('right',), ('left', 'left', 'walk')):
            with self.subTest(words):
                z = self.sentence(*words)
                hidden = linear(z, 'residual.0')
                gelu = hidden*np.array([(1+math.erf(h/2**.5))/2 for h in hidden])
                vector, acts = self.encoder.embed(' '.join(words))
                self.assertEqual(vector.dtype, np.float32)
                np.testing.assert_allclose(vector, linear(z, 'linear')+linear(gelu, 'residual.2'), atol=.1)
                self.assertEqual(acts, tuple(bool(a) for a in linear(z, 'acts') > 0))
                answers.add(acts)
        self.assertGreater(len(answers), 1)  # else a constant would pass


if __name__ == '__main__':
    unittest.main()
