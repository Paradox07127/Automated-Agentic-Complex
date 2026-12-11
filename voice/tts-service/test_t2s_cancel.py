"""tts_runtime.Runtime.synthesize's T2S cancel checkpoint on ar_predict_layer against a fake accelerated GPT-SoVITS engine, torch stubbed; run: python3 -m unittest test_t2s_cancel (no torch needed)."""
import importlib,os,pathlib,queue,sys,tempfile,threading,time,types,unittest
from unittest import mock
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE)]
from segment_meta import ModuleHook,wrap_infer_batch

TOKENS=200
JOIN_SECONDS=2

class Chunk(list):dtype='int16'

class FakeLinear:
    """Stands in for ar_predict_layer: calls counts every call, including one a pre-hook stops."""
    def __init__(self):self.pre_hooks=[];self.calls=0
    def register_forward_pre_hook(self,hook):self.pre_hooks.append(hook)
    def __call__(self,x):
        self.calls+=1
        for hook in self.pre_hooks:hook(self,(x,))

class FakeDecoder:
    def __init__(self):self.ar_predict_layer=FakeLinear()

class Session:
    def __init__(self,tokens):self.tokens=tokens;self.steps=0;self.queue=queue.Queue()

class FakeT2SEngine:
    """T2SEngine + ModelRunner: the background thread binds waiting sessions, then calls ar_predict_layer once per bound session and step (runner.py:313-330); on an exception it settles only bound sessions (t2s_engine.py:284-288)."""
    def __init__(self,decoder,tts):
        self.decoder=decoder;self.tts=tts;self.pending=queue.SimpleQueue();self.waiting=[];self.bound=[];self.stop=threading.Event()
        threading.Thread(target=self.loop,daemon=True).start()
    def add_request(self,tokens):
        session=Session(tokens);self.pending.put(session);return session
    def decode_step(self):
        self.bound+=self.waiting;self.waiting=[]
        finished=[]
        for session in self.bound:
            self.decoder.ar_predict_layer(session.steps);session.steps+=1;self.tts.on_step(self.decoder.ar_predict_layer.calls)
            if session.steps==session.tokens:finished.append(session)
        for session in finished:self.bound.remove(session)
        return finished
    def loop(self):
        while not self.stop.is_set():
            while not self.pending.empty():self.waiting.append(self.pending.get())
            if not self.bound and not self.waiting:
                time.sleep(.001);continue
            try:finished=self.decode_step()
            except Exception as error:
                for session in list(self.bound):
                    session.queue.put(error);self.bound.remove(session)
                continue
            for session in finished:session.queue.put(None)

class FakeAccelInference:
    """AccelInference: prepare() (re)builds the decoder; infer_batch waits on the session queue without a timeout and re-raises its exception (adapter.py:126-140)."""
    def __init__(self,tts):self.tts=tts;self.decoder=None;self.engine=None;self.stale=False
    def prepare(self):
        if self.decoder is None or self.stale:
            if self.engine is not None:self.engine.stop.set()
            self.decoder=FakeDecoder();self.engine=FakeT2SEngine(self.decoder,self.tts);self.stale=False
        return True
    def infer_batch(self,tokens):
        session=self.engine.add_request(tokens);error=session.queue.get()
        if error is not None:raise error
        return tokens

class FakeTTS:
    """TTS.run: t2s_accel is created on first use (TTS.py:1373-1382); on an exception it yields 16 kHz silence and only then reloads (TTS.py:1655-1666).
    tokens: how many AR steps the next run decodes."""
    def __init__(self):
        self.t2s_accel=None;self.reloads=0;self.tokens=0
        self.on_step=lambda calls:None
    def run(self,params):
        try:
            if self.t2s_accel is None:self.t2s_accel=FakeAccelInference(self)
            self.t2s_accel.prepare()
            yield 48000,Chunk([1]*self.t2s_accel.infer_batch(self.tokens))
        except Exception:
            yield 16000,Chunk([0])
            self.reloads+=1
            raise

def start(test,runtime,tokens,cancel):
    outcome={}
    def target():
        try:outcome['result']=test.synthesize(runtime,tokens,cancel)
        except Exception as error:outcome['error']=error
    thread=threading.Thread(target=target,daemon=True);thread.start()
    return thread,outcome

class T2SCancelTest(unittest.TestCase):
    def setUp(self):
        repo=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        torch=types.ModuleType('torch');torch.set_num_threads=lambda n:None;torch.cuda=mock.Mock()
        tts=types.ModuleType('TTS_infer_pack.TTS');tts.TTS=tts.TTS_Config=object
        numpy=types.ModuleType('numpy');numpy.int16='int16';numpy.concatenate=lambda chunks:Chunk(x for c in chunks for x in c)
        adapter=types.ModuleType('GPT_SoVITS.Accel.adapter');adapter.AccelInference=FakeAccelInference
        stubs={'torch':torch,'numpy':numpy,'soundfile':types.ModuleType('soundfile'),'yaml':types.ModuleType('yaml'),'TTS_infer_pack':types.ModuleType('TTS_infer_pack'),'TTS_infer_pack.TTS':tts,
               'GPT_SoVITS':types.ModuleType('GPT_SoVITS'),'GPT_SoVITS.Accel':types.ModuleType('GPT_SoVITS.Accel'),'GPT_SoVITS.Accel.adapter':adapter}
        self.enterContext(mock.patch.dict(sys.modules,stubs))
        self.enterContext(mock.patch.dict(os.environ,{'AAC_GPT_SOVITS':str(repo),'AAC_VOICE_ROOT':str(repo)}))
        self.enterContext(mock.patch.object(sys,'path',list(sys.path)))
        cwd=os.getcwd();self.addCleanup(os.chdir,cwd)
        # gsv_shared reads the two paths when first imported; an earlier test module may have imported it already.
        sys.modules.pop('gsv_shared',None);sys.modules.pop('tts_runtime',None);self.addCleanup(sys.modules.pop,'tts_runtime',None)
        self.tts_runtime=importlib.import_module('tts_runtime')
    def runtime(self):
        """A Runtime on FakeTTS without __init__'s model loading; the accelerated decoder's hook is the one __init__ makes."""
        runtime=object.__new__(self.tts_runtime.Runtime)
        runtime.engine=FakeTTS();runtime.variant='v5turbo';runtime.lang='zh';runtime.voice=runtime.output=pathlib.Path('voice')
        runtime.references={'a':{'id':'a','file':'zh/ref/a.wav','sha256':'x','text':'参考'}};runtime.default_reference_id='a'
        runtime.identity={};runtime.load_seconds=0;runtime.cancel=None
        runtime.segments=runtime.cancel_hook=runtime.t2s_hook=mock.Mock()
        runtime.t2s_accel_hook=ModuleHook(lambda:runtime.engine.t2s_accel.decoder.ar_predict_layer,runtime.check_cancel,pre=True)
        return runtime
    def synthesize(self,runtime,tokens,cancel):
        runtime.engine.tokens=tokens
        return runtime.synthesize('你好','x',accelerated=True,cancel=cancel,keep_files=False)
    def test_cancel_at_token_k_stops_by_call_k_plus_1(self):
        for k in (1,5,50):
            runtime=self.runtime();cancel=threading.Event()
            runtime.engine.on_step=lambda calls,k=k:cancel.set() if calls==k else None
            thread,outcome=start(self,runtime,TOKENS,cancel);thread.join(JOIN_SECONDS)
            self.assertFalse(thread.is_alive())
            self.assertIsInstance(outcome.get('error'),self.tts_runtime.Cancelled)
            self.assertLessEqual(runtime.engine.t2s_accel.decoder.ar_predict_layer.calls,k+1)
            runtime.engine.t2s_accel.engine.stop.set()
    def test_hook_follows_a_rebuilt_decoder_once(self):
        runtime=self.runtime();cancel=threading.Event()
        self.synthesize(runtime,3,cancel);wrapped=FakeAccelInference.infer_batch
        wrap_infer_batch(FakeAccelInference);self.assertIs(FakeAccelInference.infer_batch,wrapped)
        accel=runtime.engine.t2s_accel;first=accel.decoder.ar_predict_layer
        self.synthesize(runtime,3,cancel);self.assertEqual(len(first.pre_hooks),1)
        accel.stale=True;accel.prepare();accel.infer_batch(3)
        second=accel.decoder.ar_predict_layer;self.assertIsNot(second,first)
        self.assertEqual(len(second.pre_hooks),0)
        self.synthesize(runtime,3,cancel);self.synthesize(runtime,3,cancel)
        self.assertEqual(len(second.pre_hooks),1)
        accel.engine.stop.set()
    def test_cancelled_request_skips_the_reload_and_the_engine_is_reused(self):
        runtime=self.runtime();cancel=threading.Event();cancel.set()
        thread,outcome=start(self,runtime,TOKENS,cancel);thread.join(JOIN_SECONDS)
        self.assertFalse(thread.is_alive());self.assertIsInstance(outcome.get('error'),self.tts_runtime.Cancelled)
        self.assertEqual(runtime.engine.reloads,0)
        accel=runtime.engine.t2s_accel;self.assertEqual(accel.decoder.ar_predict_layer.calls,1)
        self.assertEqual([c['samples'] for c in self.synthesize(runtime,TOKENS,threading.Event())['chunks']],[TOKENS])
        self.assertIs(runtime.engine.t2s_accel,accel);self.assertEqual(runtime.engine.reloads,0)
        accel.engine.stop.set()

if __name__=='__main__':unittest.main()
