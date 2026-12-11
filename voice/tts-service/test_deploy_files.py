"""Deployment checks without importing the TTS runtime or torch."""
import ast,json,os,pathlib,re,subprocess,sys,tempfile,unittest

HERE=pathlib.Path(__file__).resolve().parent

class DeployFilesTest(unittest.TestCase):
    def test_deploy_rejects_root_before_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=pathlib.Path(tmp)
            for name,body in [('id','echo 0'),('docker','exit 0')]:
                stub=path/name
                stub.write_text('#!/bin/sh\n'+body+'\n')
                stub.chmod(0o755)
            run=subprocess.run(['bash',str(HERE/'deploy/deploy.sh'),'--root',str(path/'data'),'--port','9888'],
                               env={**os.environ,'PATH':tmp+':'+os.environ['PATH']},capture_output=True,text=True)
            self.assertNotEqual(run.returncode,0)
            self.assertFalse((path/'data').exists())

    def test_plain_voice_never_imports_the_optional_lexicon(self):
        import contextlib,runpy
        from unittest import mock
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp)
            voice=root/'voices/plain'
            (voice/'zh').mkdir(parents=True)
            (voice/'zh/s1.ckpt').write_bytes(b'gpt')
            (voice/'zh/s2.pth').write_bytes(b'sovits')
            files={'s1':{'file':'zh/s1.ckpt','sha256':'a'},'s2':{'file':'zh/s2.pth','sha256':'b'}}
            reference={'id':'r','file':'zh/r.wav','sha256':'c','text':'参考'}
            (voice/'voice.json').write_text(json.dumps({'voice_id':'plain','version':'1','base':{},'languages':{'zh':{**files,'references':[reference],'default_reference_id':'r'}}}))
            modules={name:mock.MagicMock() for name in ('torch','numpy','soundfile','TTS_infer_pack.TTS','text','segment_meta','yaml')}
            modules['TTS_infer_pack.TTS'].TTS.return_value.configs.sampling_rate=48000
            modules['yaml'].safe_dump=json.dumps
            with contextlib.chdir(root),mock.patch.dict(os.environ,AAC_VOICE_ROOT=tmp,AAC_GPT_SOVITS=tmp), \
                    mock.patch.object(sys,'path',sys.path.copy()),mock.patch.dict(sys.modules,{**modules,'frontend_lexicon':None}):
                sys.modules.pop('gsv_shared',None)  # it reads the two paths when first imported
                runtime=runpy.run_path(str(HERE/'tts_runtime.py'))['Runtime'](voice,'zh')
            self.assertIsNone(runtime.identity['frontend_lexicon_sha256'])
            self.assertTrue((root/'output/plain/runtime-zh-v5dev.yaml').is_file())

    def test_deploy_creates_every_mount_point_inside_a_read_only_mount(self):
        mounts=[]
        for block in (HERE/'deploy/compose.yaml').read_text(encoding='utf-8').split('- type: bind')[1:]:
            fields=dict(re.findall(r'^\s+(source|target|read_only): (.+)$',block,re.M))
            mounts.append((fields['source'].replace('${AAC_TTS_ROOT:?Run deploy.sh}','$root'),fields['target'],fields.get('read_only')=='true'))
        deploy=(HERE/'deploy/deploy.sh').read_text(encoding='utf-8')
        created=set(re.findall(r'"([^"]+)"',next(line for line in deploy.splitlines() if line.startswith('mkdir '))))
        needed={source+target[len(outer):] for source,outer,read_only in mounts if read_only
                for _,target,_ in mounts if target.startswith(outer+'/')}
        self.assertEqual(sorted(needed-created),[])  # docker cannot create them in a read-only mount

    def test_image_and_windows_install_copy_every_local_module_the_server_imports(self):
        dockerfile=(HERE/'deploy/Dockerfile').read_text();install=(HERE/'deploy/windows/install.ps1').read_text()
        seen,todo=set(),['serve_tts']
        while todo:
            name=todo.pop()
            if name in seen or not (HERE/(name+'.py')).is_file():continue
            seen.add(name)
            for node in ast.walk(ast.parse((HERE/(name+'.py')).read_text())):
                if isinstance(node,ast.ImportFrom) and node.module:todo.append(node.module.split('.')[0])
                elif isinstance(node,ast.Import):todo+=[alias.name.split('.')[0] for alias in node.names]
        self.assertEqual([name for name in sorted(seen) if f'voice/tts-service/{name}.py' not in dockerfile],[])
        self.assertEqual([name for name in sorted(seen) if f"'{name}.py'" not in install],[])

    def test_windows_lock_pins_the_linux_lock_versions(self):
        def pins(name):
            return dict(line.split(' ')[0].split('==') for line in (HERE/name).read_text().splitlines() if line[:1].isalnum())
        linux,windows=pins('requirements-tts.lock'),pins('requirements-tts-windows.lock')
        self.assertEqual({k:(v,windows[k]) for k,v in linux.items() if k in windows and v!=windows[k]},{})

    def test_gsv_shared_imports_only_the_standard_library(self):
        tree=ast.parse((HERE/'gsv_shared.py').read_text())
        names={alias.name.split('.')[0] for node in ast.walk(tree) if isinstance(node,ast.Import) for alias in node.names}
        names|={node.module.split('.')[0] for node in ast.walk(tree) if isinstance(node,ast.ImportFrom)}
        self.assertLessEqual(names,sys.stdlib_module_names)  # mfa_worker.py imports it under the MFA env python

if __name__=='__main__':unittest.main()
