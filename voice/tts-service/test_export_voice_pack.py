"""export_voice_pack on a minimal training root with torch, yaml and process_ckpt stubbed; run: python3 -m unittest test_export_voice_pack (no torch needed)."""
import contextlib,hashlib,importlib,io,json,pathlib,sys,tarfile,tempfile,types,unittest,wave
from unittest import mock
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE)]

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
    def run_export(self,spec,out='si-20261130.1.endfield-voice'):
        specpath=self.root/'spec.json';specpath.write_text(json.dumps(spec));stdout=io.StringIO()
        with contextlib.redirect_stdout(stdout):self.export.main(['--root',str(self.root),'--spec',str(specpath),'--out',str(self.root/out)])
        return json.loads(stdout.getvalue())
    def refuse(self,spec,reason):
        with self.assertRaises(SystemExit) as caught:self.run_export(spec)
        self.assertIn(reason,str(caught.exception.code));self.assertEqual(sorted(p.name for p in self.root.glob('si-*')),[])

    def test_pack_lists_exactly_its_members_and_rebuilds_byte_identical(self):
        spec=self.spec(zh=('si-zh',True,'ref-b'),ja=('si-ja',False,None))
        summary=self.run_export(spec);self.run_export(spec,'again.endfield-voice')
        out=self.root/'si-20261130.1.endfield-voice'
        self.assertEqual(out.read_bytes(),(self.root/'again.endfield-voice').read_bytes())
        self.assertEqual((summary['out'],summary['bytes'],summary['languages']['zh']['s2_epoch']),(str(out),out.stat().st_size,1))
        self.assertFalse(list(self.root.glob('*.tmp')))
        with tarfile.open(out) as tar:
            members=tar.getmembers();blobs={m.name:tar.extractfile(m).read() for m in members}
        self.assertEqual(members[0].name,'voice.json');self.assertEqual([m.name for m in members[1:]],sorted(m.name for m in members[1:]))
        for m in members:self.assertEqual((m.isreg(),m.mode,m.mtime,m.uid,m.gid),(True,0o644,0,0,0))
        voice=json.loads(blobs['voice.json'])
        listed=[f for lang in voice['languages'].values() for f in [lang['s1'],*([lang['s2']] if 's2' in lang else []),*lang['references']]]
        self.assertEqual(sorted(blobs),sorted(['voice.json',*(f['file'] for f in listed)]))
        for f in listed:self.assertEqual((f['sha256'],f['bytes']),(hashlib.sha256(blobs[f['file']]).hexdigest(),len(blobs[f['file']])))
        zh,ja=voice['languages']['zh'],voice['languages']['ja']
        self.assertEqual((voice['schema'],voice['gpt_sovits_commit'],voice['base']),('endfield-voice-pack/v1','1b47ca07',{'gsv-v5-pretrained/s2Gv5turbo.pth':hashlib.sha256(b'turbo').hexdigest()}))
        self.assertEqual(blobs['zh/s1.ckpt'],(self.root/'runs/si-zh/s1w/x-e2.ckpt').read_bytes());self.assertEqual(blobs['zh/s2.pth'],(self.root/'runs/si-zh/weights_s2/x_e1_s10.pth').read_bytes())
        # The default reference's wav is bank entry ref-a, so it is listed once under that id.
        self.assertEqual([(r['id'],r['text'],r['duration_s']) for r in zh['references']],[('ref-a','库ref-a',5.87),('ref-b','库ref-b',4.)])
        self.assertEqual(zh['default_reference_id'],'ref-b');self.assertEqual(blobs['zh/ref/ref-a.wav'],(self.root/'wav/zh-best.wav').read_bytes())
        self.assertNotIn('s2',ja);self.assertEqual(([(r['id'],r['text'],r['duration_s']) for r in ja['references']],ja['default_reference_id'],ja['game_lexicon']),([('default','参考ja-best',6)],'default',False))
        self.assertEqual(sorted(zh['profiles']),['','dev'])

    def test_a_turbo_only_language_ships_no_s2_and_needs_the_base_turbo(self):
        sys.modules['process_ckpt']=None
        self.run_export(self.spec(zh=('si-zh',False,None)))
        with tarfile.open(self.root/'si-20261130.1.endfield-voice') as tar:
            names=tar.getnames();voice=json.loads(tar.extractfile('voice.json').read())
        self.assertNotIn('zh/s2.pth',names);self.assertNotIn('s2',voice['languages']['zh'])
        self.assertEqual(list(voice['base']),['gsv-v5-pretrained/s2Gv5turbo.pth']);self.assertEqual(voice['languages']['zh']['default_reference_id'],'ref-a')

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

    def test_a_default_reference_outside_3_to_9_seconds_is_refused(self):
        self.write_run('si-long','chinese',[('long-a',2.9,.9),('long-b',9.5,.8)])
        self.refuse(self.spec(zh=('si-long',False,None)),'no reference of 3-9 s')

    def test_a_spec_default_reference_outside_the_references_is_refused(self):
        self.refuse(self.spec(zh=('si-zh',False,'ref-c')),'default_reference_id ref-c is not among references')

    def test_a_run_of_another_language_is_refused(self):
        self.refuse(self.spec(ja=('si-zh',False,None)),'does not match spec language ja')

if __name__=='__main__':unittest.main()
