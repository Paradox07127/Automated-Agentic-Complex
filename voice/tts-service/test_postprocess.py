"""postprocess's line suppression and fade; run: python3 -m unittest test_postprocess (numpy only)."""
import pathlib,sys,unittest
import numpy as np
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE)]
import postprocess
SR=48000

def voiced(n):
    """220 Hz voice, a steady 8 kHz line and light noise."""
    t=np.arange(n)/SR;noise=np.random.default_rng(7).standard_normal(n)
    return (.3*np.sin(2*np.pi*220*t)+.05*np.sin(2*np.pi*8000*t)+.01*noise).astype('float32')

def level(y,hz):
    return np.abs(np.fft.rfft(y*np.hanning(len(y))))[round(hz*len(y)/SR)]

class FixTest(unittest.TestCase):
    def test_steady_high_band_line_is_lowered_and_the_voice_kept(self):
        y=voiced(48000);out=postprocess.suppress_lines(y,SR)
        self.assertEqual(len(out),len(y))
        self.assertLess(level(out,8000),level(y,8000)/2)
        self.assertAlmostEqual(level(out,220)/level(y,220),1.,places=2)

    def test_a_segment_shorter_than_six_frames_or_the_fade_is_returned_whole(self):
        for n in (1000,2000):
            pcm=np.round(voiced(n)*32768).astype(np.int16)
            for last in (False,True):
                out=postprocess.segment(pcm,SR,last)
                if last:
                    self.assertEqual(len(out),n)
                    self.assertGreater(np.abs(out[:n//2]).max(),1000)  # faded, not silenced
                    self.assertEqual(out[-1],0)
                else:np.testing.assert_array_equal(out,pcm)

if __name__=='__main__':unittest.main()
