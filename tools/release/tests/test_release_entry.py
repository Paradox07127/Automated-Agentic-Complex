import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import gate_receipt
import electron_runtime
import harness_runtime
import inventory_app
import notarize
import release
from release import release_guard,source_state,sources_moved


class CanonicalReleaseTests(unittest.TestCase):
    def repo(self,root):
        self.git(root,'init','-b','main');self.git(root,'config','user.name','Fixture');self.git(root,'config','user.email','fixture@example.invalid')
        path=root/'app/electron/src/main/index.ts';path.parent.mkdir(parents=True);path.write_text('initial', encoding='utf-8')
        self.git(root,'add','.');self.git(root,'commit','-m','fixture');return path
    def git(self,root,*args):return subprocess.check_output(['git','-C',str(root),*args],stderr=subprocess.DEVNULL,text=True, encoding='utf-8', errors='replace')
    def test_dirty_shipping_refused_but_unrelated_research_does_not_block(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=self.repo(root);(root/'research.md').write_text('unrelated', encoding='utf-8')
            self.assertTrue(release_guard(root)['shipping_sources_clean'])
            source.write_text('changed', encoding='utf-8')
            with self.assertRaisesRegex(ValueError,'Uncommitted'):release_guard(root)
            self.assertFalse(source_state(root)['shipping_sources_clean'])
    def test_unmerged_feature_head_cannot_be_released(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=self.repo(root);self.git(root,'switch','-c','codex/feature');source.write_text('feature', encoding='utf-8');self.git(root,'add','.');self.git(root,'commit','-m','feature')
            with self.assertRaisesRegex(ValueError,'not on main'):release_guard(root)
    def test_build_survives_main_moving_but_not_its_own_head_or_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=self.repo(root);self.git(root,'switch','-q','--detach')
            before=release_guard(root)
            self.git(root,'switch','-q','main');source.write_text('other session', encoding='utf-8');self.git(root,'commit','-qam','moved');self.git(root,'switch','-q','--detach','HEAD~1')
            self.assertFalse(sources_moved(before,source_state(root)))
            source.write_text('edited mid-build', encoding='utf-8')
            self.assertTrue(sources_moved(before,source_state(root)))
            self.git(root,'checkout','-q','--',str(source));self.git(root,'switch','-q','--detach','main')
            self.assertTrue(sources_moved(before,source_state(root)))
    def release_repo(self,root):
        self.repo(root);(root/'private/renderer/host').mkdir(parents=True)
        catalog=root/'library/current.json';catalog.parent.mkdir(parents=True);catalog.write_text('{}', encoding='utf-8')
        profile=dict(schema='endfield-release-config/v1',character_catalog='library/current.json',
            ui_art='.local/art',output_root='out')
        for name in [*release.source_fingerprint.RELEASE_TOOLS,'tools/qa/suites.json']:
            path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.touch()
        path=root/'app/packaging/release.json';path.parent.mkdir(parents=True);path.write_text(json.dumps(profile), encoding='utf-8')
        (root/'app/packaging/entitlements').mkdir();(root/'app/packaging/entitlements/main.plist').write_text('main entitlements', encoding='utf-8')
        path=root/release.DMG_BACKGROUND;path.parent.mkdir(parents=True);shutil.copyfile(release.ROOT/release.DMG_BACKGROUND,path)
        self.git(root,'add','.');self.git(root,'commit','-m','release fixture')
        art=root/'.local/art';(art/'brand').mkdir(parents=True);(art/'art-manifest.json').write_text('{}', encoding='utf-8');(art/'brand/AppIcon.icns').write_text('icon', encoding='utf-8')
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
        values=dict(channel='stable',skip_notarization=False,output=None,build_version='1',check=False,
            harness_runtime=None,python_runtime=Path('/runtime'),gate_receipt=None)
        values.update(fields);return argparse.Namespace(**values)
    def build(self,root,args,run=None):
        def no_run(*a,**k):raise AssertionError('subprocess.run before the gate receipt check')
        real_run,real=subprocess.run,subprocess.check_output
        # check_output runs git through subprocess.run, so git passes the patched run.
        def run_or_git(argv,**k):return real_run(argv,**k) if argv[0]=='git' else (run or no_run)(argv,**k)
        def check_output(argv,**k):return real(argv,**k) if argv[0]=='git' else '/bin'
        def prepare(cache,root_):
            (run or no_run)(['prepare',str(cache),str(root_)])
            return Path('/cache/Electron.app'),dict(schema='endfield-electron-runtime/v1',version='45.4.1',sha256='e'*64,files={'x':{}})
        def vpk(cache,root_):
            (run or no_run)(['prepare_vpk',str(cache),str(root_)])
            return Path('/cache/vpk/vpk'),{'DOTNET_ROOT':'/cache/dotnet'}
        profile_hash=hashlib.sha256(release.default_profile(root).read_bytes()).hexdigest()
        with mock.patch.multiple(harness_runtime,lock_hashes=lambda root:{},prepare=mock.DEFAULT,validate_runtime=mock.DEFAULT),\
                mock.patch.object(electron_runtime,'prepare',prepare),mock.patch.object(inventory_app,'inventory',return_value={}),\
                mock.patch.object(release.source_fingerprint,'compute',return_value=({release.source_fingerprint.PROFILE_KEY:profile_hash},'F'*64)),\
                mock.patch.object(release.subprocess,'run',side_effect=run_or_git),mock.patch.object(release.subprocess,'check_output',side_effect=check_output),\
                mock.patch.object(release,'build_web',side_effect=lambda root,ui:ui),mock.patch.object(release,'prepare_vpk',side_effect=vpk):
            release.build(args,root=root)
    def test_gate_receipt_must_pass_whole_on_these_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);store=gate_receipt.store_dir(root)
            for bad,reason in [(dict(source=dict(fingerprint='0'*64,changed_during_run=False)),'fingerprint'),(dict(result='FAIL'),'result'),
                    (dict(partial=True),'partial'),(dict(profile='web'),'profile'),(dict(runner_sha256='0'*64),'runner')]:
                path=root/'bad.json';path.write_text(json.dumps(self.receipt(root,**bad)), encoding='utf-8')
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
            failure=dict(receipt,result='FAIL')  # The gate may finish another run in the same second.
            for unrelated in (dict(failure,partial=True),dict(failure,profile='release'),
                              dict(failure,source=dict(receipt['source'],fingerprint='0'*64))):
                gate_receipt.write(unrelated,store=store)
            self.assertEqual(gate_receipt.require(root,fingerprint)[0],path)
            gate_receipt.write(failure,store=store)
            for explicit in (None,path,path.parent/gate_receipt.LATEST):
                with self.subTest(explicit=explicit),self.assertRaisesRegex(ValueError,'gate receipt'):
                    gate_receipt.require(root,fingerprint,explicit)
            newer=gate_receipt.write(receipt,store=store)
            self.assertEqual(gate_receipt.require(root,fingerprint)[0],newer)

    def test_gate_receipt_covers_private_suites_when_present(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);(root/'private/suites.json').write_text('{"private":1}', encoding='utf-8')
            def sha(*names):
                h=hashlib.sha256()
                for name in names:h.update((root/name).read_bytes())
                return h.hexdigest()
            path=root/'receipt.json'
            path.write_text(json.dumps(self.receipt(root)), encoding='utf-8')
            with self.assertRaisesRegex(ValueError,'gate receipt.*suites'):self.build(root,self.args(gate_receipt=path))
            path.write_text(json.dumps(self.receipt(root,suites_sha256=sha('tools/qa/suites.json','private/suites.json'))), encoding='utf-8')
            with self.assertRaisesRegex(AssertionError,'before the gate receipt'):self.build(root,self.args(gate_receipt=path))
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
    def packaging(self,output,smoke_result):
        """Stub of the packaging subprocesses; the artifact smoke run must name the app and the gated fingerprint."""
        images={}
        def run(argv,**k):
            if argv[0]=='bash':return subprocess.CompletedProcess(argv,0)
            if 'package_app.py' in argv[2]:
                host=dict(id='host',version='1')
                components=[dict(id=id,version='1')
                    for id in ['renderer','web-ui','agentd','characters.fixture']]
                fuses=dict(file='f',version='1',fuses={'RunAsNode':'disabled'}) if '--electron-app' in argv else None
                output.mkdir(parents=True);(output/'Agentic Complex.app/Contents').mkdir(parents=True)
                (output/'staging-manifest.json').write_text(json.dumps(dict(
                    app='Agentic Complex.app',layout='portable',host=host,components=components,downloads=[],electron_fuses=fuses)), encoding='utf-8')
                (output/'source-manifest.json').write_text(json.dumps(dict(fingerprint='F'*64)), encoding='utf-8')
            if argv[1:2]==['pack']:
                releases=Path(argv[argv.index('--outputDir')+1]);releases.mkdir()
                (releases/f"AgenticComplex-{argv[argv.index('--channel')+1]}-Portable.zip").write_bytes(b'portable')
            if argv[:3]==['ditto','-x','-k']:(Path(argv[4])/'Agentic Complex.app/Contents/MacOS').mkdir(parents=True)
            # The read-write image mounts as its source folder; convert writes the final image.
            if argv[:2]==['hdiutil','create']:images[argv[-1]]=argv[argv.index('-srcfolder')+1];Path(argv[-1]).write_bytes(b'rw')
            if argv[:2]==['hdiutil','attach']:shutil.copytree(images[argv[2]],argv[argv.index('-mountpoint')+1],symlinks=True)
            if argv[:2]==['hdiutil','convert']:Path(argv[argv.index('-o')+1]).write_bytes(b'dmg')
            if 'artifact_smoke.py' in argv[2]:
                self.assertEqual(argv[3:8],['--app',str(output/'Agentic Complex.app'),'--fingerprint','F'*64,'--output'])
                Path(argv[8]).write_text(json.dumps(dict(result=smoke_result,error=None if smoke_result=='PASS' else 'no HOSTLINK hello character= within 180 s')), encoding='utf-8')
            return subprocess.CompletedProcess(argv,0 if smoke_result=='PASS' else 1)
        return run
    def test_failed_artifact_smoke_stops_the_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);output=root/'out/release'
            gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
            with mock.patch('sys.stdout',new_callable=io.StringIO) as out,self.assertRaisesRegex(ValueError,'Artifact smoke failed: no HOSTLINK hello'):
                self.build(root,self.args(output=output),run=self.packaging(output,'FAIL'))
            self.assertNotIn('release_ready',out.getvalue())
            self.assertFalse((output/'release-receipt.json').exists())
    def shell_release(self,root,identity,**fields):
        """A full stubbed release on the fixture profile plus fields, signed as identity; returns (commands, receipt)."""
        doc=json.loads((root/'app/packaging/release.json').read_text(encoding='utf-8'));doc.update(fields)
        output=root/'out/release';profile=root/'public.json';profile.write_text(json.dumps(doc), encoding='utf-8')
        commands=[];package=self.packaging(output,'PASS')
        def run(argv,**k):
            commands.append((argv,k))
            return package(argv,**k)
        def notarized(app,keychain_profile):
            commands.append((['notarize',str(app),keychain_profile],{}))
            return dict(id='sub-1',status='Accepted')
        with mock.patch.dict('os.environ',{'AAC_SIGN_IDENTITY':identity,'AAC_RELEASE_PROFILE':str(profile)}),\
                mock.patch.object(notarize,'notarize',side_effect=notarized),mock.patch('sys.stdout',new_callable=io.StringIO):
            gate_receipt.write(self.receipt(root),store=gate_receipt.store_dir(root))
            self.build(root,self.args(output=output),run=run)
        return commands,json.loads((output/'release-receipt.json').read_text(encoding='utf-8'))
    def test_a_web_build_without_a_page_or_with_an_inlined_font_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            ui=Path(tmp)
            for name in release.WEB_PAGES:(ui/name).write_text('page', encoding='utf-8')
            release.check_web(ui)
            (ui/'assets').mkdir();(ui/'assets/a.css').write_text('src:url(data:font/ttf;base64,AA)', encoding='utf-8')
            with self.assertRaisesRegex(ValueError,'^web build inlines data:font in assets/a.css$'):release.check_web(ui)
            (ui/release.WEB_PAGES[-1]).unlink()
            with self.assertRaisesRegex(ValueError,'^web build lacks '+release.WEB_PAGES[-1]+'$'):release.check_web(ui)
    def test_the_app_and_the_dmg_are_signed_and_notarized_with_the_identity_asked_for(self):
        identity='Developer ID Application: Example (TEAMID1234)'
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);self.release_repo(root);app=root/'out/release/Agentic Complex.app';dmg=app.with_suffix('.dmg')
            commands,receipt=self.shell_release(root,identity,notary_keychain_profile='ac-notary',app_version='0.3.0')
            argvs=[argv for argv,_ in commands]
            def step(*start):
                found=[i for i,argv in enumerate(argvs) if argv[:len(start)]==list(start)]
                self.assertEqual(len(found),1,start);return found[0]
            sign=step('bash',str(root/'tools/platform/sign_bundle.sh'),str(app));pack=step('/cache/vpk/vpk','pack')
            signed=step('codesign');notarized=step('notarize',str(dmg),'ac-notary')
            self.assertTrue(sign<pack<signed<notarized)
            self.assertEqual(commands[sign][1]['env']['AAC_SIGN_IDENTITY'],identity)
            options=argvs[pack]
            self.assertEqual([options[options.index(name)+1] for name in ('--packDir','--signAppIdentity','--notaryProfile')],[str(app),identity,'ac-notary'])
            self.assertEqual((argvs[signed][argvs[signed].index('--sign')+1],argvs[signed][-1]),(identity,str(dmg)))
            self.assertEqual((receipt['dmg'],receipt['velopack']['channel']),('Agentic Complex.dmg','osx-arm64-stable'))
    def test_the_dmg_shows_the_app_left_of_the_applications_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp=Path(tmp);folder=tmp/'stage';contents=folder/'Agentic Complex.app/Contents'
            (contents/'MacOS').mkdir(parents=True);(contents/'MacOS/Agentic Complex').touch()
            (contents/'Info.plist').write_bytes(plistlib.dumps(dict(CFBundleExecutable='Agentic Complex',CFBundlePackageType='APPL')))
            dmg=tmp/'Agentic Complex.dmg';mount=tmp/'mnt';picture=release.ROOT/release.DMG_BACKGROUND
            release.make_dmg(folder,'Agentic Complex.app',dmg,picture)
            subprocess.run(['hdiutil','attach','-nobrowse','-readonly','-noautoopen','-mountpoint',str(mount),str(dmg)],check=True,capture_output=True)
            try:
                self.assertTrue((mount/'Agentic Complex.app/Contents/Info.plist').is_file())
                self.assertEqual(os.readlink(mount/'Applications'),'/Applications')
                self.assertEqual((mount/'.background'/picture.name).read_bytes(),picture.read_bytes())
                # A .DS_Store icon position: the file's name, its Iloc record's header, then x and y.
                layout=(mount/'.DS_Store').read_bytes()
                for name,x in (('Agentic Complex.app',160),('Applications',480)):
                    self.assertIn(name.encode('utf-16-be')+b'Ilocblob'+struct.pack('>III',16,x,180),layout)
            finally:subprocess.run(['hdiutil','detach',str(mount)],check=True,capture_output=True)
    def test_requested_notarization_rejects_identities_without_developer_id_signing(self):
        for identity in ('Apple Development: Example (TEAMID1234)','-','0123456789abcdef'*2+'01234567'):
            with self.subTest(identity=identity),tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp);self.release_repo(root)
                with self.assertRaisesRegex(ValueError,'Developer ID Application:'):
                    self.shell_release(root,identity,notary_keychain_profile='ac-notary')
                self.assertFalse((root/'out/release').exists())
class PrepareVpkTests(unittest.TestCase):
    def lock(self,root,archive):
        sdk=dict(version='10.0.404',platform='win-x64',archive='w.zip',url='https://example.invalid/w.zip',sha512='0'*128)
        mac=dict(version='10.0.404',platform='osx-arm64',archive='dotnet-sdk-10.0.404-osx-arm64.tar.gz',
                 url='https://example.invalid/dotnet-sdk-10.0.404-osx-arm64.tar.gz',sha512=hashlib.sha512(archive).hexdigest())
        path=root/release.VELOPACK_LOCK;path.parent.mkdir(parents=True)
        path.write_text(json.dumps(dict(schema='endfield-velopack/v1',version='1.3.39-g8d2844f',dotnet_sdk=dict(sdk,platforms={'osx-arm64':mac}))), encoding='utf-8')
    def prepare(self,root,cache,archive):
        with mock.patch.object(release.urllib.request,'urlopen',side_effect=lambda url,timeout:io.BytesIO(archive)),\
                mock.patch.object(release.subprocess,'run',side_effect=AssertionError('unpacked')):
            release.prepare_vpk(cache,root)
    def test_an_sdk_archive_off_its_sha512_is_refused_before_it_is_unpacked(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'checkout';cache=Path(tmp)/'cache';self.lock(root,b'sdk archive')
            with self.assertRaisesRegex(ValueError,'^dotnet_sdk_hash_mismatch: https://example.invalid/'):self.prepare(root,cache,b'other bytes')
            self.assertEqual(sorted(p.name for p in cache.rglob('*')),['home'])
