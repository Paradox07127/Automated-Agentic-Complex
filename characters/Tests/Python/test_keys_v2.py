"""A package file carries clip keys that keys_v2 decodes to the ones written."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np
CHARACTERS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(CHARACTERS), str(CHARACTERS / 'packaging')]
from agentic_complex_build import keys_v2
import container


def clip(curves, frames):
    """EFKEY001 keys of `curves` uniform rotation curves of `frames` keys at 30 fps, values from a fixed integer sequence, and
    their clip JSON."""
    rate = 30.0
    t = (np.arange(frames) / rate).astype(np.float32)
    keys, table = [], []
    for c in range(curves):
        k = np.zeros(frames, keys_v2.KEY)
        k['t'], k['v'] = t, ((np.arange(frames) * 7 + c * 13) % 64 - 32) / 16
        k['wi'] = k['wo'] = np.float32(1 / 3)
        slopes = keys_v2._slopes(k['t'], k['v'])
        k['i'][1:], k['o'][:-1] = slopes, slopes
        table.append(dict(node=c, attribute='rotation', component=c % 4, offset=8 + 28 * frames * c, count=frames, stride=28))
        keys.append(k.tobytes())
    return keys_v2.MAGIC1 + b''.join(keys), dict(frame_rate=rate, length=float(t[-1]), curves=table)


class PackedKeysTests(unittest.TestCase):
    def test_moving_a_compressed_clip_unpacks_it_once(self):
        import test_model_import as box
        from agentic_complex_build.model_import import clips, skeleton
        nodes, slots = box.base_rig(); model = box.ModelImport(); fit = skeleton.Fit(nodes, slots, model.model())
        soles = [(slots[s+'Foot'], (0, 0, 0)) for s in skeleton.SIDES for _ in range(2)]
        turns = [(slots[s+b], 'rotation', 0, [0., .1, 0.]) for s in skeleton.SIDES for b in clips.LEG]
        raw = model.clip([*turns, (slots['hips'], 'position', 1, [1.6, 1.5, 1.6])])
        with mock.patch.object(keys_v2, 'parts', wraps=keys_v2.parts) as parts:
            moved, count = box.moved(container.compressed_keys(raw), fit, soles, soles)
        self.assertEqual(parts.call_count, 1)
        self.assertEqual(count, 25)
        self.assertEqual(len(keys_v2.decode(moved)), 8+25*3*28)

    def test_a_package_packs_the_keys_and_reads_back_the_same(self):
        raw, document = clip(8, 201); written = keys_v2.encode(raw, document)
        # A curve of chosen frames leaves the payload two bytes past a whole word.
        few = np.frombuffer(raw, keys_v2.KEY, 3, 8).copy(); few['t'] = np.float32(np.array([0, 2, 5])/30); few['i'] = few['o'] = 0
        few['i'][1:] = few['o'][:-1] = keys_v2._slopes(few['t'], few['v'])
        odd = keys_v2.MAGIC1 + few.tobytes(); sparse = keys_v2.encode(odd, dict(document, curves=[dict(document['curves'][0], count=3)]))
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'x.acchar'; container.write(path, {'a.keys': written, 'b.keys': sparse}); package = container.Package(path)
            self.assertLess(len(package.read('a.keys')), len(written) // 2)
            self.assertEqual([keys_v2.decode(package.read(n)) for n in ('a.keys', 'b.keys')], [raw, odd])

    def test_keys_of_one_slope_on_both_sides_take_ten_bytes_and_read_back_the_same(self):
        raw, document = clip(3, 40); keys = np.frombuffer(raw, keys_v2.KEY, offset=8).copy(); keys['i'] = keys['o'] = np.arange(120, dtype='f4') % 7 - 3
        keys[80:]['i'] = keys[80:]['o'] = 0; keys[80:]['v'] = 1
        smooth = keys_v2.MAGIC1 + keys.tobytes(); written = keys_v2.encode(smooth, document)
        self.assertEqual((keys_v2.decode(written), len(written)), (smooth, 40 + 3*16 + 80*10 + 40*4))
        self.assertEqual(keys_v2.decode(written, {1}), keys_v2.MAGIC1 + keys[40:80].tobytes())
        self.assertEqual([(c['node'], c['offset'], c['count']) for c in keys_v2.curve_table(written, (1, 1), {1})], [(1, 8, 40)])


if __name__ == '__main__':
    unittest.main()
