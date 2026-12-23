"""voice_packs.install and the installed registry; run: python3 -m unittest test_voice_packs."""
import io,json,pathlib,sys,tarfile,tempfile,unittest
from unittest import mock
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE)]
import voice_packs

FILES={'zh/s1.ckpt':b'gpt','zh/s2.pth':b'sovits','zh/ref/a.wav':b'RIFFa'}
def voice_json(voice_id='si'):
    return {'schema':voice_packs.SCHEMA,'voice_id':voice_id,'version':'1','gpt_sovits_commit':'1b47ca07','base':{voice_packs.TURBO:'0'*64},
            'languages':{'zh':{'s1':{'file':'zh/s1.ckpt'},'s2':{'file':'zh/s2.pth'},'game_lexicon':True,
                'references':[{'id':'a','file':'zh/ref/a.wav','text':'参考','duration_s':4.2}],'default_reference_id':'a',
                'profiles':{'':{'variant':'v5turbo','postprocess':'fix','inference_parameters':{'temperature':.7,'top_k':5,'text_split_method':'cut3','sample_steps':4,'cfg_rate':0}},
                            'dev':{'variant':'v5dev','postprocess':None,'inference_parameters':{}}}}}}
def write_tar(path,pack,members):
    """voice.json, then members: (name, bytes) a regular file, (name, str) a symlink to str."""
    with tarfile.open(path,'w',format=tarfile.PAX_FORMAT) as tar:
        for name,data in [('voice.json',json.dumps(pack).encode()),*members]:
            info=tarfile.TarInfo(name)
            if isinstance(data,bytes):info.size=len(data);tar.addfile(info,io.BytesIO(data))
            else:info.type=tarfile.SYMTYPE;info.linkname=data;tar.addfile(info)
def write_voice(path,voice_id='si'):
    """An installed voice directory without going through install."""
    path.mkdir(parents=True);(path/'voice.json').write_text(json.dumps(voice_json(voice_id)))
    for name,data in FILES.items():(path/name).parent.mkdir(parents=True,exist_ok=True);(path/name).write_bytes(data)

class InstallTest(unittest.TestCase):
    def setUp(self):
        self.root=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()));self.pre=self.root/'pre';self.body=self.root/'body.tar'
        turbo=self.pre/voice_packs.TURBO;turbo.parent.mkdir(parents=True);turbo.write_bytes(b'turbo')
    def test_bad_packs_fail_with_their_code_and_leave_nothing(self):
        def changed(edit):
            pack=voice_json();edit(pack['languages']['zh']);return pack
        escape=lambda path:(changed(lambda zh:zh['references'][0].update(file=path)),[('zh/s1.ckpt',b'gpt'),('zh/s2.pth',b'sovits'),(path,b'RIFFa')])
        cases=[('extra member',None,[*FILES.items(),('zh/extra.bin',b'x')],'invalid_pack'),
               ('parent path',*escape('../x.wav'),'invalid_pack'),
               ('absolute path',*escape('/tmp/x.wav'),'invalid_pack'),
               ('drive path',*escape('C:/x.wav'),'invalid_pack'),
               ('repeated reference id',changed(lambda zh:zh['references'].append({'id':'a','file':'zh/ref/b.wav','text':'参考','duration_s':1.})),[*FILES.items(),('zh/ref/b.wav',b'RIFFb')],'invalid_pack'),
               ('symlink member',None,{**FILES,'zh/ref/a.wav':'/etc/passwd'}.items(),'invalid_pack'),
               ('base file missing',{**voice_json(),'base':{voice_packs.TURBO:'0'*64,'gsv-v5-pretrained/s2Gv5dev.pth':'0'*64}},FILES.items(),'base_mismatch')]
        for label,pack,members,code in cases:
            with self.subTest(label),self.assertRaises(voice_packs.PackError) as caught:
                write_tar(self.body,pack or voice_json(),members)
                voice_packs.install(self.root,'si',self.body,self.pre)
            self.assertEqual(caught.exception.code,code,caught.exception.detail)
            self.assertEqual(list((self.root/'voices/.incoming').iterdir()),[]);self.assertFalse((self.root/'voices/si').exists())

class RegistryTest(unittest.TestCase):
    def setUp(self):self.root=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
    def test_a_broken_pack_leaves_the_other_voices_in_the_registry(self):
        write_voice(self.root/'voices/si');write_voice(self.root/'voices/pe','pe')
        (self.root/'voices/pe/voice.json').write_text('{',encoding='utf-8')
        with mock.patch('sys.stderr',io.StringIO()):self.assertEqual(sorted(voice_packs.installed(self.root)),['si:zh','si:zh@dev'])
        broken=voice_json('pe');del broken['languages']['zh']['default_reference_id']
        (self.root/'voices/pe/voice.json').write_text(json.dumps(broken),encoding='utf-8')
        with mock.patch('sys.stderr',io.StringIO()):self.assertEqual(sorted(voice_packs.installed(self.root)),['si:zh','si:zh@dev'])
    def test_a_failed_publish_puts_the_installed_voice_back(self):
        write_voice(self.root/'voices/si')
        with self.assertRaises(FileNotFoundError):voice_packs.replace(self.root,'si',self.root/'voices/.incoming/missing')
        self.assertEqual(sorted(voice_packs.installed(self.root)),['si:zh','si:zh@dev'])

if __name__=='__main__':unittest.main()
