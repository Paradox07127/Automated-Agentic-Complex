"""voice_packs.install and serve_tts's voice pack routes; run: python3 -m unittest test_voice_packs (no torch, FastAPI or GPU needed)."""
import asyncio,hashlib,io,json,os,pathlib,shutil,sys,tarfile,tempfile,threading,unittest,uuid
from unittest import mock
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE)]
import voice_packs

TURBO_BYTES=b'turbo'
FILES={'zh/s1.ckpt':b'gpt','zh/s2.pth':b'sovits','zh/ref/a.wav':b'RIFFa'}
def sha(data):return hashlib.sha256(data).hexdigest()
def item(name,data):return {'file':name,'sha256':sha(data),'bytes':len(data)}
def voice_json(voice_id='si',version='1',files=FILES):
    return {'schema':voice_packs.SCHEMA,'voice_id':voice_id,'version':version,'gpt_sovits_commit':'1b47ca07','base':{voice_packs.TURBO:sha(TURBO_BYTES)},
            'languages':{'zh':{'s1':item('zh/s1.ckpt',files['zh/s1.ckpt']),'s2':item('zh/s2.pth',files['zh/s2.pth']),'game_lexicon':True,
                'references':[{'id':'a',**item('zh/ref/a.wav',files['zh/ref/a.wav']),'text':'参考','duration_s':4.2}],'default_reference_id':'a',
                'profiles':{'':{'variant':'v5turbo','postprocess':'fix','inference_parameters':{'temperature':.7,'top_k':5,'text_split_method':'cut3','sample_steps':4,'cfg_rate':0}},
                            'dev':{'variant':'v5dev','postprocess':None,'inference_parameters':{}}}}}}
def write_tar(path,pack,members):
    """voice.json (unless pack is None), then members: (name, bytes) a regular file, (name, str) a symlink to str."""
    with tarfile.open(path,'w',format=tarfile.PAX_FORMAT) as tar:
        for name,data in ([('voice.json',json.dumps(pack).encode())] if pack is not None else [])+list(members):
            info=tarfile.TarInfo(name)
            if isinstance(data,bytes):info.size=len(data);tar.addfile(info,io.BytesIO(data))
            else:info.type=tarfile.SYMTYPE;info.linkname=data;tar.addfile(info)
def pack_bytes(pack,files=FILES):
    with tempfile.TemporaryDirectory() as tmp:
        path=pathlib.Path(tmp)/'p.tar';write_tar(path,pack,files.items());return path.read_bytes()
def write_voice(path,pack=None,files=FILES):
    """An installed voice directory without going through install."""
    pack=pack or voice_json();path.mkdir(parents=True);(path/'voice.json').write_text(json.dumps(pack))
    for name,data in files.items():(path/name).parent.mkdir(parents=True,exist_ok=True);(path/name).write_bytes(data)
def write_pretrained(root,data=TURBO_BYTES):
    path=root/'pre'/voice_packs.TURBO;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(data);return root/'pre'

SERVE_NAMES={'Request','SpeechRequest','registry','find_entry','reference_bank','resolve','residency_key','engine_key','load_entry','gpu','parameters','postprocess_mode','references','reference_audio',
             'MIB','UPLOAD_MAX','PACK_STATUS','uploading','evict','swap','voices','install_voice'}
def serve_namespace(test,root,pretrained):
    """serve_tts's registry, residency and voice routes, taken from the source because serve_tts needs FastAPI and a token file to import.
    Its Runtime stub records each runtime in namespace['built']."""
    import ast,contextlib,pydantic
    from model_residency import GpuAdmission,ModelResidency
    def name(node):
        if isinstance(node,(ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)):return node.name
        if isinstance(node,ast.Assign) and isinstance(node.targets[0],ast.Name):return node.targets[0].id
    path=HERE/'serve_tts.py';nodes=[n for n in ast.parse(path.read_text()).body if name(n) in SERVE_NAMES]
    test.assertEqual({name(n) for n in nodes},SERVE_NAMES)
    class HTTPException(Exception):
        def __init__(self,status_code,detail):super().__init__(detail);self.status_code=status_code
    class App:
        def get(self,path):return lambda f:f
        put=get
    built=[]
    class Runtime:
        def __init__(self,voice,lang,variant='v5dev',game_lexicon=False):self.key=(voice.name,lang,variant,game_lexicon);self.closed=False;self.switched=[];built.append(self)
        def switch(self,voice,lang):self.switched.append((voice.name,lang))
        def close(self):self.closed=True
    residency=ModelResidency(GpuAdmission(lambda:1<<40),lambda:None)
    ns={'BaseModel':pydantic.BaseModel,'Field':pydantic.Field,'field_validator':pydantic.field_validator,'HTTPException':HTTPException,'Path':lambda pattern:None,'HttpRequest':object,
        'Response':lambda content,status_code=200,media_type=None:(status_code,media_type,content),'JSONResponse':lambda content,status_code=200:(status_code,content),
        'app':App(),'ROOT':root,'PRETRAINED':pretrained,'json':json,'pathlib':pathlib,'shutil':shutil,'uuid':uuid,'threading':threading,'contextlib':contextlib,'anyio':__import__('anyio'),
        'gc':mock.Mock(),'lock':threading.Lock(),'Runtime':Runtime,'built':built,'loaded':None,'loaded_key':None,'remember':lambda key:None,'GpuBudgetUnavailable':RuntimeError,'LexiconInstalled':RuntimeError,
        'residency':residency,'resident':residency.models,'voice_packs':voice_packs}
    exec(compile(ast.Module(nodes,[]),str(path),'exec'),ns)
    return ns

class InstallTest(unittest.TestCase):
    def setUp(self):
        self.root=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()));self.pre=write_pretrained(self.root);self.body=self.root/'body.tar'
    def install(self,pack=None,members=FILES.items(),voice_id='si'):
        write_tar(self.body,voice_json() if pack is None else pack,members)
        return voice_packs.install(self.root,voice_id,self.body,self.pre)
    def assertNothingLeft(self):
        self.assertEqual(list((self.root/'voices/.incoming').iterdir()),[]);self.assertFalse((self.root/'voices/si').exists())
    def test_a_good_pack_installs_as_registry_entries(self):
        voice_packs.replace(self.root,'si',self.install())
        self.assertEqual(sorted(p.name for p in (self.root/'voices').iterdir()),['.base-sha256.json','.incoming','si']);self.assertEqual(list((self.root/'voices/.incoming').iterdir()),[])
        entries=voice_packs.installed(self.root)
        self.assertEqual(entries,{'si:zh':{'variant':'v5turbo','postprocess':'fix','inference_parameters':{'temperature':.7,'top_k':5,'text_split_method':'cut3','sample_steps':4,'cfg_rate':0},'game_lexicon':True,'default_reference_id':'a','version':'1'},
                                  'si:zh@dev':{'variant':'v5dev','postprocess':None,'inference_parameters':{},'game_lexicon':True,'default_reference_id':'a','version':'1'}})
        dev=entries['si:zh@dev'];self.assertEqual((dev.voice_id,dev.lang,dev.dir),('si','zh',self.root/'voices/si'))
        self.assertEqual((dev.dir/dev.references[0]['file']).read_bytes(),b'RIFFa')
        self.assertEqual({p.relative_to(dev.dir).as_posix() for p in dev.dir.rglob('*') if p.is_file()},{'voice.json',*FILES})
    def test_bad_packs_fail_with_their_code_and_leave_nothing(self):
        def changed(edit):
            pack=voice_json();edit(pack['languages']['zh']);return pack
        no_s2={k:v for k,v in FILES.items() if k!='zh/s2.pth'}
        escape=lambda path:(changed(lambda zh:zh['references'][0].update(file=path)),[('zh/s1.ckpt',b'gpt'),('zh/s2.pth',b'sovits'),(path,b'RIFFa')])
        cases=[('extra member',None,[*FILES.items(),('zh/extra.bin',b'x')],'invalid_pack'),
               ('missing member',None,list(FILES.items())[:-1],'invalid_pack'),
               ('sha256',None,{**FILES,'zh/s1.ckpt':b'GPT'}.items(),'invalid_pack'),
               ('bytes',None,{**FILES,'zh/s1.ckpt':b'gpt!'}.items(),'invalid_pack'),
               ('parent path',*escape('../x.wav'),'invalid_pack'),
               ('absolute path',*escape('/tmp/x.wav'),'invalid_pack'),
               ('symlink member',None,{**FILES,'zh/ref/a.wav':'/etc/passwd'}.items(),'invalid_pack'),
               ('v5dev without s2',changed(lambda zh:zh.pop('s2')),no_s2.items(),'invalid_pack'),
               ('default reference',changed(lambda zh:zh.update(default_reference_id='b')),FILES.items(),'invalid_pack'),
               ('unknown parameter',changed(lambda zh:zh['profiles']['dev']['inference_parameters'].update(seed=1)),FILES.items(),'invalid_pack'),
               ('voice.json not first',False,[*FILES.items(),('voice.json',json.dumps(voice_json()).encode())],'invalid_pack'),
               ('base file missing',{**voice_json(),'base':{voice_packs.TURBO:sha(TURBO_BYTES),'gsv-v5-pretrained/s2Gv5dev.pth':sha(b'x')}},FILES.items(),'base_mismatch')]
        for label,pack,members,code in cases:
            with self.subTest(label),self.assertRaises(voice_packs.PackError) as caught:
                if pack is False:write_tar(self.body,None,members);voice_packs.install(self.root,'si',self.body,self.pre)
                else:self.install(pack,members)
            self.assertEqual(caught.exception.code,code,caught.exception.detail);self.assertNothingLeft()
        self.body.write_bytes(b'not a tar')
        with self.assertRaises(voice_packs.PackError) as caught:voice_packs.install(self.root,'si',self.body,self.pre)
        self.assertEqual(caught.exception.code,'invalid_pack');self.assertNothingLeft()
        with self.assertRaises(voice_packs.PackError) as caught:self.install(voice_id='pe')
        self.assertEqual(caught.exception.code,'voice_id_mismatch');self.assertNothingLeft()
        write_pretrained(self.root,b'other')
        with self.assertRaises(voice_packs.PackError) as caught:self.install()
        self.assertEqual((caught.exception.code,caught.exception.detail),('base_mismatch',voice_packs.TURBO));self.assertNothingLeft()
    def test_base_sha256_is_cached_by_path_size_and_mtime(self):
        shutil.rmtree(self.install());cache_path=self.root/'voices/.base-sha256.json';cache=json.loads(cache_path.read_text())
        key,=cache;self.assertTrue(key.startswith(str(self.pre/voice_packs.TURBO)+':'));self.assertEqual(cache[key],sha(TURBO_BYTES))
        cache_path.write_text(json.dumps({key:'0'*64}))
        with self.assertRaises(voice_packs.PackError):self.install()
        info=(self.pre/voice_packs.TURBO).stat();os.utime(self.pre/voice_packs.TURBO,ns=(info.st_atime_ns,info.st_mtime_ns+10**9))
        shutil.rmtree(self.install())

class Upload:
    def __init__(self,body,length=None):self.body=body;self.headers={} if length is False else {'content-length':str(len(body) if length is None else length)}
    async def stream(self):
        for i in range(0,len(self.body),4096):yield self.body[i:i+4096]

class VoiceRoutesTest(unittest.TestCase):
    def setUp(self):
        self.root=pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()));self.ns=serve_namespace(self,self.root,write_pretrained(self.root))
    def put(self,body,voice_id='si',length=None):return asyncio.run(self.ns['install_voice'](Upload(body,length),voice_id))
    def test_put_installs_and_a_new_version_replaces_the_old_and_evicts_its_models(self):
        voices=self.root/'voices'
        self.assertEqual(self.put(pack_bytes(voice_json())),{'voice_id':'si','version':'1','languages':{'zh':{'profiles':['','dev']}},'bytes':voice_packs.size(voices/'si')})
        self.put(pack_bytes(voice_json('pe')),'pe')
        registry=self.ns['registry']()
        for key in ('pe:zh','si:zh','si:zh@dev'):self.ns['load_entry'](registry[key])
        # pe and si are both v5turbo with the game lexicon: one runtime, switched to si.
        turbo,dev=self.ns['built'];self.assertEqual(turbo.key,('pe','zh','v5turbo',True));self.assertEqual(turbo.switched,[('si','zh')])
        v2={**FILES,'zh/s1.ckpt':b'gpt-v2'}
        self.assertEqual(self.put(pack_bytes(voice_json(version='2',files=v2),v2))['version'],'2')
        # The dev runtime is si's own and closes; the shared runtime stays and switches to the new si at its next use.
        self.assertEqual([dev.closed,turbo.closed],[True,False]);self.assertEqual(list(self.ns['resident']),[('v5turbo',True)])
        self.assertIsNone(self.ns['loaded_key']);self.assertIsNone(turbo.bound)
        self.ns['load_entry'](self.ns['registry']()['si:zh']);self.assertEqual(turbo.switched,[('si','zh'),('si','zh')])
        self.assertEqual(sorted(p.name for p in voices.iterdir()),['.base-sha256.json','.incoming','pe','si']);self.assertEqual(list((voices/'.incoming').iterdir()),[])
        self.assertEqual((voices/'si/zh/s1.ckpt').read_bytes(),b'gpt-v2');self.assertEqual(self.ns['registry']()['si:zh']['version'],'2')
        self.assertEqual(self.ns['voices'](),{'voices':[{'voice_id':'pe','version':'1','languages':['zh'],'bytes':voice_packs.size(voices/'pe')},
                                                        {'voice_id':'si','version':'2','languages':['zh'],'bytes':voice_packs.size(voices/'si')}]})
    def test_a_switch_that_fails_midway_switches_again_for_the_previous_voice(self):
        self.put(pack_bytes(voice_json()));self.put(pack_bytes(voice_json('pe')),'pe')
        registry=self.ns['registry']();self.ns['load_entry'](registry['pe:zh']);turbo,=self.ns['built']
        def fail(voice,lang):turbo.switched.append((voice.name,lang));raise OSError('weights half loaded')
        with mock.patch.object(turbo,'switch',fail),self.assertRaises(OSError):self.ns['load_entry'](registry['si:zh'])
        self.ns['load_entry'](registry['pe:zh']);self.assertEqual(turbo.switched,[('si','zh'),('pe','zh')])
    def test_put_refusals(self):
        body=pack_bytes(voice_json());incoming=self.root/'voices/.incoming'
        self.assertEqual(self.put(body,length=False),(411,{'error':'length_required'}))
        self.assertEqual(self.put(body,length=(4<<30)+1),(413,{'error':'too_large'}))
        with mock.patch.object(shutil,'disk_usage',return_value=shutil._ntuple_diskusage(1<<40,1<<40,256<<20)):
            self.assertEqual(self.put(body),(507,{'error':'disk_full'}))
        status,error=self.put(body,'pe');self.assertEqual((status,error['error']),(400,'voice_id_mismatch'))
        status,error=self.put(b'x'*512);self.assertEqual((status,error['error']),(400,'invalid_pack'))
        self.assertEqual(list(incoming.iterdir()),[]);self.assertEqual(sorted(p.name for p in (self.root/'voices').iterdir()),['.incoming'])
        with self.ns['uploading']:self.assertEqual(self.put(body),(503,None,'Busy'))
        self.assertEqual(self.put(body)['version'],'1')
    def test_a_body_longer_than_its_content_length_is_refused(self):
        body=pack_bytes(voice_json())
        self.assertEqual(self.put(body,length=len(body)-1),(413,{'error':'too_large'}))
        self.assertEqual(list((self.root/'voices/.incoming').iterdir()),[]);self.assertFalse((self.root/'voices/si').exists())

if __name__=='__main__':unittest.main()
