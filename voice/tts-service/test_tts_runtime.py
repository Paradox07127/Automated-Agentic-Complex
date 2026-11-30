"""Checkpoint loading in tts_runtime with torch and the GPT-SoVITS imports stubbed; run: python3 -m unittest test_tts_runtime (no torch needed)."""
import importlib,json,os,pathlib,sys,tempfile,types,unittest
from unittest import mock
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE)]

class Chunk(list):dtype='int16'

class TtsRuntimeLoadTest(unittest.TestCase):
    def setUp(self):
        repo=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()));self.repo=repo
        torch=types.ModuleType('torch');torch.set_num_threads=lambda n:None;torch.load=mock.Mock(return_value={'weight':{'w':1}});torch.cuda=mock.Mock()
        tts=types.ModuleType('TTS_infer_pack.TTS');tts.TTS=tts.TTS_Config=object
        numpy=types.ModuleType('numpy');numpy.int16='int16'
        yaml=types.ModuleType('yaml');yaml.safe_dump=json.dumps
        stubs={'torch':torch,'numpy':numpy,'soundfile':types.ModuleType('soundfile'),'yaml':yaml,'TTS_infer_pack':types.ModuleType('TTS_infer_pack'),'TTS_infer_pack.TTS':tts,'text':mock.MagicMock()}
        self.torch=torch;self.numpy=numpy
        self.enterContext(mock.patch.dict(sys.modules,stubs))
        self.enterContext(mock.patch.dict(os.environ,{'AAC_GPT_SOVITS':str(repo),'AAC_VOICE_ROOT':str(repo)}))
        self.enterContext(mock.patch.object(sys,'path',list(sys.path)))
        cwd=os.getcwd();self.addCleanup(os.chdir,cwd)
        # gsv_shared reads the two paths when first imported; an earlier test module may have imported it already.
        sys.modules.pop('gsv_shared',None);sys.modules.pop('tts_runtime',None);self.addCleanup(sys.modules.pop,'tts_runtime',None)
        self.runtime=importlib.import_module('tts_runtime')

    def test_checkpoint_weights_load_without_unpickling_arbitrary_objects(self):
        self.assertEqual(self.runtime.load_weight(pathlib.Path('s1.ckpt')),{'w':1})
        self.torch.load.assert_called_once_with(pathlib.Path('s1.ckpt'),map_location='cpu',weights_only=True)

    def runtime_without_load(self,engine):
        runtime=object.__new__(self.runtime.Runtime)
        runtime.engine=engine;runtime.variant='v5dev';runtime.lang='zh';runtime.reference={'wav':'ref.wav','text':'参考'}
        runtime.segments=runtime.cancel_hook=runtime.t2s_hook=runtime.t2s_accel_hook=mock.Mock()
        return runtime

    def test_upstream_error_silence_is_refused_before_it_is_forwarded(self):
        class Engine:
            def run(self,params):
                yield 48000,Chunk([1]*480)
                # TTS.run's except branch, and its answer to text with no segments.
                yield 16000,Chunk([0]*16000)
        self.numpy.concatenate=lambda chunks:self.fail(f'stored chunks of {[len(c) for c in chunks]} samples')
        forwarded=[]
        with self.assertRaisesRegex(ValueError,'16000 Hz'):
            self.runtime_without_load(Engine()).synthesize('你好','x',on_chunk=lambda sr,chunk,elapsed:forwarded.append(sr),keep_files=False)
        self.assertEqual(forwarded,[48000])

    def write_base_run(self):
        pre=self.repo/'GPT_SoVITS/pretrained_models';(pre/'gsv-v5-pretrained').mkdir(parents=True)
        (pre/'s1v3.ckpt').write_bytes(b'gpt');(pre/'gsv-v5-pretrained/s2Gv5dev.pth').write_bytes(b'sovits')
        run=self.repo/'runs/X';(run/'train').mkdir(parents=True);(run/'manifest.json').write_text('{}')
        (run/'train/source.jsonl').write_text(json.dumps(dict(duration=4,review={'neutral_probability':1},language='chinese',wav='ref.wav',wav_sha256='abc')))

    def test_a_plain_voice_is_refused_once_the_game_lexicon_patched_its_frontend(self):
        self.write_base_run()
        lexicon=types.ModuleType('frontend_lexicon');lexicon.installed=lexicon.ja_installed=False;lexicon.LEXICON_SHA256='zh-lexicon';lexicon.JA_LEXICON_SHA256='ja-lexicon'
        lexicon.install=lambda:setattr(lexicon,'installed',True);lexicon.install_ja=lambda root:setattr(lexicon,'ja_installed',True)
        self.enterContext(mock.patch.dict(sys.modules,{'frontend_lexicon':lexicon}))
        engine=mock.Mock();engine.configs.sampling_rate=32000
        self.enterContext(mock.patch.object(self.runtime,'TTS',return_value=engine));self.enterContext(mock.patch.object(self.runtime,'TTS_Config'))
        Runtime=self.runtime.Runtime
        self.assertIsNone(Runtime('X',base=True).identity['frontend_lexicon_sha256'])
        self.assertEqual(Runtime('X',base=True,game_lexicon=True).identity['frontend_lexicon_sha256'],'zh-lexicon')
        with self.assertRaisesRegex(self.runtime.LexiconInstalled,'restart'):Runtime('X',base=True)

    def test_v5turbo_runs_the_trained_gpt_on_the_base_sovits_and_proves_only_the_gpt(self):
        self.write_base_run();(self.repo/'GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2Gv5turbo.pth').write_bytes(b'turbo')
        run=self.repo/'runs/X';(run/'gpt-weight-change.json').write_text('{"changed_tensors":3}')
        (run/'s1.yaml').write_text(json.dumps({'output_dir':str(run/'s1'),'train':{'half_weights_save_dir':str(run/'s1w')}}))
        (run/'s1').mkdir();(run/'s1/validation.jsonl').write_text('\n'.join(json.dumps({'epoch':e,'val_total_loss':l}) for e,l in ((1,3.),(2,1.),(3,2.))))
        (run/'s1w').mkdir();(run/'s1w/x-e2.ckpt').write_bytes(b'gpt2');(run/'s1w/x-e3.ckpt').write_bytes(b'gpt3')
        self.runtime.yaml.safe_load=json.loads;self.torch.equal=lambda a,b:False
        engine=mock.Mock();engine.configs.sampling_rate=32000;engine.text_preprocessor.pre_seg_text.return_value=['一。','二。']
        self.enterContext(mock.patch.object(self.runtime,'TTS',return_value=engine));self.enterContext(mock.patch.object(self.runtime,'TTS_Config'))
        # The LoRA check would import process_ckpt; v5turbo has no adapter to check.
        self.enterContext(mock.patch.dict(sys.modules,{'process_ckpt':None}))
        runtime=self.runtime.Runtime('X',variant='v5turbo')
        self.assertEqual(runtime.identity['gpt_checkpoint'],str(run/'s1w/x-e2.ckpt'))
        self.assertEqual(runtime.identity['sovits_checkpoint'],str(self.repo/'GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2Gv5turbo.pth'))
        self.assertEqual(os.environ['version'],'v5turbo')
        cfg=json.loads((self.repo/'output/X/runtime-trained.yaml').read_text())['custom']
        self.assertEqual((cfg['version'],cfg['vits_weights_path']),('v5turbo',runtime.identity['sovits_checkpoint']))
        proof=json.loads((self.repo/'output/X/selected-checkpoint-verification-v5turbo.json').read_text())
        self.assertEqual(proof['gpt_changed_tensors'],1);self.assertNotIn('lora_b_total_tensors',proof)
        self.assertEqual(runtime.engine.text_preprocessor.pre_seg_text('一。二。','zh','cut5'),['一。','二。']);self.assertEqual(runtime.split_texts,2)

class ServeTtsTest(unittest.TestCase):
    """serve_tts's request model, registry lookups and reference routes, taken from the source because serve_tts needs FastAPI and a token file to import."""
    def setUp(self):
        import ast,pydantic
        from model_residency import GpuAdmission,ModelResidency
        root=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()));self.root=root
        names={'Request','SpeechRequest','registry','find_entry','reference_bank','resolve','load_entry','parameters','postprocess_mode','references','reference_audio'}
        path=HERE/'serve_tts.py';nodes=[n for n in ast.parse(path.read_text()).body if isinstance(n,(ast.ClassDef,ast.FunctionDef)) and n.name in names]
        self.assertEqual({n.name for n in nodes},names)
        class HTTPException(Exception):
            def __init__(self,status_code,detail):super().__init__(detail);self.status_code=status_code
        class App:
            def get(self,path):return lambda f:f
        self.built=[];built=self.built
        class Runtime:
            def __init__(self,name,variant='v5dev',game_lexicon=False):built.append((name,variant,game_lexicon))
            def close(self):pass
        self.ns={'BaseModel':pydantic.BaseModel,'Field':pydantic.Field,'field_validator':pydantic.field_validator,'HTTPException':HTTPException,'Response':lambda body,media_type:(media_type,body),
                 'app':App(),'ROOT':root,'json':json,'pathlib':pathlib,'gc':mock.Mock(),'Runtime':Runtime,'loaded':None,'loaded_key':None,'remember':lambda key:None,'GpuBudgetUnavailable':RuntimeError,'LexiconInstalled':RuntimeError,
                 'residency':ModelResidency(GpuAdmission(lambda:1<<40),lambda:None)}
        exec(compile(ast.Module(nodes,[]),str(path),'exec'),self.ns)
        self.HTTPException=HTTPException;self.ValidationError=pydantic.ValidationError
        (root/'state').mkdir();(root/'data/adaptation-v1').mkdir(parents=True);(root/'ref.wav').write_bytes(b'RIFFwav')
        params={'temperature':1.,'top_k':15,'text_split_method':'cut5'}
        self.registry={'si:zh':{'run':'dev','quality_acceptance':'passed','inference_parameters':params,'default_reference_id':'ref-a'},
                       'si:zh@turbo':{'run':'dev','variant':'v5turbo','postprocess':'fix','quality_acceptance':'passed','inference_parameters':{**params,'sample_steps':4,'cfg_rate':0},'default_reference_id':'ref-a'},
                       'si:ja':{'run':'nobank','quality_acceptance':'passed'}}
        (root/'state/tts-registry.json').write_text(json.dumps(self.registry))
        bank={'run':'dev','reference_bank':[{'id':'ref-a','text':'参考','wav':str(root/'ref.wav'),'acoustic':{'duration_seconds':5.87}}]}
        (root/'data/adaptation-v1/dev.json').write_text(json.dumps(bank))
    def request(self,**fields):return self.ns['Request'](character='si',language='zh',text='你好',**fields)
    def test_overrides_replace_the_entry_parameters_and_bad_ones_are_rejected(self):
        entry=self.registry['si:zh@turbo']
        self.assertEqual(self.ns['parameters'](entry,self.request()),entry['inference_parameters'])
        request=self.request(inference_overrides={'temperature':1.5,'top_k':30,'sample_steps':8,'cfg_rate':.5})
        self.assertEqual(self.ns['parameters'](entry,request),{'temperature':1.5,'top_k':30,'text_split_method':'cut5','sample_steps':8,'cfg_rate':.5})
        self.assertIsInstance(request.inference_overrides['top_k'],int)
        for bad in ({'seed':1},{'temperature':2.5},{'temperature':.05},{'top_k':0},{'top_k':101},{'top_k':1.5},{'sample_steps':65},{'cfg_rate':-.1},{'cfg_rate':3.1}):
            with self.subTest(bad),self.assertRaises(self.ValidationError):self.request(inference_overrides=bad)
        with self.assertRaises(self.ValidationError):self.request(postprocess='loud')
    def test_postprocess_comes_from_the_request_else_the_entry(self):
        mode=self.ns['postprocess_mode'];dev,turbo=self.registry['si:zh'],self.registry['si:zh@turbo']
        self.assertEqual([mode(dev,self.request()),mode(turbo,self.request()),mode(turbo,self.request(postprocess='none')),mode(dev,self.request(postprocess='fix'))],[None,'fix',None,'fix'])
    def test_references_list_the_bank_and_serve_its_audio(self):
        self.assertEqual(self.ns['references']('si','zh','turbo'),{'default_reference_id':'ref-a','references':[{'id':'ref-a','duration_s':5.87,'text':'参考'}]})
        self.assertEqual(self.ns['reference_audio']('si','zh','ref-a'),('audio/wav',b'RIFFwav'))
        for call,status in ((lambda:self.ns['reference_audio']('si','zh','ref-x'),404),(lambda:self.ns['references']('si','ja'),409),(lambda:self.ns['references']('si','en'),409),(lambda:self.ns['reference_audio']('si','zh','ref-a','other'),409)):
            with self.subTest(status=status),self.assertRaises(self.HTTPException) as caught:call()
            self.assertEqual(caught.exception.status_code,status)
    def test_one_run_loads_a_runtime_per_variant(self):
        for key in ('si:zh','si:zh@turbo','si:zh@turbo'):self.ns['load_entry'](self.registry[key])
        self.assertEqual(self.built,[('dev','v5dev',False),('dev','v5turbo',False)])
        self.assertEqual(self.ns['resolve'](self.request(model_profile='turbo')),self.registry['si:zh@turbo'])

if __name__=='__main__':unittest.main()
