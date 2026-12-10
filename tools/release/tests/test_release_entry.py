import argparse
import datetime
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import gate_receipt
import harness_runtime
import local_paths
import notarize
import package_windows
import publish_github
import release
from release import release_guard,source_state,sources_moved
from source_fingerprint import shipping_path
from character_library import container


class CanonicalReleaseTests(unittest.TestCase):
    def test_release_refuses_to_ship_without_ui_art(self):
        script=Path(__file__).resolve().parents[1]/'release.py'
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);profile=root/'app/packaging/release.json'
            profile.parent.mkdir(parents=True);profile.write_text('{"schema":"endfield-release-config/v1","ui_art":".local/output/ui-art-20261031/art"}')
            code='import runpy,sys;from pathlib import Path;runpy.run_path(sys.argv[1])["build"](None,root=Path(sys.argv[2]))'
            result=subprocess.run([sys.executable,'-I','-c',code,str(script),str(root)],capture_output=True,text=True)
            self.assertNotEqual(result.returncode,0)
            self.assertIn('UI art missing: '+str(root/'.local/output/ui-art-20261031/art'),result.stderr)
    def test_release_refuses_to_ship_without_app_icon(self):
        script=Path(__file__).resolve().parents[1]/'release.py'
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);profile=root/'app/packaging/release.json'
            profile.parent.mkdir(parents=True);profile.write_text('{"schema":"endfield-release-config/v1","ui_art":".local/output/ui-art-20261031b/art"}')
            art=root/'.local/output/ui-art-20261031b/art';art.mkdir(parents=True);(art/'art-manifest.json').write_text('{}')
            code='import runpy,sys;from pathlib import Path;runpy.run_path(sys.argv[1])["build"](None,root=Path(sys.argv[2]))'
            result=subprocess.run([sys.executable,'-I','-c',code,str(script),str(root)],capture_output=True,text=True)
            self.assertNotEqual(result.returncode,0)
            self.assertIn('App icon missing: '+str(art/'brand/AppIcon.icns'),result.stderr)
    def test_default_profile_is_the_local_one_when_the_checkout_has_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);public=root/'app/packaging/release.json';local=root/'private/release/release.json'
            for path in (public,local):path.parent.mkdir(parents=True)
            public.write_text('{}')
            self.assertEqual(release.default_profile(root),public)
            local.write_text('{}')
            self.assertEqual(release.default_profile(root),local)
        script=Path(__file__).resolve().parents[1]/'release.py'
        for extra,expected in [([],release.default_profile()),(['--profile','app/packaging/release.json'],Path('app/packaging/release.json').resolve())]:
            result=subprocess.run([sys.executable,'-I',str(script),'--print-profile',*extra],capture_output=True,text=True)
            self.assertEqual((result.returncode,result.stdout),(0,str(expected)+'\n'),result.stderr)

    def test_the_release_profile_variable_names_the_profile_of_every_checkout(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'checkout';root.mkdir();self.repo(root);electron=Path(tmp)/'electron.json'
            local=root/'private/release/release.json';local.parent.mkdir(parents=True);local.write_text('{}')
            electron.write_text('{}')
            with mock.patch.dict('os.environ',{'AAC_RELEASE_PROFILE':str(electron)}):
                self.assertEqual(release.default_profile(root),electron)
            script=Path(__file__).resolve().parents[1]/'release.py'
            result=subprocess.run([sys.executable,'-I',str(script),'--print-profile'],capture_output=True,text=True,env=dict(os.environ,AAC_RELEASE_PROFILE=str(electron)))
            self.assertEqual((result.returncode,result.stdout),(0,str(electron)+'\n'),result.stderr)

    def test_a_profile_the_fingerprint_does_not_use_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            doc=json.loads((root/'app/packaging/release.json').read_text());doc.update(app_version='9.9.9')
            profile=root/'electron.json';profile.write_text(json.dumps(doc))
            with self.assertRaisesRegex(ValueError,'set AAC_RELEASE_PROFILE='+re.escape(str(profile))+'$'):
                self.build(root,self.args(profile=profile))
            with mock.patch.dict('os.environ',{'AAC_RELEASE_PROFILE':str(profile)}),self.assertRaisesRegex(AssertionError,'before the gate receipt'):
                gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
                self.build(root,self.args(profile=profile))

    def test_staging_imports_guard_in_isolated_python_used_by_release_entry(self):
        script=Path(__file__).resolve().parents[1]/'package_app.py'
        subprocess.run([sys.executable,'-I','-c','import runpy,sys;runpy.run_path(sys.argv[1])',str(script)],check=True,capture_output=True)

    def test_same_shell_profile_cannot_release_other_gated_content(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release'
            gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
            doc=json.loads((root/'app/packaging/release.json').read_text());doc['ui_art']=None
            profile=root/'public.json';profile.write_text(json.dumps(doc))
            with self.assertRaisesRegex(ValueError,'AAC_RELEASE_PROFILE'):
                self.build(root,self.args(profile=profile,output=output),run=self.packaging(output,'PASS'))

    def repo(self,root):
        self.git(root,'init','-b','main');self.git(root,'config','user.name','Fixture');self.git(root,'config','user.email','fixture@example.invalid')
        path=root/'app/electron/src/main/index.ts';path.parent.mkdir(parents=True);path.write_text('initial')
        self.git(root,'add','.');self.git(root,'commit','-m','fixture');return path
    def git(self,root,*args):return subprocess.check_output(['git','-C',str(root),*args],stderr=subprocess.DEVNULL,text=True)
    def test_dirty_shipping_refused_but_unrelated_research_does_not_block(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=self.repo(root);(root/'research.md').write_text('unrelated')
            self.assertTrue(release_guard(root)['shipping_sources_clean'])
            source.write_text('changed')
            with self.assertRaisesRegex(ValueError,'Uncommitted'):release_guard(root)
            self.assertFalse(source_state(root)['shipping_sources_clean'])
    def test_web_sources_ship_but_web_build_products_do_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.repo(root)
            for generated in ['web/node_modules/vite/index.js','web/dist/main.html','web/test-results/a.png',
                    'web/.shots/webkit/a.png','web/playwright-report/index.html']:
                path=root/generated;path.parent.mkdir(parents=True,exist_ok=True);path.write_text('generated')
            self.assertTrue(release_guard(root)['shipping_sources_clean'])
            source=root/'web/src/main.tsx';source.parent.mkdir(parents=True);source.write_text('new')
            with self.assertRaisesRegex(ValueError,'Uncommitted.*web/src/main.tsx'):release_guard(root)
    def test_unmerged_feature_head_cannot_be_released(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=self.repo(root);self.git(root,'switch','-c','codex/feature');source.write_text('feature');self.git(root,'add','.');self.git(root,'commit','-m','feature')
            with self.assertRaisesRegex(ValueError,'not on main'):release_guard(root)
    def test_a_head_main_has_moved_past_can_be_released(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=self.repo(root);source.write_text('later');self.git(root,'commit','-qam','later');self.git(root,'switch','-q','--detach','HEAD~1')
            state=release_guard(root)
            self.assertNotEqual(state['head'],state['main'])
    def test_build_survives_main_moving_but_not_its_own_head_or_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=self.repo(root);self.git(root,'switch','-q','--detach')
            before=release_guard(root)
            self.git(root,'switch','-q','main');source.write_text('other session');self.git(root,'commit','-qam','moved');self.git(root,'switch','-q','--detach','HEAD~1')
            self.assertFalse(sources_moved(before,source_state(root)))
            source.write_text('edited mid-build')
            self.assertTrue(sources_moved(before,source_state(root)))
            self.git(root,'checkout','-q','--',str(source));self.git(root,'switch','-q','--detach','main')
            self.assertTrue(sources_moved(before,source_state(root)))
    def release_repo(self,root,renderer=True):
        self.repo(root)
        if renderer:(root/'private/renderer/host').mkdir(parents=True)
        catalog=root/'library/current.json';catalog.parent.mkdir(parents=True);catalog.write_text('{}')
        profile=dict(schema='endfield-release-config/v1',character_catalog='library/current.json',
            ui_art='.local/art',output_root='out')
        for name in [*release.source_fingerprint.RELEASE_TOOLS,'tools/qa/suites.json']:
            path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.touch()
        path=root/'app/packaging/release.json';path.parent.mkdir(parents=True);path.write_text(json.dumps(profile))
        (root/'app/packaging/entitlements').mkdir();(root/'app/packaging/entitlements/main.plist').write_text('main entitlements')
        self.git(root,'add','.');self.git(root,'commit','-m','release fixture')
        art=root/'.local/art';(art/'brand').mkdir(parents=True);(art/'art-manifest.json').write_text('{}');(art/'brand/AppIcon.icns').write_text('icon')
    def receipt(self,root,profile='commit',**fields):
        def sha(*names):
            h=hashlib.sha256()
            for name in names:h.update((root/name).read_bytes())
            return h.hexdigest()
        receipt=gate_receipt.build(profile=profile,result='PASS',partial=False,started_at='2026-11-01T01:00:00Z',
            source=dict(algorithm='endfield-release-source/v1',fingerprint='F'*64,changed_during_run=False),
            suites_sha256=sha('tools/qa/suites.json'),
            runner_sha256=gate_receipt.runner_digest(root))
        receipt.update(fields);return receipt
    def args(self,**fields):
        values=dict(channel='stable',skip_notarization=False,output=None,port=None,build_version='1',check=False,
            harness_runtime=None,python_runtime=Path('/runtime'),gate_receipt=None)
        values.update(fields);return argparse.Namespace(**values)
    def build(self,root,args,run=None):
        runtime=types.ModuleType('harness_runtime')
        runtime.lock_hashes=lambda root:{};runtime.prepare=mock.Mock();runtime.validate_runtime=mock.Mock()
        def no_run(*a,**k):raise AssertionError('subprocess.run before the gate receipt check')
        real_run,real=subprocess.run,subprocess.check_output
        # check_output runs git through subprocess.run, so git passes the patched run.
        def run_or_git(argv,**k):return real_run(argv,**k) if argv[0]=='git' else (run or no_run)(argv,**k)
        def check_output(argv,**k):return real(argv,**k) if argv[0]=='git' else '/bin'
        electron=types.ModuleType('electron_runtime')
        def prepare(cache,root_):
            (run or no_run)(['prepare',str(cache),str(root_)])
            return Path('/cache/Electron.app'),dict(schema='endfield-electron-runtime/v1',version='45.4.1',sha256='e'*64,files={'x':{}})
        electron.prepare=prepare
        def vpk(cache,root_):
            (run or no_run)(['prepare_vpk',str(cache),str(root_)])
            return Path('/cache/vpk/vpk'),{'DOTNET_ROOT':'/cache/dotnet'}
        profile_hash=hashlib.sha256(release.default_profile(root).read_bytes()).hexdigest()
        with mock.patch.dict(sys.modules,{'harness_runtime':runtime,'electron_runtime':electron}),mock.patch.object(release.source_fingerprint,'compute',return_value=({release.source_fingerprint.PROFILE_KEY:profile_hash},'F'*64)),\
                mock.patch.object(release.subprocess,'run',side_effect=run_or_git),mock.patch.object(release.subprocess,'check_output',side_effect=check_output),\
                mock.patch.object(release,'build_web',side_effect=lambda root,ui:ui) as web,mock.patch.object(release,'prepare_vpk',side_effect=vpk):
            release.build(args,root=root)
        return web
    def test_release_without_gate_receipt_is_refused_before_any_subprocess(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            with self.assertRaisesRegex(ValueError,'gate receipt.*gate.py --profile commit --checkout '+str(root)):self.build(root,self.args())
    def test_gate_receipt_must_pass_whole_on_these_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);store=gate_receipt.store_dir(root)
            for bad,reason in [(dict(source=dict(fingerprint='0'*64,changed_during_run=False)),'fingerprint'),(dict(result='FAIL'),'result'),
                    (dict(partial=True),'partial'),(dict(profile='web'),'profile'),(dict(runner_sha256='0'*64),'runner')]:
                path=root/'bad.json';path.write_text(json.dumps(self.receipt(root,**bad)))
                with self.assertRaisesRegex(ValueError,'gate receipt.*'+reason):self.build(root,self.args(gate_receipt=path))
                if reason not in ('profile','runner'):gate_receipt.write(self.receipt(root,**bad),store=store)
            with self.assertRaisesRegex(ValueError,'gate receipt'):self.build(root,self.args())
            gate_receipt.write(self.receipt(root,profile='release'),store=store)
            with self.assertRaisesRegex(AssertionError,'before the gate receipt'):self.build(root,self.args())
    def test_full_failure_revokes_older_pass_for_these_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);store=gate_receipt.store_dir(root)
            receipt=self.receipt(root);fingerprint=receipt['source']['fingerprint']
            path=gate_receipt.write(receipt,store=store)
            failure=dict(receipt,result='FAIL',started_at='2026-11-01T02:00:00Z')
            for unrelated in (dict(failure,partial=True),dict(failure,profile='release'),
                              dict(failure,source=dict(receipt['source'],fingerprint='0'*64))):
                gate_receipt.write(unrelated,store=store)
            self.assertEqual(gate_receipt.require(root,fingerprint)[0],path)
            gate_receipt.write(failure,store=store)
            for explicit in (None,path,path.parent/gate_receipt.LATEST):
                with self.subTest(explicit=explicit),self.assertRaisesRegex(ValueError,'gate receipt'):
                    gate_receipt.require(root,fingerprint,explicit)
            newer=gate_receipt.write(dict(receipt,started_at='2026-11-01T03:00:00Z'),store=store)
            self.assertEqual(gate_receipt.require(root,fingerprint)[0],newer)

    def test_a_receipt_from_another_runner_gives_way_to_an_older_one_that_vouches(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);store=gate_receipt.store_dir(root)
            good=self.receipt(root);fingerprint=good['source']['fingerprint']
            older=gate_receipt.write(good,store=store)
            gate_receipt.write(dict(good,runner_sha256='0'*64,started_at='2026-11-01T02:00:00Z'),store=store)
            self.assertEqual(gate_receipt.require(root,fingerprint)[0],older)
            release=gate_receipt.write(self.receipt(root,profile='release'),store=store)
            for path in older.parent.glob('*.json'):
                if path.name!=gate_receipt.LATEST and path!=older:continue
                path.unlink()
            self.assertEqual(gate_receipt.require(root,fingerprint)[0],release)
    def test_full_runs_starting_in_the_same_second_follow_store_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);store=gate_receipt.store_dir(root)
            receipt=self.receipt(root);fingerprint=receipt['source']['fingerprint']
            gate_receipt.write(receipt,store=store)
            gate_receipt.write(dict(receipt,result='FAIL'),store=store)
            self.assertIsNone(gate_receipt.find(store,'commit',fingerprint))
            newer=gate_receipt.write(receipt,store=store)
            self.assertEqual(gate_receipt.find(store,'commit',fingerprint)[0],newer)

    def test_gate_receipt_covers_private_suites_when_present(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);(root/'private/suites.json').write_text('{"private":1}')
            def sha(*names):
                h=hashlib.sha256()
                for name in names:h.update((root/name).read_bytes())
                return h.hexdigest()
            path=root/'receipt.json'
            path.write_text(json.dumps(self.receipt(root)))
            with self.assertRaisesRegex(ValueError,'gate receipt.*suites'):self.build(root,self.args(gate_receipt=path))
            path.write_text(json.dumps(self.receipt(root,suites_sha256=sha('tools/qa/suites.json','private/suites.json'))))
            with self.assertRaisesRegex(AssertionError,'before the gate receipt'):self.build(root,self.args(gate_receipt=path))
    def test_check_reports_gate_receipt_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            for name in [*release.source_fingerprint.EXTRA_FILES,*harness_runtime.LOCKS]:
                path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.touch()
            for name in ('release.py','source_fingerprint.py','gate_receipt.py','local_paths.py','harness_runtime.py'):
                shutil.copyfile(Path(release.__file__).with_name(name),root/'tools/release'/name)
            self.git(root,'add','.');self.git(root,'commit','-m','release check fixture')
            command=[sys.executable,'-I',str(root/'tools/release/release.py'),'--check']
            result=subprocess.run(command,capture_output=True,text=True)
            report=json.loads(result.stdout)
            self.assertEqual(report['layout'],'portable')
            self.assertIn('gate.py --profile commit',report['gate_receipt_error'])
            self.assertNotEqual(result.returncode,0)
            receipt=self.receipt(root)
            receipt['source']['fingerprint']=report['source_fingerprint']
            path=gate_receipt.write(receipt,store=gate_receipt.store_dir(root))
            result=subprocess.run(command,capture_output=True,text=True)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(json.loads(result.stdout)['gate_receipt'],str(path.resolve()))
    def test_release_receipt_records_the_gate_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release'
            path=gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
            with mock.patch('sys.stdout',new_callable=io.StringIO) as out:self.build(root,self.args(output=output),run=self.packaging(output,'PASS'))
            receipt=json.loads((output/'release-receipt.json').read_text())
            self.assertEqual((receipt['gate_receipt'],receipt['source_fingerprint'],receipt['gate_profile'],receipt['gate_result']),(gate_receipt.LATEST,'F'*64,'commit','PASS'))
            self.assertEqual((output/'gate-receipt.json').read_text(),path.read_text())
            self.assertEqual(receipt['artifact_smoke'],dict(result='PASS',error=None,app='Agentic Complex.app'))
            self.assertEqual((receipt['layout'],receipt['distribution']),('portable','portable'))
            self.assertIn('release_ready',out.getvalue())
    def test_the_packager_gets_an_empty_library_though_the_profile_names_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release'
            gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
            package,seen=self.packaging(output,'PASS'),[]
            def run(argv,**kwargs):
                if len(argv)>2 and 'package_app.py' in argv[2]:
                    library=Path(argv[argv.index('--library')+1]);seen.append((library,sorted(library.iterdir())))
                return package(argv,**kwargs)
            with mock.patch('sys.stdout',new_callable=io.StringIO):self.build(root,self.args(output=output),run=run)
            self.assertEqual(len(seen),1);self.assertNotEqual(seen[0][0],root/'library');self.assertEqual(seen[0][1],[])
    def test_shipped_receipts_omit_builder_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release'
            suite=dict(id='release',status='PASS',log=str(root/'log'),lines=[str(root/'suite')],
                       cached=dict(from_checkout=str(root/'other'),key='abc'))
            gate_receipt.write(self.receipt(root,checkout=str(root),suites=[suite]),store=gate_receipt.store_dir(root))
            package=self.packaging(output,'PASS')
            def run(argv,**kwargs):
                result=package(argv,**kwargs)
                if len(argv)>2 and 'artifact_smoke.py' in argv[2]:
                    Path(argv[8]).write_text(json.dumps(dict(result='PASS',app=argv[4],support_dir=str(root/'temp'))))
                return result
            self.build(root,self.args(output=output),run=run)
            for name in ('release-receipt.json','gate-receipt.json','artifact-smoke.json'):
                self.assertNotIn(str(root),(output/name).read_text(),name)

    def packaging(self,output,smoke_result):
        """Stub of the packaging subprocesses; the artifact smoke run must name the app and the gated fingerprint."""
        def run(argv,**k):
            if argv[0]=='bash':return subprocess.CompletedProcess(argv,0)
            if 'package_app.py' in argv[2]:
                host=dict(id='host',version='1',tree_sha256='a'*64)
                components=[dict(id=id,version='1',tree_sha256=hashlib.sha256(id.encode()).hexdigest())
                    for id in ['renderer','web-ui','agentd','characters.fixture']]
                fuses=dict(file='f',version='1',fuses={'RunAsNode':'disabled'}) if '--electron-app' in argv else None
                output.mkdir(parents=True);(output/'Agentic Complex.app/Contents').mkdir(parents=True)
                (output/'staging-manifest.json').write_text(json.dumps(dict(
                    app='Agentic Complex.app',layout='portable',host=host,components=components,electron_fuses=fuses)))
                (output/'source-manifest.json').write_text(json.dumps(dict(fingerprint='F'*64)))
            if argv[1:2]==['pack']:
                releases=Path(argv[argv.index('--outputDir')+1]);releases.mkdir()
                (releases/f"AgenticComplex-{argv[argv.index('--channel')+1]}-Portable.zip").write_bytes(b'portable')
            if argv[:3]==['ditto','-x','-k']:(Path(argv[4])/'Agentic Complex.app/Contents/MacOS').mkdir(parents=True)
            if argv[:2]==['hdiutil','create']:Path(argv[-1]).write_bytes(b'dmg')
            if 'artifact_smoke.py' in argv[2]:
                self.assertEqual(argv[3:8],['--app',str(output/'Agentic Complex.app'),'--fingerprint','F'*64,'--output'])
                Path(argv[8]).write_text(json.dumps(dict(result=smoke_result,error=None if smoke_result=='PASS' else 'no HOSTLINK hello character= within 180 s')))
            return subprocess.CompletedProcess(argv,0 if smoke_result=='PASS' else 1)
        return run
    def profile_release(self,root,ui_art,build_version='1',**fields):
        """Runs a full stubbed release on a --profile whose ui_art and fields are given; returns the package_app.py argv."""
        doc=json.loads((root/'app/packaging/release.json').read_text());doc['ui_art']=ui_art;doc.update(fields)
        return self.release_command(root,doc,build_version)
    def release_command(self,root,doc,build_version='1'):
        """Runs a full stubbed release on the profile document doc; returns the package_app.py argv."""
        output=root/'out/release';profile=root/'public.json';profile.write_text(json.dumps(doc))
        commands=[];package=self.packaging(output,'PASS')
        def run(argv,**k):
            commands.append(argv);return package(argv,**k)
        with mock.patch.dict(os.environ,{'AAC_RELEASE_PROFILE':str(profile)}),mock.patch('sys.stdout',new_callable=io.StringIO):
            gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
            self.build(root,self.args(output=output,profile=profile,build_version=build_version),run=run)
        return next(argv for argv in commands if len(argv)>2 and 'package_app.py' in argv[2])
    def test_profile_with_null_ui_art_ships_without_art_or_icon(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            for path in [root/'.local/art/art-manifest.json',root/'.local/art/brand/AppIcon.icns']:path.unlink()
            self.assertNotIn('--ui-art',self.profile_release(root,None))
    def test_profile_ui_art_directory_replaces_the_ui_art_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            with self.assertRaisesRegex(ValueError,'UI art missing: '+str(root/'custom/art')):self.profile_release(root,'custom/art')
            (root/'custom').mkdir();(root/'.local/art').rename(root/'custom/art')
            command=self.profile_release(root,'custom/art')
            self.assertEqual(command[command.index('--ui-art')+1],str(root/'custom/art'))
    def test_a_profile_without_ui_art_ships_without_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            doc=json.loads((root/'app/packaging/release.json').read_text());del doc['ui_art']
            command=self.release_command(root,doc)
            self.assertNotIn('--ui-art',command)
    def test_release_python_is_resolved_not_the_checkout_venv(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            command=self.profile_release(root,'.local/art')
            # check_output answers '/bin' for the resolver; the checkout has no agent/.venv.
            self.assertEqual(command[0],'/bin')
    def test_profile_content_overrides_reach_the_packager_with_sources_in_the_checkout(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            overrides={'agentd/agentd/brain/canon-windows.json':'local/canon-windows.json','renderer/Resources/local-override.json':'local/override.json'}
            (root/'local').mkdir()
            for source in overrides.values():(root/source).write_text('{}')
            command=self.profile_release(root,'.local/art',content_overrides=overrides)
            self.assertEqual([command[i+1] for i,x in enumerate(command) if x=='--content-override'],
                ['agentd/agentd/brain/canon-windows.json='+str(root/'local/canon-windows.json'),
                 'renderer/Resources/local-override.json='+str(root/'local/override.json')])
    def test_failed_artifact_smoke_stops_the_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release'
            gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
            with mock.patch('sys.stdout',new_callable=io.StringIO) as out,self.assertRaisesRegex(ValueError,'Artifact smoke failed: no HOSTLINK hello'):
                self.build(root,self.args(output=output),run=self.packaging(output,'FAIL'))
            self.assertNotIn('release_ready',out.getvalue())
            self.assertFalse((output/'release-receipt.json').exists())
    def shell_release(self,root,identity='-',status='Accepted',skip=False,observe=None,channel='stable',**fields):
        """A full stubbed release on the fixture profile plus fields, signed as identity; returns (commands, receipt)."""
        doc=json.loads((root/'app/packaging/release.json').read_text());doc.update(fields)
        output=root/'out/release';profile=root/'public.json';profile.write_text(json.dumps(doc))
        commands=[];package=self.packaging(output,'PASS')
        def run(argv,**k):
            commands.append((argv,k))
            if observe:observe(argv)
            return package(argv,**k)
        def notarized(app,keychain_profile):
            commands.append((['notarize',str(app),keychain_profile],{}))
            if status!='Accepted':raise notarize.NotarizationError('notarization '+status+': submission sub-1')
            return dict(id='sub-1',status=status)
        with mock.patch.dict('os.environ',{'AAC_SIGN_IDENTITY':identity,'AAC_RELEASE_PROFILE':str(profile)}),\
                mock.patch.object(notarize,'notarize',side_effect=notarized),mock.patch('sys.stdout',new_callable=io.StringIO):
            gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
            self.build(root,self.args(output=output,profile=profile,skip_notarization=skip,channel=channel),run=run)
        return commands,json.loads((output/'release-receipt.json').read_text())
    def test_a_release_builds_the_main_process_and_helper_and_stages_the_locked_electron(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            commands,receipt=self.shell_release(root,product_name='Agentic Complex',app_version='0.3.0')
            argvs=[argv for argv,_ in commands]
            self.assertEqual([Path(argv[argv.index('--package-path')+1]) for argv in argvs if argv[:3]==['swift','build','-c'] and '--show-bin-path' not in argv],
                             [root/'app/helpers/mac',root/'private/renderer/host'])
            host_build=argvs.index(next(argv for argv in argvs if argv[:2]==['swift','build'] and str(root/'private/renderer/host') in argv))
            self.assertEqual([argv for argv in argvs[:host_build] if argv[0]=='bash'],
                             [['bash',str(root/'private/renderer/core/build.sh')],['bash',str(root/'private/renderer/common/build.sh')]])
            self.assertIn(['prepare',str(root/'.local/cache/electron-runtime'),str(root)],argvs)
            self.assertIn(['npm','--prefix',str(root/'app/electron'),'ci','--ignore-scripts','--prefer-offline'],argvs)
            self.assertEqual([k['cwd'] for argv,k in commands if argv==['npm','run','build']],[root/'app/electron'])
            command=next(argv for argv in argvs if len(argv)>2 and 'package_app.py' in argv[2])
            options={command[i]:command[i+1] for i in range(len(command)-1) if command[i] in ('--electron-app','--electron-dir','--helper','--product-name','--app-version')}
            self.assertEqual(options,{'--electron-app':'/cache/Electron.app','--electron-dir':str(root/'app/electron'),
                '--helper':'/bin/ac-helper','--product-name':'Agentic Complex','--app-version':'0.3.0'})
            self.assertIsNone(receipt['notarization'])
            self.assertEqual(receipt['electron_runtime'],dict(schema='endfield-electron-runtime/v1',version='45.4.1',sha256='e'*64))
            self.assertFalse(any('flip_fuses.mjs' in part for argv in argvs for part in argv))
            self.assertEqual(receipt['electron_fuses'],dict(file='f',version='1',fuses={'RunAsNode':'disabled'}))
    def test_a_checkout_without_the_renderer_builds_no_renderer_host(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root,renderer=False)
            commands,_=self.shell_release(root,product_name='Agentic Complex',app_version='0.3.0')
            argvs=[argv for argv,_ in commands]
            self.assertEqual([Path(argv[argv.index('--package-path')+1]) for argv in argvs if argv[:3]==['swift','build','-c'] and '--show-bin-path' not in argv],
                             [root/'app/helpers/mac'])
            command=next(argv for argv in argvs if len(argv)>2 and 'package_app.py' in argv[2])
            self.assertNotIn('--host',command)
    def test_existing_electron_dependencies_are_installed_from_the_lock_before_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);electron=root/'app/electron';(electron/'node_modules').mkdir(parents=True)
            with mock.patch.object(subprocess,'run') as run:release.build_electron(root)
            self.assertEqual(run.call_args_list,[
                mock.call(['npm','--prefix',str(electron),'ci','--ignore-scripts','--prefer-offline'],check=True),
                mock.call(['npm','run','build'],cwd=electron,check=True)])
    def test_existing_web_dependencies_are_installed_from_the_lock_before_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);web=root/'web';(web/'node_modules').mkdir(parents=True);ui=root/'ui'
            (web/'package.json').write_text(json.dumps(dict(engines=dict(node='>=24'))))
            def run(argv,**k):
                if argv[1]=='build':
                    ui.mkdir()
                    for name in release.WEB_PAGES:(ui/name).write_text('page')
            with mock.patch.object(subprocess,'check_output',return_value='v24.1.0\n'),mock.patch.object(subprocess,'run',side_effect=run) as called:
                self.assertEqual(release.build_web(root,ui),ui)
            self.assertEqual(called.call_args_list,[
                mock.call(['npm','--prefix',str(web),'ci','--ignore-scripts','--prefer-offline'],check=True),
                mock.call([str(web/'node_modules/.bin/vite'),'build','--mode','app','--outDir',str(ui),'--emptyOutDir'],cwd=web,check=True)])
    def test_a_web_build_without_a_page_or_with_an_inlined_font_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            ui=Path(tmp)
            for name in release.WEB_PAGES:(ui/name).write_text('page')
            release.check_web(ui)
            (ui/'assets').mkdir();(ui/'assets/a.css').write_text('src:url(data:font/ttf;base64,AA)')
            with self.assertRaisesRegex(ValueError,'^web build inlines data:font in assets/a.css$'):release.check_web(ui)
            (ui/release.WEB_PAGES[-1]).unlink()
            with self.assertRaisesRegex(ValueError,'^web build lacks '+release.WEB_PAGES[-1]+'$'):release.check_web(ui)
    def test_a_notary_profile_notarizes_only_a_developer_id_signature_after_signing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release';dmg=str(output/'Agentic Complex.dmg')
            commands,receipt=self.shell_release(root,'Developer ID Application: Example (TEAMID1234)',notary_keychain_profile='ac-notary')
            argvs=[argv for argv,_ in commands]
            self.assertEqual([argv for argv in argvs if argv[0]=='notarize'],[['notarize',dmg,'ac-notary']])
            self.assertEqual(receipt['notarization'],dict(id='sub-1',status='Accepted'))
            shutil.rmtree(root/'out/release')
            with self.assertRaisesRegex(ValueError,'^notarization Invalid: submission sub-1$'):
                self.shell_release(root,'Developer ID Application: Example (TEAMID1234)',status='Invalid',notary_keychain_profile='ac-notary')
            self.assertFalse((root/'out/release/release-receipt.json').exists())
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            commands,receipt=self.shell_release(root,'Developer ID Application: Example (TEAMID1234)')
            self.assertFalse([argv for argv,_ in commands if argv[0]=='notarize'])
            self.assertIsNone(receipt['notarization'])
    def step(self,argvs,match):
        """The index of the one command match accepts."""
        found=[i for i,argv in enumerate(argvs) if match(argv)]
        self.assertEqual(len(found),1,found);return found[0]
    def test_vpk_signs_and_notarizes_the_app_it_packs_and_the_dmg_of_its_portable_zip_is_notarized(self):
        identity='Developer ID Application: Example (TEAMID1234)'
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release';app=output/'Agentic Complex.app';dmg=output/'Agentic Complex.dmg'
            seen={}
            def entitlements(argv):
                if argv[1:2]==['pack']:
                    path=Path(argv[argv.index('--signEntitlements')+1]);seen['entitlements']=(path.name,path.read_text())
            commands,receipt=self.shell_release(root,identity,notary_keychain_profile='ac-notary',app_version='0.3.0',observe=entitlements)
            argvs=[argv for argv,_ in commands]
            sign=self.step(argvs,lambda argv:argv==['bash',str(root/'tools/platform/sign_bundle.sh'),str(app)])
            prepare=self.step(argvs,lambda argv:argv==['prepare_vpk',str(root/'.local/cache/velopack'),str(root)])
            # The previous full package lands where vpk pack looks for the one it builds the delta from.
            download=self.step(argvs,lambda argv:argv==['/cache/vpk/vpk',*publish_github.download_command('osx-arm64-stable',output/'releases')])
            self.assertEqual(commands[download][1]['env']['DOTNET_ROOT'],'/cache/dotnet')
            pack=self.step(argvs,lambda argv:argv[:2]==['/cache/vpk/vpk','pack'])
            portable=output/'releases/AgenticComplex-osx-arm64-stable-Portable.zip'
            unzip=self.step(argvs,lambda argv:argv[:4]==['ditto','-x','-k',str(portable)])
            image=self.step(argvs,lambda argv:argv[:2]==['hdiutil','create'])
            signed=self.step(argvs,lambda argv:argv[0]=='codesign')
            notarized=self.step(argvs,lambda argv:argv[0]=='notarize')
            inventory=self.step(argvs,lambda argv:any('inventory_app.py' in part for part in argv))
            smoke=self.step(argvs,lambda argv:any('artifact_smoke.py' in part for part in argv))
            self.assertEqual([sign,prepare,download,pack,unzip,image,signed,notarized,inventory,smoke],sorted([sign,prepare,download,pack,unzip,image,signed,notarized,inventory,smoke]))
            argv,kwargs=commands[pack]
            options={argv[i]:argv[i+1] for i in range(2,len(argv)-1) if argv[i].startswith('--') and not argv[i+1].startswith('--')}
            self.assertEqual({k:options[k] for k in ('--packId','--packVersion','--packDir','--mainExe','--packTitle','--runtime','--outputDir')},
                {'--packId':'AgenticComplex','--packVersion':'0.3.0-1','--packDir':str(app),'--mainExe':'AgenticComplex',
                 '--packTitle':'Agentic Complex','--runtime':'osx-arm64','--outputDir':str(output/'releases')})
            flags=['--channel','osx-arm64-stable','--noInst','--signAppIdentity',identity,'--signDisableDeep','--signEntitlements',
                   options['--signEntitlements'],'--notaryProfile','ac-notary']
            self.assertEqual(argv[argv.index('--channel'):argv.index('--notaryProfile')+2],flags)
            self.assertEqual(argv[-2:],['--skip-updates','--legacyConsole'])
            self.assertNotIn('--noPortable',argv)
            self.assertEqual(seen['entitlements'],('main.entitlements','main entitlements'))
            self.assertEqual((kwargs['check'],kwargs['env']['DOTNET_ROOT']),(True,'/cache/dotnet'))
            folder=argvs[unzip][4]
            self.assertEqual(argvs[image],['hdiutil','create','-volname','Agentic Complex','-srcfolder',folder,'-format','UDZO',str(dmg)])
            self.assertEqual(argvs[signed],['codesign','--force','--timestamp','--sign',identity,str(dmg)])
            self.assertEqual(argvs[notarized],['notarize',str(dmg),'ac-notary'])
            # The app beside the receipts is the one vpk packed, unpacked from its Portable.zip.
            self.assertTrue((app/'Contents/MacOS').is_dir());self.assertFalse(Path(folder).exists())
            self.assertFalse([argv for argv in argvs if argv[0]=='bash' and str(app) not in argv and 'sign_bundle.sh' in ' '.join(argv)])
            self.assertEqual((receipt['dmg'],receipt['velopack']),('Agentic Complex.dmg',dict(pack_id='AgenticComplex',version='0.3.0-1',channel='osx-arm64-stable')))
    def test_a_beta_release_packs_on_the_beta_channel(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            commands,receipt=self.shell_release(root,'-',skip=True,channel='beta')
            pack=next(argv for argv,_ in commands if argv[1:2]==['pack'])
            self.assertEqual(pack[pack.index('--channel')+1],'osx-arm64-beta')
            self.assertEqual(receipt['velopack']['channel'],'osx-arm64-beta')
            download=next(argv for argv,_ in commands if argv[1:2]==['download'])
            self.assertEqual(download[download.index('--channel')+1],'osx-arm64-beta')
    def test_a_failed_download_of_the_previous_package_still_packs_the_full_one(self):
        def offline(argv):
            if argv[1:2]==['download']:raise subprocess.CalledProcessError(1,argv)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            with mock.patch('sys.stderr',new_callable=io.StringIO) as stderr:
                commands,receipt=self.shell_release(root,'-',skip=True,observe=offline)
            self.assertEqual(len([line for line in stderr.getvalue().splitlines() if 'without a delta' in line]),1)
            argvs=[argv for argv,_ in commands]
            self.assertLess(self.step(argvs,lambda argv:argv[1:2]==['download']),self.step(argvs,lambda argv:argv[1:2]==['pack']))
            self.assertEqual(receipt['velopack']['channel'],'osx-arm64-stable')
    def test_without_a_developer_id_vpk_signs_nothing_and_sign_bundle_signs_the_unpacked_app(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release'
            commands,receipt=self.shell_release(root,'-',skip=True,notary_keychain_profile='ac-notary')
            argvs=[argv for argv,_ in commands]
            pack=next(argv for argv in argvs if argv[1:2]==['pack'])
            self.assertFalse({'--signAppIdentity','--signDisableDeep','--signEntitlements','--notaryProfile'}&set(pack))
            self.assertEqual(pack[pack.index('--channel'):pack.index('--noInst')+1],['--channel','osx-arm64-stable','--noInst'])
            folder=next(argv for argv in argvs if argv[:3]==['ditto','-x','-k'])[4]
            signs=[argv[2] for argv in argvs if argv[:2]==['bash',str(root/'tools/platform/sign_bundle.sh')]]
            self.assertEqual(signs,[str(output/'Agentic Complex.app'),str(Path(folder)/'Agentic Complex.app')])
            self.assertLess(argvs.index(next(argv for argv in argvs if argv[2:3]==[signs[1]])),argvs.index(next(argv for argv in argvs if argv[0]=='hdiutil')))
            self.assertFalse([argv for argv in argvs if argv[0] in ('codesign','notarize')])
            self.assertIsNone(receipt['notarization'])
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            commands,_=self.shell_release(root,'Developer ID Application: Example (TEAMID1234)',skip=True,notary_keychain_profile='ac-notary')
            argvs=[argv for argv,_ in commands]
            pack=next(argv for argv in argvs if argv[1:2]==['pack'])
            self.assertIn('--signAppIdentity',pack);self.assertNotIn('--notaryProfile',pack)
            self.assertEqual(len([argv for argv in argvs if argv[0]=='codesign']),1)
            self.assertFalse([argv for argv in argvs if argv[0]=='notarize'])
    def test_the_default_build_version_has_no_leading_zeros_and_rises_with_the_time(self):
        times=[datetime.datetime(2026,1,2,0,0,0),datetime.datetime(2026,1,2,0,0,5),datetime.datetime(2026,1,2,9,15,3),
               datetime.datetime(2026,1,2,10,0,0),datetime.datetime(2026,1,2,23,59,59),datetime.datetime(2026,1,3,0,0,1)]
        versions=[release.default_build_version(t) for t in times]
        self.assertEqual(versions,['20260102.0','20260102.5','20260102.91503','20260102.100000','20260102.235959','20260103.1'])
        for version in versions:self.assertRegex(package_windows.release_version('0.2.0',version),r'^0\.2\.0-[1-9]\d*\.(0|[1-9]\d*)$')
        self.assertEqual(sorted(versions,key=lambda v:[int(n) for n in v.split('.')]),versions)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            command=self.profile_release(root,'.local/art',build_version=None)
            self.assertRegex(command[command.index('--build-version')+1],r'^\d{8}\.(0|[1-9]\d*)$')
            shutil.rmtree(root/'out/release')
            with self.assertRaisesRegex(ValueError,'build_version_not_numeric'):self.profile_release(root,'.local/art',build_version='20260102.091503')
    def test_skipping_notarization_signs_with_any_identity_and_records_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root)
            commands,receipt=self.shell_release(root,'-',skip=True,notary_keychain_profile='ac-notary')
            self.assertFalse([argv for argv,_ in commands if argv[0]=='notarize'])
            self.assertTrue([argv for argv,_ in commands if any('sign_bundle.sh' in part for part in argv)])
            self.assertIsNone(receipt['notarization'])
    def test_requested_notarization_rejects_identities_without_developer_id_signing(self):
        for identity in ('Apple Development: Example (TEAMID1234)','-','0123456789abcdef'*2+'01234567'):
            with self.subTest(identity=identity),tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp);self.release_repo(root)
                with self.assertRaisesRegex(ValueError,'Developer ID Application:'):
                    self.shell_release(root,identity,notary_keychain_profile='ac-notary')
                self.assertFalse((root/'out/release').exists())
    def test_generated_builds_excluded_and_runtime_helpers_included(self):
        self.assertFalse(shipping_path('app/.swiftpm/ide-state'))
        self.assertFalse(shipping_path('app/build/releases/Agentic Complex.app/Contents/MacOS/AgenticComplex'))
        self.assertTrue(shipping_path('app/build_app.sh'))
        self.assertTrue(shipping_path('agent/agentd/distribution_seed.py'))
        self.assertTrue(shipping_path('private/renderer/host/Sources/NativeHostBridge/HostBridge.mm'))
    def test_the_electron_shell_and_helper_sources_ship_and_their_builds_and_tests_do_not(self):
        sources=['app/electron/src/main/index.ts','app/electron/package.json','app/electron/build.mjs',
                 'app/helpers/mac/Sources/HelperCore/Permissions.swift','app/helpers/mac/Package.swift']
        outside=['app/electron/node_modules/electron/index.js','app/electron/dist/main.mjs','app/electron/test/config.test.ts',
                 'app/helpers/mac/.build/release/ac-helper','app/helpers/mac/Tests/HelperCoreTests/ControlTests.swift']
        for path in sources:self.assertTrue(shipping_path(path),path)
        for path in outside:self.assertFalse(shipping_path(path),path)


class PrepareVpkTests(unittest.TestCase):
    def lock(self,root,archive):
        sdk=dict(version='10.0.404',platform='win-x64',archive='w.zip',url='https://example.invalid/w.zip',sha512='0'*128)
        mac=dict(version='10.0.404',platform='osx-arm64',archive='dotnet-sdk-10.0.404-osx-arm64.tar.gz',
                 url='https://example.invalid/dotnet-sdk-10.0.404-osx-arm64.tar.gz',sha512=hashlib.sha512(archive).hexdigest())
        path=root/release.VELOPACK_LOCK;path.parent.mkdir(parents=True)
        path.write_text(json.dumps(dict(schema='endfield-velopack/v1',version='1.3.39-g8d2844f',dotnet_sdk=dict(sdk,platforms={'osx-arm64':mac}))))
    def prepare(self,root,cache,archive):
        calls=[]
        def run(argv,**kwargs):
            calls.append((argv,kwargs))
            if argv[0]=='tar':(Path(argv[4])/'sdk/10.0.404').mkdir(parents=True);(Path(argv[4])/'dotnet').write_text('dotnet')
            else:(Path(argv[argv.index('--tool-path')+1])/'.store/vpk/1.3.39-g8d2844f').mkdir(parents=True)
            return subprocess.CompletedProcess(argv,0)
        with mock.patch.object(release.urllib.request,'urlopen',side_effect=lambda url,timeout:io.BytesIO(archive)) as fetch,\
                mock.patch.object(release.subprocess,'run',side_effect=run):
            found=release.prepare_vpk(cache,root)
        return found,[url for (url,),_ in fetch.call_args_list],calls
    def test_the_locked_macos_sdk_is_checked_unpacked_and_installs_the_locked_vpk_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'checkout';cache=Path(tmp).resolve()/'cache';self.lock(root,b'sdk archive')
            (vpk,env),fetched,calls=self.prepare(root,cache,b'sdk archive')
            sdk=cache/'dotnet-sdk-10.0.404-osx-arm64'
            self.assertEqual(fetched,['https://example.invalid/dotnet-sdk-10.0.404-osx-arm64.tar.gz'])
            self.assertEqual(calls[0][0][:2]+calls[0][0][3:],['tar','-xzf','-C',str(cache/'dotnet-sdk-10.0.404-osx-arm64.partial')])
            config=cache/'home/nuget.config'
            self.assertEqual(calls[1][0],[str(sdk/'dotnet'),'tool','install','vpk','--version','1.3.39-g8d2844f','--tool-path',str(cache/'vpk-1.3.39-g8d2844f'),
                                          '--allow-roll-forward','--configfile',str(config)])
            self.assertIn('<clear />',config.read_text())
            self.assertEqual((vpk,env['DOTNET_ROOT'],env['DOTNET_CLI_TELEMETRY_OPTOUT'],env['DOTNET_ADD_GLOBAL_TOOLS_TO_PATH']),
                             (cache/'vpk-1.3.39-g8d2844f/vpk',str(sdk),'1','false'))
            self.assertEqual(calls[1][1]['env']['DOTNET_ROOT'],str(sdk))
            self.assertEqual(sorted(p.name for p in cache.iterdir()),['dotnet-sdk-10.0.404-osx-arm64','home','vpk-1.3.39-g8d2844f'])
            self.assertFalse((cache/'home/dotnet-sdk-10.0.404-osx-arm64.tar.gz').exists())
            self.assertEqual(self.prepare(root,cache,b'sdk archive')[1:],([],[]))
    def test_an_sdk_archive_off_its_sha512_is_refused_before_it_is_unpacked(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'checkout';cache=Path(tmp)/'cache';self.lock(root,b'sdk archive')
            with self.assertRaisesRegex(ValueError,'^dotnet_sdk_hash_mismatch: https://example.invalid/'):self.prepare(root,cache,b'other bytes')
            self.assertEqual(sorted(p.name for p in cache.rglob('*')),['home'])


class LocalPathTests(unittest.TestCase):
    def library(self,root,files):
        for name,data in files.items():
            path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(data if isinstance(data,bytes) else json.dumps(data).encode())
        return root

    def test_json_values_with_a_local_path_are_found_by_file_and_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=self.library(Path(tmp),{'current.json':dict(schema='x'),
                'packages/a/source.json':dict(draws=[dict(stages=[dict(source_spirv='/Users/someone/shaders/A/v.spv',source_spirv_sha256='0'*64)])],
                    commands=[['tool','/private/tmp/work/in.bin']],note='kept/relative/path',root='/Volumes/disk/x',dir='C:/x/Users/y'),
                'packages/a/other.json':dict(path='/var/folders/x',when='/tmp/y',plain='/opt/homebrew/bin/tool')})
            self.assertEqual(local_paths.find(root),[
                dict(file='packages/a/other.json',key='path',value='/var/folders/x'),
                dict(file='packages/a/other.json',key='when',value='/tmp/y'),
                dict(file='packages/a/source.json',key='draws/0/stages/0/source_spirv',value='/Users/someone/shaders/A/v.spv'),
                dict(file='packages/a/source.json',key='commands/0/1',value='/private/tmp/work/in.bin'),
                dict(file='packages/a/source.json',key='root',value='/Volumes/disk/x'),
                dict(file='packages/a/source.json',key='dir',value='C:/x/Users/y'),
                dict(file='packages/a/source.json',key=None,value='/Users/ in the bytes')])

    def test_a_binary_naming_a_user_folder_is_found(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=self.library(Path(tmp),{'packages/a/program.air':b'\x00\x01built from /Users/someone/x.metal\x00','packages/a/image.png':b'\x89PNG /private/ is not a user folder'})
            self.assertEqual(local_paths.find(root),[dict(file='packages/a/program.air',key=None,value='/Users/ in the bytes')])

    def test_the_entries_of_a_package_file_are_searched_by_their_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/'packages/a').mkdir(parents=True)
            container.write(root/'packages/a/1.0.0.acchar',{'source/manifest.json':json.dumps(dict(root='/Volumes/disk/x')).encode(),
                                                            'programs/v.air':b'\x00built from /Users/someone/x.metal'})
            self.assertEqual(local_paths.find(root),[
                dict(file='packages/a/1.0.0.acchar/programs/v.air',key=None,value='/Users/ in the bytes'),
                dict(file='packages/a/1.0.0.acchar/source/manifest.json',key='root',value='/Volumes/disk/x')])

    def test_a_clean_library_passes_the_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=self.library(Path(tmp),{'current.json':dict(schema='x',file='packages/a/p.json'),'packages/a/p.json':dict(source_spirv='CharacterNPR/v.spv'),
                                         'packages/a/blob.bin':b'\x00bytes'})
            self.assertEqual(local_paths.find(root),[])
            with mock.patch('sys.stdout',new_callable=io.StringIO) as out:self.assertEqual(local_paths.main([str(root)]),0)
            self.assertEqual(out.getvalue(),'0 local absolute paths in '+str(root)+'\n')

    def test_the_command_lists_each_hit_and_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=self.library(Path(tmp),{'packages/a/p.json':dict(rows=[dict(json_path='/tmp/a.json')]),'packages/a/x.air':b'/Users/a'})
            with mock.patch('sys.stdout',new_callable=io.StringIO) as out:self.assertEqual(local_paths.main([str(root)]),1)
            self.assertEqual(out.getvalue().splitlines(),['packages/a/p.json\trows/0/json_path\t/tmp/a.json','packages/a/x.air\t-\t/Users/ in the bytes',
                                                          '2 local absolute paths in '+str(root)])
            with self.assertRaisesRegex(ValueError,r'release library holds 2 local absolute paths: packages/a/p.json rows/0/json_path, packages/a/x.air'):
                local_paths.require_none(root)

