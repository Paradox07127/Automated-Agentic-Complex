"""base_gguf's inverse of gsv.cpp's sub-pixel upsampling weights; run from voice/mlx: python -m unittest test_base_gguf"""
import unittest

import numpy as np

from base_gguf import _ups_weight


def upsub(wt, stride, taps=3):
    """gsv.cpp's export (tools/export_gguf/export_vocoder_gguf.py upsub) of a torch ConvTranspose1d weight
    (in, out, 2 * stride), as base_gguf reads it back: (out * stride, in, taps)."""
    cin, cout, k = wt.shape
    w = np.zeros((taps, cin, cout * stride), np.float32)
    for m in range(taps):
        for r in range(stride):
            kk = (1 - m) * stride + r + (k - stride) // 2
            if 0 <= kk < k:
                w[m, :, r * cout:(r + 1) * cout] = wt[:, :, kk]
    return w.transpose(2, 1, 0)


class UpsWeightTest(unittest.TestCase):
    def test_inverts_the_export_for_each_vocoder_stride(self):
        rng = np.random.default_rng(0)
        for stride in (10, 6, 2):
            wt = rng.standard_normal((8, 4, 2 * stride)).astype(np.float32)
            np.testing.assert_array_equal(_ups_weight(upsub(wt, stride), stride), wt.transpose(1, 2, 0))


if __name__ == "__main__":
    unittest.main()
