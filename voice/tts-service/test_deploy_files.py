"""Deployment checks without importing the TTS runtime or torch."""
import argparse,ast,json,os,pathlib,re,shlex,shutil,subprocess,sys,tempfile,unittest

HERE=pathlib.Path(__file__).resolve().parent

class DeployFilesTest(unittest.TestCase):
    def test_deploy_files_have_no_machine_paths(self):
        deploy=HERE/'deploy'
        for name in ('Dockerfile','compose.yaml','deploy.sh'):
            self.assertTrue((deploy/name).is_file(),f'Missing deploy/{name}')
        for path in sorted(deploy.rglob('*')):
            if path.is_file():
                with self.subTest(path=path.relative_to(deploy)):
                    text=path.read_text()
                    for prefix in ('/mnt/data','/home/'):
                        self.assertNotIn(prefix,text)

    def test_the_service_serves_only_health_the_c2_speech_stream_reference_clips_and_voice_packs(self):
        tree=ast.parse((HERE/'serve_tts.py').read_text())
        routes={(d.func.attr,d.args[0].value) for f in ast.walk(tree) if isinstance(f,(ast.FunctionDef,ast.AsyncFunctionDef))
                for d in f.decorator_list if isinstance(d,ast.Call) and isinstance(d.func,ast.Attribute)
                and isinstance(d.func.value,ast.Name) and d.func.value.id=='app'}
        self.assertEqual(routes,{('get','/health'),('post','/speech_stream'),('get','/references'),('get','/reference_audio'),('get','/voices'),('put','/voices/{voice_id}')})

    def test_cuda_image_uses_a_registry_digest(self):
        image=(HERE/'deploy/Dockerfile').read_text().splitlines()[0]
        self.assertRegex(image,r'^FROM nvidia/cuda:12\.8\.0-cudnn-devel-ubuntu22\.04@sha256:[0-9a-f]{64}$')

    def test_apt_uses_only_a_dated_ubuntu_snapshot(self):
        dockerfile=(HERE/'deploy/Dockerfile').read_text()
        self.assertRegex(dockerfile,r'https://snapshot\.ubuntu\.com/ubuntu/\d{8}T\d{6}Z/')
        self.assertIn('/etc/apt/sources.list.d/',dockerfile)

    @unittest.skipUnless(shutil.which('docker-compose'),'Docker Compose executable required')
    def test_compose_renders_the_deployment_user_and_mount_modes(self):
        with tempfile.TemporaryDirectory() as root:
            env=dict(os.environ,DOCKER_CONFIG=root,AAC_TTS_ROOT=root,AAC_TTS_UID='1001',AAC_TTS_GID='1002',
                     AAC_TTS_BIND='127.0.0.1',AAC_TTS_PORT='9888',AAC_TTS_REMOTE='0')
            run=subprocess.run(['docker-compose','-f',str(HERE/'deploy/compose.yaml'),'config','--format','json'],
                               env=env,capture_output=True,text=True)
            self.assertEqual(run.returncode,0,run.stderr)
            service=json.loads(run.stdout)['services']['tts']
            self.assertEqual(service['user'],'1001:1002')
            mounts={v['source']:(v['target'],v.get('read_only',False)) for v in service['volumes']}
            self.assertEqual(mounts,{root+'/weights':('/srv/tts',True),root+'/state':('/srv/tts/state',True),
                                     root+'/voices':('/srv/tts/voices',False),root+'/output':('/srv/tts/output',False)})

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

    def test_image_installs_python_packages_only_from_the_hash_lock(self):
        installs=[line for line in (HERE/'deploy/Dockerfile').read_text().splitlines() if 'pip install' in line]
        self.assertEqual(len(installs),1,installs)
        self.assertIn('--require-hashes',installs[0])
        self.assertIn('-r /tmp/requirements-tts.lock',installs[0])
        pins=[line for line in (HERE/'requirements-tts.lock').read_text().splitlines() if line[:1].isalnum()]
        self.assertIn('torch==2.8.0+cu128 \\',pins)
        self.assertTrue(all('==' in line for line in pins))

    def test_mfa_lock_is_a_single_explicit_conda_spec(self):
        lines=[line for line in (HERE/'requirements-mfa.lock').read_text().splitlines() if line and not line.startswith('#')]
        self.assertEqual(lines.pop(0),'@EXPLICIT')
        for artifact in lines:
            self.assertRegex(artifact,r'^https://[^ ]+\.(?:conda|tar\.bz2)#[0-9a-f]{32}$')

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

    def test_documented_token_commands_include_both_destinations(self):
        import contextlib
        import io
        import runpy
        from unittest import mock

        root = HERE.parents[1]
        agentd = root/'agent/agentd'
        cli = agentd/'tools/tts_token.py'
        with (tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules),
              mock.patch.object(sys, 'path', [str(agentd), *sys.path])):
            from infra import secrets

            scratch = pathlib.Path(tmp)
            ssh = scratch/'ssh'
            ssh_call = scratch/'ssh-call'
            token_file = scratch/'tts-token'
            ref_file = scratch/'tts-token.ref'
            ssh.write_text('#!/bin/sh\nIFS= read -r token || exit 1\n'
                           'printf "%s\\n" "$@" "$token" > "$AAC_TEST_SSH_CALL"\n', encoding='utf-8')
            ssh.chmod(0o755)
            env = {'PATH': tmp, 'AAC_TTS_TOKEN_FILE': str(token_file), 'AAC_TEST_SSH_CALL': str(ssh_call)}
            store = secrets.MemorySecrets()
            unexpected_store = AssertionError('documentation command requested the system credential store')
            with (mock.patch.dict(os.environ, env, clear=True),
                  mock.patch.object(secrets, 'system_store', side_effect=unexpected_store)):
                main = runpy.run_path(str(cli))['main']
                for name in ('docs/architecture/agentd.md', 'docs/architecture/agentd.en.md'):
                    commands = re.findall(r'`[^`\n]*tts_token\.py ((?:push|rotate)[^`\n]*)`',
                                          (root/name).read_text(encoding='utf-8'))
                    self.assertTrue(commands, name)
                    for command in commands:
                        documented_action, *args = shlex.split(command)
                        # The published push example also supplies the destination for a rotation.
                        for action in dict.fromkeys((documented_action, 'rotate')):
                            with self.subTest(doc=name, command=command, action=action):
                                previous_ref = ref_file.read_text(encoding='utf-8').strip() if ref_file.exists() else None
                                ssh_call.unlink(missing_ok=True)
                                with (mock.patch.object(sys, 'argv', [str(cli), action, *args]),
                                      contextlib.redirect_stdout(io.StringIO())):
                                    main(secret_store=store)
                                host = args[args.index('--ssh') + 1]
                                remote = args[args.index('--remote') + 1]
                                ref = ref_file.read_text(encoding='utf-8').strip()
                                self.assertRegex(ref, r'^[0-9a-f]{32}$')
                                self.assertFalse(token_file.exists())
                                actual_host, script, sent_token = ssh_call.read_text(encoding='utf-8').splitlines()
                                self.assertEqual(actual_host, host)
                                self.assertTrue(script.endswith(' ' + shlex.quote(remote)), script)
                                self.assertTrue(sent_token)
                                self.assertEqual(store.get('tts-' + ref), sent_token.encode())
                                if previous_ref and action == 'rotate':
                                    self.assertNotEqual(ref, previous_ref)
                                    self.assertIsNone(store.get('tts-' + previous_ref))
        self.assertFalse(scratch.exists())

    def test_listen_address_argument(self):
        tree=ast.parse((HERE/'serve_tts.py').read_text())
        parser=next((node for node in tree.body if isinstance(node,ast.FunctionDef) and node.name=='parse_args'),None)
        self.assertIsNotNone(parser,'serve_tts.py needs a listen-address argument parser')
        namespace={'argparse':argparse}
        exec(compile(ast.Module([parser],[]),'serve_tts.py','exec'),namespace)
        parse_args=namespace['parse_args']
        defaults=parse_args([])
        self.assertEqual(defaults.listen_address,'127.0.0.1')
        self.assertEqual(defaults.port,9888)
        configured=parse_args(['9988','--listen-address','0.0.0.0'])
        self.assertEqual(configured.listen_address,'0.0.0.0')
        self.assertEqual(configured.port,9988)

    def test_container_paths_and_bind_address_port(self):
        compose=(HERE/'deploy/compose.yaml').read_text()
        self.assertIn('"${AAC_TTS_BIND:?Run deploy.sh}:${AAC_TTS_PORT',compose)
        self.assertIn('\nbind=127.0.0.1\n',(HERE/'deploy/deploy.sh').read_text())
        shared=(HERE/'gsv_shared.py').read_text()
        for name in ('AAC_VOICE_ROOT','AAC_GPT_SOVITS'):
            self.assertIn(name,shared)
            self.assertIn(name+':',compose)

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
