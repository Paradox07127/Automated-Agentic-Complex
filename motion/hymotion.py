"""HY-Motion 1.0's networks, for inference alone: the motion transformer, which reads the published checkpoint of 1.0 or of Lite,
and the two text encoders it was trained with, Qwen3-8B in AWQ's 4-bit format and CLIP ViT-L/14's text half.

The published pipeline pads every motion to 360 frames and every prompt to 128 tokens and masks the padding out. Leaving the padding
out gives the same motion, as long as a prompt's tokens keep their places after 360 frames."""
import gc
import math
import re
from pathlib import Path

import torch
import torch.nn.functional as F
from safetensors.torch import load_file
from tokenizers import Tokenizer

FEATURES = 201  # translation, 22 joints of 6D rotation, then 66 numbers of no use here
FRAMES = 360  # of the motions it was trained on, the longest it makes
REACH = 60  # frames a frame looks at on either side
WORDS = 128  # tokens of a prompt
FINE = 3  # steps at the end in float32: in halves their rounding stays in the motion, and the whole body trembles
HAN = re.compile('([\u3400-\u9fff\uf900-\ufaff])')
HEAD = 64  # numbers of an attention head
# hymotion/network/text_encoders/model_constants.py: what the text encoder was asked in training.
ASK = """
    Summarize human motion only from the user text for representation: action categories, key body-part movements, order/transitions, trajectory/direction, posture; include style/emotion/speed only if present. Explicitly capture laterality (left/right) when mentioned; do not guess. If multiple actions are described, indicate the count of distinct actions (e.g., actions=3) and their order. Do not invent missing info. Keep one concise paragraph.
"""


def heads(x, width=HEAD):
    """[..., L, heads*width] as [..., heads, L, width]."""
    return x.unflatten(-1, (-1, width)).transpose(-2, -3)


def attend(q, k, v, mask=None, causal=False):
    return F.scaled_dot_product_attention(q, k, v, mask, is_causal=causal).transpose(-2, -3).flatten(-2)


def rms(x, weight):
    """In float32: the squares are over what the half precisions hold well."""
    return F.rms_norm(x.float(), weight.shape, weight.float(), 1e-6).to(x.dtype)


def layer_norm(x, weight=None, bias=None, eps=1e-6):
    return F.layer_norm(x.float(), x.shape[-1:], weight if weight is None else weight.float(),
                        bias if bias is None else bias.float(), eps).to(x.dtype)


class MotionTransformer:
    """The flow of a noisy motion towards a clean one. adapter: what the time and CLIP's vector say, which scales and shifts
    every layer."""

    def __init__(self, checkpoint, device, dtype):
        state = torch.load(checkpoint, map_location='cpu', weights_only=True, mmap=True)['model_state_dict']
        self.device, self.dtype = device, dtype
        self.w = {k.removeprefix('motion_transformer.'): v.to(device, dtype) for k, v in state.items() if k.startswith('motion_transformer.')}
        self.mean, std = state['mean'].float().numpy(), state['std'].float().numpy()
        self.std = std*(std >= 1e-3)
        self.no_words, self.no_sentence = (state[k].to(device, dtype) for k in ('null_ctxt_input', 'null_vtxt_feat'))
        self.width = self.w['input_encoder.weight'].shape[0]
        self.double, self.single, self.refiner = (len({k.split('.')[at] for k in self.w if k.startswith(name)}) for name, at in
                                                  (('double_blocks.', 1), ('single_blocks.', 1), ('text_refiner.individual_token_refiner.blocks.', 3)))

    def _linear(self, x, name):
        return F.linear(x, self.w[f'{name}.weight'].to(x.dtype), self.w[f'{name}.bias'].to(x.dtype))

    def _two(self, x, name):
        return self._linear(F.silu(self._linear(x, f'{name}.0')), f'{name}.2')

    def _time(self, t, name, dtype):
        """[B, 1, width] of the numbers t [B]."""
        half = self.width//2
        turns = t[:, None].float()*torch.exp(-math.log(10000)*torch.arange(half, device=self.device)/half)
        return self._two(torch.cat((turns.cos(), turns.sin()), -1).to(dtype), f'{name}.blocks')[:, None]

    def _shifts(self, adapter, name, count):
        return self._linear(F.silu(adapter), f'{name}.linear').chunk(count, -1)

    def _qkv(self, x, norms):
        q, k, v = (heads(part) for part in x.chunk(3, -1))
        return rms(q, self.w[f'{norms}q_norm.weight']), rms(k, self.w[f'{norms}k_norm.weight']), v

    def _refined(self, words, t, spoken):
        """The prompts' tokens, each having read the others of its own; spoken [B, L]: which are tokens and not filling."""
        w, name = self.w, 'text_refiner'
        adapter = self._time(t, f'{name}.timestep_encoder', words.dtype)+self._two((words*spoken[..., None]).sum(1)/spoken.sum(1, keepdim=True), f'{name}.context_encoder.linears')[:, None]
        x = self._linear(words, f'{name}.input_embedder')
        for block in (f'{name}.individual_token_refiner.blocks.{i}' for i in range(self.refiner)):
            attention_gate, mlp_gate = self._shifts(adapter, f'{block}.adaLN_modulation', 2)
            h = layer_norm(x, w[f'{block}.norm1.weight'], w[f'{block}.norm1.bias'])
            q, k, v = (heads(part) for part in self._linear(h, f'{block}.self_attn_qkv').chunk(3, -1))
            q, k = (layer_norm(part, w[f'{block}.self_attn_{side}_norm.weight'], w[f'{block}.self_attn_{side}_norm.bias'])
                    for part, side in ((q, 'q'), (k, 'k')))
            x = x+self._linear(attend(q, k, v, spoken[:, None, None]), f'{block}.self_attn_proj')*attention_gate
            h = layer_norm(x, w[f'{block}.norm2.weight'], w[f'{block}.norm2.bias'])
            x = x+self._linear(F.silu(self._linear(h, f'{block}.mlp.fc1')), f'{block}.mlp.fc2')*mlp_gate
        return x

    def places(self, moving, spoken):
        """(cos, sin, mask) for sequences of which moving [B, frames] and spoken [B, L] say what is not filling."""
        frames, words = moving.shape[1], spoken.shape[1]
        at = torch.cat((torch.arange(frames), FRAMES+torch.arange(words))).to(self.device).float()
        angles = at[:, None]*10000.0**(-torch.arange(0, HEAD, 2, device=self.device)/HEAD)
        frame = torch.arange(frames, device=self.device)
        mask = torch.ones(frames+words, frames+words, dtype=torch.bool, device=self.device)
        mask[:frames, :frames] = (frame[:, None]-frame).abs() <= REACH
        mask[frames:, :frames] = False  # the prompt does not read the motion
        return angles.cos(), angles.sin(), (mask & torch.cat((moving, spoken), 1)[:, None])[:, None]

    @staticmethod
    def _turned(x, cos, sin):
        pairs = x.float().unflatten(-1, (-1, 2))
        a, b = pairs[..., 0], pairs[..., 1]
        return torch.stack((a*cos-b*sin, b*cos+a*sin), -1).flatten(-2).to(x.dtype)

    def _seen(self, q, k, v, places):
        cos, sin, mask = places
        return attend(self._turned(q, cos, sin), self._turned(k, cos, sin), v, mask)

    def flow(self, x, words, sentence, t, places, spoken):
        """[B, frames, FEATURES] of x at the times t [B], 0 for noise to 1; words [B, L, 4096], sentence [B, 1, 768], whose dtype it
        computes in."""
        frames = x.shape[1]
        adapter = self._time(t*1000, 'timestep_encoder', words.dtype)+self._two(sentence, 'vtxt_encoder.linears')
        streams = {'motion': self._linear(x.to(words.dtype), 'input_encoder'), 'text': self._refined(self._linear(words, 'ctxt_encoder'), t, spoken)}
        for i in range(self.double):
            said, asked = {}, []
            for name, h in streams.items():
                said[name] = self._shifts(adapter, f'double_blocks.{i}.{name}_mod', 6)
                shift, scale = said[name][:2]
                asked.append(self._qkv(self._linear(layer_norm(h)*(1+scale)+shift, f'double_blocks.{i}.{name}_qkv'), f'double_blocks.{i}.{name}_'))
            seen = self._seen(*(torch.cat(both, -2) for both in zip(*asked)), places)
            for name, part in (('motion', seen[:, :frames]), ('text', seen[:, frames:])):
                _, _, gate, mlp_shift, mlp_scale, mlp_gate = said[name]
                h = streams[name]+self._linear(part, f'double_blocks.{i}.{name}_out_proj')*gate
                wide = self._linear(layer_norm(h)*(1+mlp_scale)+mlp_shift, f'double_blocks.{i}.{name}_mlp.fc1')
                streams[name] = h+self._linear(F.gelu(wide, approximate='tanh'), f'double_blocks.{i}.{name}_mlp.fc2')*mlp_gate
        x = torch.cat((streams['motion'], streams['text']), 1)
        for i in range(self.single):
            shift, scale, gate = self._shifts(adapter, f'single_blocks.{i}.modulation', 3)
            both = self._linear(layer_norm(x)*(1+scale)+shift, f'single_blocks.{i}.linear1')
            seen = self._seen(*self._qkv(both[..., :3*self.width], f'single_blocks.{i}.'), places)
            x = x+self._linear(torch.cat((seen, F.gelu(both[..., 3*self.width:], approximate='tanh')), -1), f'single_blocks.{i}.linear2')*gate
        shift, scale = self._shifts(adapter, 'final_layer.adaLN_modulation', 2)
        return self._linear(layer_norm(x[:, :frames])*(1+scale)+shift, 'final_layer.linear').float()

    def sample(self, noises, prompts, steps, guidance):
        """The motions [frames, FEATURES], in its own units, that noises become, all at once; prompts: (words, sentence) of each, or
        None for one without a prompt."""
        prompts = [(self.no_words[0], self.no_sentence.flatten()) if prompt is None else prompt for prompt in prompts]
        x, words = (torch.nn.utils.rnn.pad_sequence(parts, True) for parts in (noises, [words for words, _ in prompts]))
        moving, spoken = (torch.arange(most, device=self.device) < torch.tensor([[len(part)] for part in parts], device=self.device)
                          for most, parts in ((x.shape[1], noises), (words.shape[1], [words for words, _ in prompts])))
        words = torch.cat((self.no_words.expand(*words.shape[:2], -1), words))
        sentences = torch.stack([self.no_sentence.flatten()]*len(prompts)+[sentence for _, sentence in prompts])[:, None]
        spoken = spoken.repeat(2, 1)
        places = self.places(moving.repeat(2, 1), spoken)
        for i in range(steps):
            if i == steps-FINE:
                words, sentences = words.float(), sentences.float()
            plain, told = self.flow(x.repeat(2, 1, 1), words, sentences, torch.full((len(words),), i/steps, device=self.device), places, spoken).chunk(2)
            x = x+(plain+guidance*(told-plain))/steps
        return [made[:len(noise)]*self.std+self.mean for made, noise in zip(x.cpu().numpy(), noises)]


class Qwen:
    """Qwen3-8B without its last matrix. AWQ keeps a matrix as 4-bit numbers, eight to an int32, with a zero and a scale for every
    128 inputs of an output; each is unpacked as it is used, so that the card holds the 4 bits alone."""
    ORDER = (0, 4, 1, 5, 2, 6, 3, 7)  # where each output's four bits are in an int32, from the lowest
    GROUP = 128
    HEAD = 128

    def __init__(self, directory, device, dtype):
        self.device, self.dtype = device, dtype
        self.tokenizer = Tokenizer.from_file(str(directory / 'tokenizer.json'))
        self.before = f'<|im_start|>system\n{ASK}<|im_end|>\n<|im_start|>user\n'
        self.start = len(self.tokenizer.encode(self.before, add_special_tokens=False).ids)
        weights = load_file(directory / 'model.safetensors')
        self.table = weights.pop('model.embed_tokens.weight')  # on the CPU: a prompt reads a few rows
        self.w = {k.removeprefix('model.'): self._paired(v.to(device)) if v.dtype == torch.int32 else v.to(device, dtype) for k, v in weights.items()}
        self.layers = 1+max(int(k.split('.')[1]) for k in self.w if k.startswith('layers.'))

    def _paired(self, packed):
        """Two outputs to a byte, in order: bytes unpack in a third less time than the int32."""
        bits = ((packed[..., None] >> 4*torch.tensor(self.ORDER, device=packed.device, dtype=torch.int32)) & 15).to(torch.uint8)
        return (bits[..., 0::2] | bits[..., 1::2] << 4).flatten(-2)

    def _linear(self, x, name):
        unpacked = lambda part: torch.stack(((pairs := self.w[f'{name}.{part}']) & 15, pairs >> 4), -1).flatten(-2).to(torch.int8)  # noqa: E731
        matrix = (unpacked('qweight').unflatten(0, (-1, self.GROUP))-unpacked('qzeros')[:, None]).to(self.dtype)*self.w[f'{name}.scales'][:, None]
        return x @ matrix.flatten(0, 1)

    def encode(self, texts):
        """[tokens, 4096] of each: what it holds for each token of the text and of the words that close it."""
        ids = [self.tokenizer.encode(f'{self.before}{text}<|im_end|>\n', add_special_tokens=False).ids[:self.start+WORDS] for text in texts]
        # Filled at the end, which no token before it reads.
        x = torch.nn.utils.rnn.pad_sequence([self.table[line] for line in ids], True).to(self.device, self.dtype)
        angles = torch.arange(x.shape[1], device=self.device)[:, None]*1e6**(-torch.arange(0, self.HEAD, 2, device=self.device)/self.HEAD)
        cos, sin = angles.cos().to(self.dtype), angles.sin().to(self.dtype)

        def turned(h):
            a, b = h.chunk(2, -1)
            return torch.cat((a*cos-b*sin, b*cos+a*sin), -1)
        for name in (f'layers.{i}' for i in range(self.layers)):
            h = rms(x, self.w[f'{name}.input_layernorm.weight'])
            q, k, v = (heads(self._linear(h, f'{name}.self_attn.{part}_proj'), self.HEAD) for part in 'qkv')
            q, k = (turned(rms(part, self.w[f'{name}.self_attn.{side}_norm.weight'])) for part, side in ((q, 'q'), (k, 'k')))
            most = q.shape[1]//k.shape[1]
            seen = attend(q, k.repeat_interleave(most, 1), v.repeat_interleave(most, 1), causal=True)
            x = x+self._linear(seen, f'{name}.self_attn.o_proj')
            h = rms(x, self.w[f'{name}.post_attention_layernorm.weight'])
            x = x+self._linear(F.silu(self._linear(h, f'{name}.mlp.gate_proj'))*self._linear(h, f'{name}.mlp.up_proj'), f'{name}.mlp.down_proj')
        return [line[self.start:len(at)] for line, at in zip(rms(x, self.w['norm.weight']), ids)]


class Clip:
    """The text half of CLIP ViT-L/14, on the CPU."""
    MOST = 77  # tokens

    def __init__(self, directory):
        self.tokenizer = Tokenizer.from_file(str(directory / 'tokenizer.json'))
        self.tokenizer.enable_truncation(self.MOST)
        self.w = {k.removeprefix('text_model.'): v.float() for k, v in load_file(directory / 'model.safetensors').items()
                  if k.startswith('text_model.') and v.is_floating_point()}
        self.layers = 1+max(int(k.split('.')[2]) for k in self.w if k.startswith('encoder.'))

    def encode(self, text):
        """[768]: what it holds for the end of text."""
        w = self.w

        def linear(x, name):
            return F.linear(x, w[f'{name}.weight'], w[f'{name}.bias'])

        def norm(x, name):
            return layer_norm(x, w[f'{name}.weight'], w[f'{name}.bias'], 1e-5)
        ids = self.tokenizer.encode(HAN.sub(r' \1 ', text)).ids  # each a word of its own, as the published tokenizer has them
        x = w['embeddings.token_embedding.weight'][ids]+w['embeddings.position_embedding.weight'][:len(ids)]
        for name in (f'encoder.layers.{i}' for i in range(self.layers)):
            h = norm(x, f'{name}.layer_norm1')
            q, k, v = (heads(linear(h, f'{name}.self_attn.{part}_proj')) for part in 'qkv')
            x = x+linear(attend(q[None], k[None], v[None], causal=True)[0], f'{name}.self_attn.out_proj')
            h = linear(norm(x, f'{name}.layer_norm2'), f'{name}.mlp.fc1')
            x = x+linear(h*torch.sigmoid(1.702*h), f'{name}.mlp.fc2')
        return norm(x[-1], 'final_layer_norm')


class PromptEncoder:
    """Both encoders, as LazyTextEncoder holds one."""

    def __init__(self, directory, device, dtype):
        self.qwen, self.clip, self.device = Qwen(Path(directory) / 'qwen', device, dtype), Clip(Path(directory) / 'clip'), device

    @torch.inference_mode()
    def embed_all(self, texts):
        """Of each ((what Qwen holds for its tokens, what CLIP holds for it), None): it does not say whether the act travels."""
        return [((words.cpu(), self.clip.encode(text)), None) for words, text in zip(self.qwen.encode(texts), texts)]

    def close(self):
        self.qwen = self.clip = None
        gc.collect()
        if self.device != 'cpu':
            getattr(torch, self.device).empty_cache()
