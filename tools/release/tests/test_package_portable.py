import contextlib
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from package_app import stage
import component_manifest
import package_app
from test_harness_runtime import prepared_fixture
from test_build_components import fake_gsv
from test_package_app import character_fixture, electron_fields, synthetic_fbx_tool, synthetic_lzfse_lib
from support import pack


class PortableComponentStageTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.sign = self.enterContext(patch.object(package_app, 'sign_payload', create=True))
        self.strip = self.enterContext(patch.object(package_app, 'strip_local_symbols'))
        fake_gsv(self, self.root)
        binaries = self.root / 'binaries'; binaries.mkdir()
        (binaries / 'metal-avatar-host').write_bytes(b'synthetic executable'); (binaries / 'metal-avatar-host').chmod(0o755)
        python = self.root / 'python'; (python / 'bin').mkdir(parents=True)
        (python / 'bin/python3.12').write_text('#!/bin/sh\nprintf "3.12.99\\n"\n')
        (python / 'bin/python3.12').chmod(0o751)
        (python / 'bin/python3').symlink_to('python3.12')
        (python / 'lib/python3.12').mkdir(parents=True)
        web = self.root / 'web'; web.mkdir(); (web / 'main.html').write_text('synthetic web')
        art = self.root / 'art'; (art / 'brand').mkdir(parents=True)
        (art / 'brand/AppIcon.icns').write_bytes(b'icon')
        (art / 'art-manifest.json').write_text(json.dumps(dict(files=[
            dict(file='brand/AppIcon.icns', sha256=package_app.digest(art / 'brand/AppIcon.icns'))])))
        library = self.root / 'library'
        installed = package_app.Library(library)
        for id in ['aaa', 'fixture']:
            character_fixture(self.root / 'sources' / id, id)
            installed.install(pack(self.root / 'sources' / id))
        self.catalog = installed.publish(installed.packages(), default='fixture')
        self.args = SimpleNamespace(output=self.root / 'out',
            library=library,
            id='local.agenticcomplex.components-test', port=19123,
            python=python, harness_runtime=prepared_fixture(self.root / 'harness'),
            host=binaries / 'metal-avatar-host', build_version='20261106.5', web_dist=web, ui_art=art,
            fbx_tool=synthetic_fbx_tool(binaries), lzfse_lib=synthetic_lzfse_lib(binaries), **electron_fields(self, binaries))
        self.contents = self.args.output / 'Agentic Complex.app/Contents'
        self.resources = self.contents / 'Resources'
        self.components = self.resources / 'components'
        self.character_ids = {'characters.' + row['id'] for row in self.catalog['characters']}
        self.payload_ids = {'runtime.python', 'agentd', 'voice.gsv', 'web-ui', 'harness.pi'} | self.character_ids

    def test_stage_ignores_developer_site_packages(self):
        site = self.root / 'developer-site'
        site.mkdir()
        (site / 'local-startup.pth').write_text('# developer environment')
        self.args.site_packages = site
        stage(self.args)
        runtime = self.components / 'runtime.python/payload/lib/python3.12/site-packages'
        self.assertFalse((runtime / 'local-startup.pth').exists(), 'staged developer startup file')

    def test_an_empty_library_stages_no_character_and_an_empty_seed(self):
        (self.args.python / 'bin/python3.12').write_text('#!/bin/sh\nexec "' + sys.executable + '" "$@"\n')
        self.args.library = self.root / 'empty'; self.args.library.mkdir()
        stage(self.args)
        lock = json.loads((self.resources / 'composition.lock.json').read_text())
        self.assertFalse([ref['id'] for ref in lock['components'] if ref['id'].startswith('characters.')])
        receipt = json.loads((self.args.output / 'staging-manifest.json').read_text())
        self.assertEqual(receipt['characters'], [])
        distribution = json.loads((self.resources / 'distribution.json').read_text())
        self.assertIsNone(distribution['defaultCharacter'])
        python = self.components / 'runtime.python'
        agentd = self.components / 'agentd'
        python_entry = json.loads((python / 'component.json').read_text())['entrypoints']['python']
        tool_entry = json.loads((agentd / 'component.json').read_text())['entrypoints']['character_tool']
        composed = self.root / 'composed'
        result = subprocess.run([str(python / 'payload' / python_entry), str(agentd / 'payload' / tool_entry), 'compose',
                                 '--output', str(composed)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(distribution['buildVersion'], self.args.build_version)
        self.assertEqual(json.loads((composed / 'current.json').read_text())['characters'], [])

    def test_component_manifests_cover_payloads_and_fixed_placements(self):
        stage(self.args)
        self.assertTrue(self.components.is_dir(), 'portable app must contain C11 components')
        self.assertEqual({p.name for p in self.components.iterdir()}, self.payload_ids | {'host', 'renderer'})
        placements = {
            'host': ['MacOS/AgenticComplex', 'MacOS/ac-helper', 'Frameworks', 'Info.plist', 'PkgInfo', 'Resources/app',
                     'Resources/en.lproj', 'Resources/ja.lproj', 'Resources/parent_watch.py', 'Resources/zh_CN.lproj', 'Resources/zh_TW.lproj',
                     'Resources/AppIcon.icns'],
            'renderer': ['MacOS/AgenticComplexMetalAvatar']}
        for directory in sorted(self.components.iterdir()):
            with self.subTest(component=directory.name):
                self.assertTrue((directory / 'component.json').is_file())
                doc = json.loads((directory / 'component.json').read_text())
                self.assertEqual(doc['id'], directory.name)
                payload = directory / 'payload'
                if directory.name in placements:
                    self.assertFalse(payload.exists())
                    self.assertEqual(doc['placed'], {p: p for p in placements[directory.name]})
                    self.assertEqual(doc['version'], self.args.build_version)
                    self.assertEqual(doc['entrypoints'], {'executable': placements[directory.name][0]})
                    self.assertEqual(doc['requires'], {'C6': '1', 'C9': '1'} if directory.name == 'host' else {})
                    payload = self.root / ('unplaced-' + directory.name); payload.mkdir()
                    for relative, target in doc['placed'].items():
                        source = self.contents / target
                        self.assertTrue(source.exists(), target)
                        destination = payload / relative; destination.parent.mkdir(parents=True, exist_ok=True)
                        if source.is_dir(): shutil.copytree(source, destination, symlinks=True)
                        else: shutil.copy2(source, destination, follow_symlinks=False)
                else:
                    self.assertTrue(payload.is_dir())
                    self.assertNotIn('placed', doc)
                self.assertEqual(component_manifest.tree_sha256(payload), doc['tree_sha256'])
                for relative in doc['entrypoints'].values(): self.assertTrue((payload / relative).is_file())
        python = self.components / 'runtime.python/payload/bin'
        self.assertTrue((python / 'python3').is_symlink())
        self.assertEqual((python / 'python3').readlink(), Path('python3.12'))
        self.assertEqual((python / 'python3.12').stat().st_mode & 0o777, 0o751)
        self.assertTrue((python / 'agentic-complex-python').stat().st_mode & 0o111)
        source = json.loads((self.args.output / 'source-manifest.json').read_text())
        info = plistlib.loads((self.contents / 'Info.plist').read_bytes())
        self.assertEqual(info['AgenticComplexBuildFingerprint'], source['fingerprint'])
        self.assertTrue(info['NSSpeechRecognitionUsageDescription'])
        self.assertFalse((self.resources / 'characters').exists())

    def test_content_overrides_land_in_their_components_before_signing_and_placement(self):
        local = self.root / 'local'; local.mkdir()
        resource = local / 'local-override.json'; resource.write_text('{"schema": "local"}')
        hints = local / 'efmi-slot-hints.json'; hints.write_text('{}')
        self.args.content_override = ['agentd/content/efmi-slot-hints.json=' + str(hints),
                                      'renderer/Resources/local-override.json=' + str(resource)]
        signed = []
        self.sign.side_effect = lambda payload: signed.append({p.name: p.read_bytes() for p in payload.rglob('*.json')})
        stage(self.args)
        service = self.components / 'agentd/payload'
        self.assertEqual((service / 'content/efmi-slot-hints.json').read_bytes(), b'{}')
        self.assertTrue(any(files.get('efmi-slot-hints.json') == b'{}' for files in signed))
        self.assertEqual((self.resources / 'local-override.json').read_bytes(), resource.read_bytes())
        placed = list(json.loads((self.components / 'renderer/component.json').read_text())['placed'])
        self.assertEqual(placed[:2], ['MacOS/AgenticComplexMetalAvatar', 'Resources/local-override.json'])
        self.args.output = self.root / 'escaping'
        self.args.content_override = ['renderer/../host/payload/x.json=' + str(hints)]
        with self.assertRaisesRegex(ValueError, 'content_override_outside_component'):
            stage(self.args)

    def test_agentd_names_the_fbx_tool_it_ships(self):
        stage(self.args)
        payload = self.components / 'agentd/payload'
        doc = json.loads((payload.parent / 'component.json').read_text())
        self.assertEqual(doc['entrypoints']['fbx_tool'], 'tools/fbx-motion')
        self.assertTrue(os.access(payload / 'tools/fbx-motion', os.X_OK))
        self.assertEqual((payload / 'tools/fbx-motion').read_bytes(), self.args.fbx_tool.read_bytes())
        self.assertTrue((payload / 'licenses/ufbx').is_file())
        self.assertEqual(doc['entrypoints']['lzfse_lib'], 'tools/liblzfse-decode.dylib')
        self.assertEqual((payload / 'tools/liblzfse-decode.dylib').read_bytes(), self.args.lzfse_lib.read_bytes())
        self.assertTrue((payload / 'licenses/lzfse').is_file())

    def test_voice_gsv_ships_its_server_signed_with_its_payload_and_the_sidecar_beside_it(self):
        signed = []
        self.sign.side_effect = lambda payload: signed.append(
            (payload.parent.name, (payload / 'bin/gsv_server').is_file() and os.access(payload / 'bin/gsv_server', os.X_OK)))
        stage(self.args)
        self.assertIn(('voice.gsv', True), signed)
        doc = json.loads((self.components / 'voice.gsv/component.json').read_text())
        # app/electron/src/main/components.ts passes these to agentd as --gsv-server and --gsv-sidecar-script.
        self.assertEqual(doc['entrypoints'], {'server': 'bin/gsv_server', 'sidecar': 'text-frontend/tools/text_sidecar.py'})
        self.assertEqual(doc['requires'], {'runtime.python': '3.12.99'})
        payload = self.components / 'voice.gsv/payload'
        for relative in doc['entrypoints'].values(): self.assertTrue((payload / relative).is_file(), relative)
        self.assertTrue(os.access(payload / 'bin/gsv_server', os.X_OK))
        self.assertTrue((payload / 'LICENSES/gsv.cpp-MIT.txt').is_file())
        lock = json.loads((self.resources / 'composition.lock.json').read_text())
        self.assertIn('voice.gsv', {ref['id'] for ref in lock['components']})

    def test_the_browser_host_sits_beside_agentd_where_the_shell_looks_for_it(self):
        stage(self.args)
        # app/electron/src/main/index.ts: resolve(agentdDir, '..', 'browser', 'native_host.py').
        browser = self.components / 'agentd/payload/browser'
        self.assertEqual(sorted(path.name for path in browser.iterdir()), ['extension-origin', 'native_host.py'])
        for name in ('native_host.py', 'extension-origin'):
            self.assertEqual((browser / name).read_bytes(), (package_app.ROOT / 'agent/browser' / name).read_bytes())

    def test_portable_lock_and_all_manifests_pass_c11_validator(self):
        stage(self.args)
        lock_path = self.resources / 'composition.lock.json'
        manifests = sorted(self.components.glob('*/component.json'))
        result = subprocess.run(['python3', '-I', str(package_app.ROOT / 'protocol/C11-components/validate.py'),
                                 str(lock_path), *(str(path) for path in manifests)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        lock = json.loads(lock_path.read_text())
        self.assertEqual(lock['edition'], 'portable')
        self.assertEqual(lock['host']['id'], 'host')
        self.assertEqual({ref['id'] for ref in lock['components']}, self.payload_ids | {'renderer'})
        receipt = json.loads((self.args.output / 'staging-manifest.json').read_text())
        self.assertEqual(receipt['layout'], 'portable')
        self.assertEqual(receipt['host'], lock['host'])
        self.assertEqual(receipt['components'], lock['components'])
        self.assertEqual({p.name for p in self.args.output.iterdir()},
                         {'Agentic Complex.app', 'source-manifest.json', 'staging-manifest.json'})

    def test_signs_each_payload_once_before_any_manifest_and_hashes_signed_bytes(self):
        def signed(payload):
            self.assertEqual(payload.name, 'payload')
            self.assertIn(payload.parent.name, self.payload_ids)
            self.assertEqual(list(payload.parent.parent.rglob('component.json')), [])
            self.assertEqual(list(self.components.rglob('component.json')), [])
            (payload / 'signed').write_bytes(b'synthetic signature')
            (payload / 'signed').chmod(0o751)
        self.sign.side_effect = signed
        stage(self.args)
        self.assertEqual(self.sign.call_count, len(self.payload_ids), 'sign each payload exactly once')
        self.assertEqual({call.args[0].parent.name for call in self.sign.call_args_list}, self.payload_ids)
        for id in self.payload_ids:
            payload = self.components / id / 'payload'
            self.assertEqual((payload / 'signed').read_bytes(), b'synthetic signature')
            self.assertEqual((payload / 'signed').stat().st_mode & 0o777, 0o751)
            doc = json.loads((payload.parent / 'component.json').read_text())
            self.assertEqual(doc['tree_sha256'], component_manifest.tree_sha256(payload))
        self.assertTrue(all(not call.args[0].exists() for call in self.sign.call_args_list))
