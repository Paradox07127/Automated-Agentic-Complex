"""postprocess's line suppression and tail trim, and serve_tts.send_fragment's C2 output with fix; run: python3 -m unittest test_postprocess (numpy only)."""
import ast,base64,json,pathlib,sys,threading,unittest
import numpy as np
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE),str(HERE.parents[1]/'protocol/C2-speech-stream')]
import postprocess,validate
from cues import CueStream,load_vowel_map,mrte_spans
from segment_meta import C2Stream
SR=48000;TAIL=6400

def voiced(n,voiced_samples,seed=7):
    """220 Hz voice, a steady 8 kHz line and light noise for voiced_samples, then silence."""
    t=np.arange(n)/SR;on=np.arange(n)<voiced_samples
    noise=np.random.default_rng(seed).standard_normal(n)
    return ((.3*np.sin(2*np.pi*220*t)+.05*np.sin(2*np.pi*8000*t)+.01*noise)*on).astype('float32')

def level(y,hz):
    return np.abs(np.fft.rfft(y*np.hanning(len(y))))[round(hz*len(y)/SR)]

class FixTest(unittest.TestCase):
    def test_steady_high_band_line_is_lowered_and_the_voice_kept(self):
        y=voiced(48000,48000);out=postprocess.suppress_lines(y,SR)
        self.assertEqual(len(out),len(y))
        self.assertLess(level(out,8000),level(y,8000)/2)
        self.assertAlmostEqual(level(out,220)/level(y,220),1.,places=2)

    def test_a_segment_shorter_than_six_frames_or_the_fade_is_returned_whole(self):
        for n in (1000,2000):
            pcm=np.round(voiced(n,n)*32768).astype(np.int16)
            for last in (False,True):
                out=postprocess.segment(pcm,SR,last)
                if last:
                    self.assertEqual(len(out),n)
                    self.assertGreater(np.abs(out[:n//2]).max(),1000)  # faded, not silenced
                    self.assertEqual(out[-1],0)
                else:np.testing.assert_array_equal(out,pcm)
class NoPhoneTest(unittest.TestCase):
    def test_a_segment_without_phones_has_no_cues(self):
        self.assertEqual(mrte_spans('zh',['.'],np.full((4,8,1),1.,'float32'),0),[])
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
        cues.complete();return pcm,lines

    def test_fix_trims_only_the_last_segment_and_cues_stay_inside_the_sent_audio(self):
        pcm,lines=self.run_stream([12,12,12],[23040,23040,4800],'fix')
        self.assertIsNone(validate.check([json.dumps(l) for l in lines]))
        audio=[l for l in lines if l['event']=='audio'];sent=[np.frombuffer(base64.b64decode(a['pcm_base64']),'<i2') for a in audio]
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
