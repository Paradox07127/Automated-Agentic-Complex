"""Checkpoint loading in tts_runtime with torch and the GPT-SoVITS imports stubbed; run: python3 -m unittest test_tts_runtime (no torch needed)."""
import importlib,json,os,pathlib,sys,tempfile,types,unittest
from unittest import mock
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE)]
import voice_packs
from test_voice_packs import FILES,TURBO_BYTES,serve_namespace,sha,voice_json,write_pretrained,write_voice

class Chunk(list):dtype='int16'

class TtsRuntimeLoadTest(unittest.TestCase):
    def setUp(self):
        repo=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()));self.repo=repo
        torch=types.ModuleType('torch');torch.set_num_threads=lambda n:None;torch.cuda=mock.Mock()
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

    def runtime_without_load(self,engine):
        runtime=object.__new__(self.runtime.Runtime)
        runtime.engine=engine;runtime.variant='v5dev';runtime.lang='zh';runtime.voice=self.repo/'voices/si'
        runtime.references={'a':{'id':'a','file':'zh/ref/a.wav','sha256':'x','text':'参考'}};runtime.default_reference_id='a'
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

    def test_references_come_from_the_voice_pack(self):
        runtime=self.runtime_without_load(None)
        self.assertEqual(runtime.resolve_reference(),{'id':'a','file':'zh/ref/a.wav','sha256':'x','text':'参考','wav':str(self.repo/'voices/si/zh/ref/a.wav')})
        self.assertEqual(runtime.resolve_reference('a')['id'],'a')
        with self.assertRaisesRegex(ValueError,'Unknown reference'):runtime.resolve_reference('b')

    def load(self,**kwargs):
        engine=mock.Mock();engine.configs.sampling_rate=32000;engine.text_preprocessor.pre_seg_text.return_value=['一。','二。']
        with mock.patch.object(self.runtime,'TTS',return_value=engine),mock.patch.object(self.runtime,'TTS_Config'):
            return self.runtime.Runtime(self.repo/'voices/si','zh',**kwargs)

    def test_a_plain_voice_is_refused_once_the_game_lexicon_patched_its_frontend(self):
        write_voice(self.repo/'voices/si')
        lexicon=types.ModuleType('frontend_lexicon');lexicon.installed=lexicon.ja_installed=False;lexicon.LEXICON_SHA256='zh-lexicon';lexicon.JA_LEXICON_SHA256='ja-lexicon'
        lexicon.install=lambda:setattr(lexicon,'installed',True);lexicon.install_ja=lambda root:setattr(lexicon,'ja_installed',True)
        self.enterContext(mock.patch.dict(sys.modules,{'frontend_lexicon':lexicon}))
        self.assertIsNone(self.load().identity['frontend_lexicon_sha256'])
        self.assertEqual(self.load(game_lexicon=True).identity['frontend_lexicon_sha256'],'zh-lexicon')
        with self.assertRaisesRegex(self.runtime.LexiconInstalled,'restart'):self.load()

    def test_switch_loads_the_other_voice_into_the_same_modules_and_takes_its_references(self):
        write_voice(self.repo/'voices/si');write_voice(self.repo/'voices/pe',voice_json('pe'),{**FILES,'zh/ref/a.wav':b'RIFFpe'})
        turbo=self.repo/'GPT_SoVITS/pretrained_models'/voice_packs.TURBO;turbo.parent.mkdir(parents=True);turbo.write_bytes(TURBO_BYTES)
        runtime=self.load(variant='v5turbo');engine=runtime.engine;t2s,decoder=engine.t2s_model,engine.t2s_accel.decoder
        self.torch.load=mock.Mock(return_value={'weight':'pe-weights','config':{'data':{'max_sec':54}}});self.torch.nn=mock.Mock()
        engine.configs.mute_tokens=mock.MagicMock();t2s.model.ar_audio_embedding.weight=mock.MagicMock()
        runtime.switch(self.repo/'voices/pe','zh')
        self.assertEqual(self.torch.load.call_args.args[0],self.repo/'voices/pe/zh/s1.ckpt')
        # The same module objects take the weights, so captured CUDA graphs keep their tensors.
        self.assertIs(engine.t2s_model,t2s);self.assertIs(engine.t2s_accel.decoder,decoder)
        t2s.load_state_dict.assert_called_once_with('pe-weights');decoder.load_state_dict.assert_called_once_with('pe-weights')
        self.assertEqual((engine.configs.t2s_weights_path,engine.configs.max_sec),(str(self.repo/'voices/pe/zh/s1.ckpt'),54))
        self.assertEqual((runtime.identity['voice_id'],runtime.identity['sovits_checkpoint']),('pe',str(turbo)))
        self.assertEqual(runtime.resolve_reference()['wav'],str(self.repo/'voices/pe/zh/ref/a.wav'))

    def test_v5dev_runs_the_pack_s2_and_v5turbo_the_pretrained_s2(self):
        voice=self.repo/'voices/si';write_voice(voice)
        turbo=self.repo/'GPT_SoVITS/pretrained_models'/voice_packs.TURBO;turbo.parent.mkdir(parents=True);turbo.write_bytes(TURBO_BYTES)
        dev=self.load()
        self.assertEqual({k:dev.identity[k] for k in ('voice_id','version','variant','gpt_checkpoint','gpt_checkpoint_sha256','sovits_checkpoint','sovits_checkpoint_sha256')},
                         {'voice_id':'si','version':'1','variant':'v5dev','gpt_checkpoint':str(voice/'zh/s1.ckpt'),'gpt_checkpoint_sha256':sha(FILES['zh/s1.ckpt']),'sovits_checkpoint':str(voice/'zh/s2.pth'),'sovits_checkpoint_sha256':sha(FILES['zh/s2.pth'])})
        runtime=self.load(variant='v5turbo')
        self.assertEqual((runtime.identity['sovits_checkpoint'],runtime.identity['sovits_checkpoint_sha256']),(str(turbo),sha(TURBO_BYTES)))
        self.assertEqual(os.environ['version'],'v5turbo')
        cfg=json.loads((self.repo/'output/si/runtime-zh-v5turbo.yaml').read_text())['custom']
        self.assertEqual((cfg['version'],cfg['t2s_weights_path'],cfg['vits_weights_path']),('v5turbo',str(voice/'zh/s1.ckpt'),str(turbo)))
        self.assertEqual(runtime.engine.text_preprocessor.pre_seg_text('一。二。','zh','cut5'),['一。','二。']);self.assertEqual(runtime.split_texts,2)

class ServeTtsTest(unittest.TestCase):
    """serve_tts's request model, registry lookups and reference routes over an installed voice pack."""
    def setUp(self):
        import pydantic
        root=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()));self.root=root
        self.ns=serve_namespace(self,root,write_pretrained(root));write_voice(root/'voices/si')
        self.registry=self.ns['registry']();self.ValidationError=pydantic.ValidationError
    def request(self,**fields):return self.ns['Request'](character='si',language='zh',text='你好',**fields)
    def test_the_registry_is_derived_from_the_installed_packs(self):
        self.assertEqual(set(self.registry),{'si:zh','si:zh@dev'})
        self.assertEqual(self.registry['si:zh@dev'],{'variant':'v5dev','postprocess':None,'inference_parameters':{},'game_lexicon':True,'default_reference_id':'a','version':'1'})
        # A replaced pack's old directory, moved aside, is not installed.
        write_voice(self.root/'voices/.old-x',voice_json('old'))
        self.assertEqual(set(self.ns['registry']()),{'si:zh','si:zh@dev'})
    def test_overrides_replace_the_entry_parameters_and_bad_ones_are_rejected(self):
        entry=self.registry['si:zh']
        self.assertEqual(self.ns['parameters'](entry,self.request()),entry['inference_parameters'])
        request=self.request(inference_overrides={'temperature':1.5,'top_k':30,'sample_steps':8,'cfg_rate':.5})
        self.assertEqual(self.ns['parameters'](entry,request),{'temperature':1.5,'top_k':30,'text_split_method':'cut3','sample_steps':8,'cfg_rate':.5})
        self.assertIsInstance(request.inference_overrides['top_k'],int)
        for bad in ({'seed':1},{'temperature':2.5},{'temperature':.05},{'top_k':0},{'top_k':101},{'top_k':1.5},{'sample_steps':65},{'cfg_rate':-.1},{'cfg_rate':3.1}):
            with self.subTest(bad),self.assertRaises(self.ValidationError):self.request(inference_overrides=bad)
        with self.assertRaises(self.ValidationError):self.request(postprocess='loud')
    def test_postprocess_comes_from_the_request_else_the_entry(self):
        mode=self.ns['postprocess_mode'];turbo,dev=self.registry['si:zh'],self.registry['si:zh@dev']
        self.assertEqual([mode(dev,self.request()),mode(turbo,self.request()),mode(turbo,self.request(postprocess='none')),mode(dev,self.request(postprocess='fix'))],[None,'fix',None,'fix'])
    def test_references_list_the_pack_references_and_serve_their_audio(self):
        self.assertEqual(self.ns['references']('si','zh','dev'),{'default_reference_id':'a','references':[{'id':'a','duration_s':4.2,'text':'参考'}]})
        self.assertEqual(self.ns['reference_audio']('si','zh','a'),(200,'audio/wav',b'RIFFa'))
        for call,status in ((lambda:self.ns['reference_audio']('si','zh','b'),404),(lambda:self.ns['references']('si','ja'),409),(lambda:self.ns['reference_audio']('si','zh','a','other'),409),
                            (lambda:self.ns['resolve'](self.request(reference_id='b')),409)):
            with self.subTest(status=status),self.assertRaises(Exception) as caught:call()
            self.assertEqual(caught.exception.status_code,status)
    def test_one_voice_loads_a_runtime_per_variant(self):
        for key in ('si:zh','si:zh@dev','si:zh@dev'):self.ns['load_entry'](self.registry[key])
        self.assertEqual([r.key for r in self.ns['built']],[('si','zh','v5turbo',True),('si','zh','v5dev',True)])
        self.assertEqual(self.ns['loaded_key'],('si','1','zh','v5dev',True))
        self.assertEqual(self.ns['resolve'](self.request(model_profile='dev')),self.registry['si:zh@dev'])
        # agentd still sends allow_unvalidated_pilot; the request model ignores it.
        self.assertEqual(self.ns['resolve'](self.request(allow_unvalidated_pilot=False)),self.registry['si:zh'])

if __name__=='__main__':unittest.main()
