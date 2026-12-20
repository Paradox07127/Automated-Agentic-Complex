"""export_voice_pack on a minimal training root with torch, yaml and process_ckpt stubbed; run: python3 -m unittest test_export_voice_pack (no torch needed)."""
import contextlib,hashlib,importlib,io,json,pathlib,sys,tempfile,types,unittest,wave
from unittest import mock
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE)]
import voice_packs

class Tensor(list):
    def count_nonzero(self):return sum(map(bool,self))

class ExportVoicePackTest(unittest.TestCase):
    def setUp(self):
        self.root=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        # Checkpoint files hold JSON tensors, so torch.equal on the loaded values sees real differences.
        torch=types.ModuleType('torch');torch.load=lambda path,map_location,weights_only:{'weight':json.loads(pathlib.Path(path).read_text())};torch.equal=lambda a,b:a==b
        ckpt=types.ModuleType('process_ckpt');ckpt.load_sovits_new=lambda path:{'weight':{k:Tensor(v) for k,v in json.loads(pathlib.Path(path).read_text()).items()}}
        yaml=types.ModuleType('yaml');yaml.safe_load=json.loads
        self.enterContext(mock.patch.dict(sys.modules,{'torch':torch,'process_ckpt':ckpt,'yaml':yaml}))
        self.enterContext(mock.patch.object(sys,'path',list(sys.path)))
        sys.modules.pop('export_voice_pack',None);self.addCleanup(sys.modules.pop,'export_voice_pack',None)
        self.export=importlib.import_module('export_voice_pack')
        pre=self.root/'GPT-SoVITS/GPT_SoVITS/pretrained_models';(pre/'gsv-v5-pretrained').mkdir(parents=True)
        (pre/'s1v3.ckpt').write_text(json.dumps({'a':[0,0],'b':[1]}));(pre/'gsv-v5-pretrained/s2Gv5turbo.pth').write_bytes(b'turbo')
        self.write_run('si-zh','chinese',[('zh-short',2,.99),('zh-best',5,.8),('zh-other',4,.5)])
        self.write_run('si-ja','japanese',[('ja-best',6,.9)])
        bank=[('ref-a','zh-best','frozen_training_split',5.87),('ref-b','zh-other','frozen_training_split',4.),('ref-c','zh-other','listening_pick',4.),('ref-d','zh-short','frozen_training_split',10.)]
        (self.root/'data/adaptation-v1').mkdir(parents=True)
        (self.root/'data/adaptation-v1/si-zh.json').write_text(json.dumps({'run':'si-zh','reference_bank':[
            {'id':i,'character':'si','language':'chinese','origin':o,'acoustic':{'duration_seconds':d},'wav':str(self.root/f'wav/{w}.wav'),'wav_sha256':self.sha(f'wav/{w}.wav'),'text':'库'+i} for i,w,o,d in bank]}))

    def sha(self,rel):return hashlib.sha256((self.root/rel).read_bytes()).hexdigest()
    def write_run(self,name,language,sources):
        run=self.root/'runs'/name;(run/'train').mkdir(parents=True);(run/'s1').mkdir();(run/'s1w').mkdir();(run/'weights_s2').mkdir();(self.root/'wav').mkdir(exist_ok=True)
        (run/'manifest.json').write_text(json.dumps({'upstream_commit':'1b47ca07'}));(run/'gpt-weight-change.json').write_text('{"changed_tensors":2}')
        (run/'s1.yaml').write_text(json.dumps({'output_dir':str(run/'s1'),'train':{'half_weights_save_dir':str(run/'s1w')}}))
        (run/'s1/validation.jsonl').write_text('\n'.join(json.dumps({'epoch':e,'val_total_loss':l}) for e,l in ((1,3.),(2,1.),(3,2.))))
        (run/'s1w/x-e2.ckpt').write_text(json.dumps({'a':[1,0],'b':[1]}));(run/'s1w/x-e3.ckpt').write_text(json.dumps({'a':[3,0],'b':[1]}))
        (run/'train/validation.jsonl').write_text('\n'.join(json.dumps({'epoch':e,'heldout_cfm_loss':l}) for e,l in ((0,.1),(1,.5),(2,.7))))
        (run/'weights_s2/x_e1_s10.pth').write_text(json.dumps({'enc.lora_A':[0],'enc.lora_B':[1,2],'dec.lora_B':[0,3]}));(run/'weights_s2/x_e2_s20.pth').write_text(json.dumps({'enc.lora_B':[9]}))
        lines=[]
        for i,(wav,duration,neutral) in enumerate(sources):
            with wave.open(str(self.root/f'wav/{wav}.wav'),'wb') as w:w.setnchannels(1);w.setsampwidth(2);w.setframerate(32000);w.writeframes(bytes([i+1])*200)
            lines.append(json.dumps({'character':'si','language':language,'wav':str(self.root/f'wav/{wav}.wav'),'wav_sha256':self.sha(f'wav/{wav}.wav'),'text':'参考'+wav,'duration':duration,'review':{'neutral_probability':neutral}}))
        (run/'train/source.jsonl').write_text('\n'.join(lines))

    def spec(self,**languages):
        turbo={'variant':'v5turbo','postprocess':'fix','inference_parameters':{'temperature':.7,'top_k':5,'text_split_method':'cut3','sample_steps':4,'cfg_rate':0}}
        dev={'variant':'v5dev','postprocess':None,'inference_parameters':{}}
        return {'voice_id':'si','version':'20261130.1','languages':{lang:{'run':run,'game_lexicon':lang=='zh','default_reference_id':ref,'profiles':{'':turbo,'dev':dev} if withdev else {'':turbo}} for lang,(run,withdev,ref) in languages.items()}}
    def run_export(self,spec):
        specpath=self.root/'spec.json';specpath.write_text(json.dumps(spec));stdout=io.StringIO()
        with contextlib.redirect_stdout(stdout):self.export.main(['--root',str(self.root),'--spec',str(specpath),'--out',str(self.root/'si-20261130.1.endfield-voice')])
    def refuse(self,spec,reason):
        with self.assertRaises(SystemExit) as caught:self.run_export(spec)
        self.assertIn(reason,str(caught.exception.code));self.assertEqual(sorted(p.name for p in self.root.glob('si-*')),[])

    def test_export_installs_the_best_weights_and_the_references_for_each_language(self):
        self.run_export(self.spec(zh=('si-zh',True,'ref-b'),ja=('si-ja',False,None)))
        pack = self.root / 'si-20261130.1.endfield-voice'
        pretrained = self.root / 'GPT-SoVITS/GPT_SoVITS/pretrained_models'
        voice_packs.replace(self.root, 'si', voice_packs.install(self.root, 'si', pack, pretrained))
        entries = voice_packs.installed(self.root)
        zh, ja = entries['si:zh@dev'], entries['si:ja']
        self.assertEqual(zh['default_reference_id'], 'ref-b')
        run = self.root / 'runs/si-zh'
        self.assertEqual((zh.dir / 'zh/s1.ckpt').read_bytes(), (run / 's1w/x-e2.ckpt').read_bytes())
        self.assertEqual((zh.dir / 'zh/s2.pth').read_bytes(), (run / 'weights_s2/x_e1_s10.pth').read_bytes())
        for entry, clip in ((zh, 'zh-other'), (ja, 'ja-best')):
            ref = next(r for r in entry.references if r['id'] == entry['default_reference_id'])
            self.assertEqual((entry.dir / ref['file']).read_bytes(), (self.root / f'wav/{clip}.wav').read_bytes())

    def test_untrained_weights_are_refused(self):
        run=self.root/'runs/si-zh'
        cases=(('gpt-weight-change.json','{"changed_tensors":0}','records no changed GPT tensor'),
               ('s1w/x-e2.ckpt',json.dumps({'a':[0,0],'b':[1]}),'equals pretrained s1v3.ckpt'),
               ('weights_s2/x_e1_s10.pth',json.dumps({'enc.lora_B':[1],'dec.lora_B':[0,0]}),'LoRA B tensors all zero'))
        for rel,content,reason in cases:
            with self.subTest(rel):
                kept=(run/rel).read_text();(run/rel).write_text(content)
                try:self.refuse(self.spec(zh=('si-zh',True,None)),reason)
                finally:(run/rel).write_text(kept)

    def test_a_run_of_another_language_is_refused(self):
        self.refuse(self.spec(ja=('si-zh',False,None)),'does not match spec language ja')

if __name__=='__main__':unittest.main()
