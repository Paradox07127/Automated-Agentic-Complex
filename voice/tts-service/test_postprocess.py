"""postprocess.fix against the librosa original, and serve_tts.send_fragment's C2 output with fix; run: python3 -m unittest test_postprocess (numpy only; the comparison needs librosa and scipy)."""
import ast,base64,importlib.util,json,pathlib,sys,threading,unittest
import numpy as np
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE),str(HERE.parents[1]/'protocol/C2-speech-stream')]
import postprocess,validate
from cues import CueStream,load_vowel_map
from segment_meta import C2Stream
SR=48000;TAIL=6400

def original_fix(y,sr):
    """The librosa fix the listening comparison was made with, verbatim."""
    import librosa
    from scipy.ndimage import median_filter,binary_opening
    hop = int(sr * 0.01)
    db = 20 * np.log10(np.maximum(librosa.feature.rms(y=y, frame_length=2 * hop, hop_length=hop)[0], 1e-7))
    db -= np.percentile(db, 95)
    end = min(len(y), (int(np.flatnonzero(db > -35)[-1]) + 15) * hop)
    y = y[:end].copy(); fo = int(sr * 0.04); y[-fo:] *= np.linspace(1, 0, fo)
    Z = librosa.stft(y, n_fft=2048, hop_length=512)
    f = librosa.fft_frequencies(sr=sr, n_fft=2048); band = (f >= 5000) & (f < 12000)
    M = np.abs(Z[band]); cap = median_filter(M, size=(2 * int(300 / (f[1] - f[0])) + 1, 1)) * 10 ** (3 / 20)
    line = binary_opening(M > cap, structure=np.ones((1, 6), bool))
    Z[band] *= np.where(line, cap / np.maximum(M, 1e-12), 1.0)
    return librosa.istft(Z, hop_length=512, length=len(y)).astype('float32')

def voiced(n,voiced_samples,seed=7):
    """220 Hz voice, a steady 8 kHz line and light noise for voiced_samples, then silence."""
    t=np.arange(n)/SR;on=np.arange(n)<voiced_samples
    noise=np.random.default_rng(seed).standard_normal(n)
    return ((.3*np.sin(2*np.pi*220*t)+.05*np.sin(2*np.pi*8000*t)+.01*noise)*on).astype('float32')

def level(y,hz):
    return np.abs(np.fft.rfft(y*np.hanning(len(y))))[round(hz*len(y)/SR)]

class FixTest(unittest.TestCase):
    @unittest.skipUnless(importlib.util.find_spec('librosa') and importlib.util.find_spec('scipy'),'the original needs librosa and scipy')
    def test_matches_the_librosa_original(self):
        for n,on in ((57600,33600),(50000,43000)):
            with self.subTest(n=n):
                y=voiced(n,on);expected=original_fix(y,SR);actual=postprocess.fix(y,SR)
                self.assertEqual(len(actual),len(expected));self.assertLess(float(np.abs(actual-expected).max()),1e-4)
    def test_steady_high_band_line_is_lowered_and_the_voice_kept(self):
        y=voiced(48000,48000);out=postprocess.suppress_lines(y,SR)
        self.assertEqual(len(out),len(y))
        self.assertLess(level(out,8000),level(y,8000)/2)
        self.assertAlmostEqual(level(out,220)/level(y,220),1.,places=2)
    def test_tail_is_cut_150_ms_after_the_last_loud_frame_and_faded(self):
        y=voiced(48000,9600);out=postprocess.trim_tail(y,SR)
        self.assertTrue(9600<=len(out)<=9600+int(SR*.17),len(out));self.assertEqual(out[-1],0.)

class SendFragmentTest(unittest.TestCase):
    """serve_tts.send_fragment, taken from the source because serve_tts needs FastAPI and a token file to import."""
    def setUp(self):
        path=HERE/'serve_tts.py'
        node=next(n for n in ast.parse(path.read_text()).body if isinstance(n,ast.FunctionDef) and n.name=='send_fragment')
        self.namespace={'postprocess':postprocess,'TOKEN_HOP_SAMPLES':1920}
        exec(compile(ast.Module([node],[]),str(path),'exec'),self.namespace)

    def run_stream(self,tokens,voiced_samples,post):
        phones=['n','i3','h','ao3'];P=len(phones)
        metas=[]
        for n in tokens:
            attn=np.full((4,2*n,P),.1/(P-1),'float32')
            for t in range(2*n):attn[:,t,t*P//(2*n)]=.9
            metas.append({'norm_text':'你好','phones':phones,'word2ph':None,'semantic_tokens':n,'attn':attn})
        class Segments:
            def take(self,samples,tail):
                meta=metas.pop(0);assert samples==1920*meta['semantic_tokens']+tail;return meta
        class Runtime:segments=Segments();tail_samples=TAIL;split_texts=len(tokens)
        lines=[];stream=C2Stream('E1','T1','S1',put=lines.append);stream.begin('zh',{'kind':'gsv'},0)
        cues=CueStream(stream,'zh',load_vowel_map(HERE.parents[1]/'protocol/C2-speech-stream/phone-vowel-map.json'),None,threading.Event())
        raw=[voiced(1920*n+TAIL,v,seed=i) for i,(n,v) in enumerate(zip(tokens,voiced_samples))]
        pcm=[np.round(y*32768).astype(np.int16) for y in raw]
        for chunk in pcm:self.namespace['send_fragment'](cues,Runtime(),post,SR,chunk,0.)
        cues.complete({});return pcm,lines

    def test_fix_trims_only_the_last_segment_and_cues_stay_inside_the_sent_audio(self):
        pcm,lines=self.run_stream([12,12,12],[23040,23040,4800],'fix')
        self.assertIsNone(validate.check([json.dumps(l) for l in lines]))
        audio=[l for l in lines if l['event']=='audio'];sent=[np.frombuffer(base64.b64decode(a['pcm_base64']),'<i2') for a in audio]
        for i,chunk in enumerate(pcm):
            np.testing.assert_array_equal(sent[i],postprocess.segment(chunk,SR,i==2))
        self.assertEqual([len(s) for s in sent[:2]],[len(c) for c in pcm[:2]])
        self.assertLess(len(sent[2]),1920*12)
        ends={a['segment_index']:a['start_sample']+a['samples'] for a in audio}
        for c in (l for l in lines if l['event']=='cues'):
            self.assertTrue(c['items'])
            self.assertLessEqual(max(item['end'] for item in c['items']),ends[c['segment_index']])
        segment=[l for l in lines if l['event']=='segment'][2]
        self.assertEqual(segment['tail_silence_samples'],0)
        self.assertEqual(lines[-1]['total_samples'],sum(len(s) for s in sent))

    def test_without_fix_the_engine_audio_is_sent_unchanged(self):
        pcm,lines=self.run_stream([12,12],[23040,4800],None)
        sent=[np.frombuffer(base64.b64decode(l['pcm_base64']),'<i2') for l in lines if l['event']=='audio']
        for a,b in zip(sent,pcm):np.testing.assert_array_equal(a,b)
        self.assertEqual([l['tail_silence_samples'] for l in lines if l['event']=='segment'],[TAIL,TAIL])

if __name__=='__main__':unittest.main()
