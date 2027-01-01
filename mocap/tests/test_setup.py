"""What the mocap setup asks and advises, with its system commands and downloads replaced."""
from pathlib import Path
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / 'tools/release')]
import build_mocap_component  # noqa: E402
from mocap import backend_instant, setup_mac, setup_windows  # noqa: E402


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.object(sys, 'version_info', (3, 12)))
        self.enterContext(mock.patch.object(setup_windows, 'check_driver'))
        self.effects = [self.enterContext(mock.patch.object(owner, name)) for owner, name in (
            (setup_windows.subprocess, 'run'), (setup_windows, 'fetch'), (setup_windows, 'fetch_hf'))]
        self.enterContext(mock.patch('builtins.print'))

    def test_nothing_is_downloaded_or_made_until_the_user_agrees(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(sys, 'platform', 'darwin'), \
                mock.patch.object(os, 'uname', lambda: types.SimpleNamespace(machine='arm64'), create=True), \
                mock.patch.object(sys, 'argv', ['setup', folder]):
            for answer in ('', 'n', EOFError):
                with self.subTest(answer), mock.patch('builtins.input', side_effect=[answer]), self.assertRaises(SystemExit):
                    setup_mac.main()
            self.assertEqual(([call for effect in self.effects for call in effect.mock_calls], list(Path(folder).iterdir())), ([], []))

    def test_removal_advice_never_deletes_a_folder_that_already_held_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for setup_dir, deletes_folder in ((root / 'new', True), (root, True), (root, False)):
                if not deletes_folder:
                    (root / 'thesis.docx').touch()
                with self.subTest(deletes_folder=deletes_folder), mock.patch('builtins.print') as shown:
                    setup_windows.confirm('1 GB', 'a GPU', setup_dir, True)
                    text = shown.call_args.args[0]
                    self.assertEqual('delete that folder' in text, deletes_folder)
                    if not deletes_folder:
                        self.assertIn('venv, InstantHMR and weights', text)

    def test_the_first_load_needs_torch_only_on_windows(self):
        """The Mac's packages have none; on Windows its import lets onnxruntime find CUDA."""
        gpu = types.SimpleNamespace(_ensure_loaded=lambda: None, _hmr=types.SimpleNamespace(provider='GPU'))
        backend = types.SimpleNamespace(InstantHmrBackend=lambda **options: gpu)
        for platform, needs_torch in (('darwin', False), ('win32', True)):
            with self.subTest(platform), mock.patch.object(sys, 'platform', platform), mock.patch.object(sys, 'argv', ['-c', '', '', '']), \
                    mock.patch.object(sys, 'path', []), \
                    mock.patch.dict(sys.modules, {'torch': None, 'mocap.backend_instant': backend}), \
                    self.assertRaises(ImportError if needs_torch else SystemExit) as ended:
                exec(setup_windows.LOAD, {})
            if not needs_torch:
                self.assertFalse(ended.exception.code)

    def test_a_built_component_is_tried_out_on_the_backend_as_it_is(self):
        """The script runs in the component's own Python: a call that the backend no longer takes shows nowhere else before a build ends."""
        for detector in ('GPU', 'CPUExecutionProvider'):
            backend = mock.create_autospec(backend_instant.InstantHmrBackend, instance=True, _hmr=types.SimpleNamespace(provider='GPU'),
                                           _det=types.SimpleNamespace(get_providers=lambda: [detector]), _face_model=mock.Mock())
            backend._frame_pose.return_value = ('parameters', 'shape'), 'places', 'seen'
            with self.subTest(detector=detector), mock.patch.object(backend_instant, 'InstantHmrBackend', return_value=backend), \
                    mock.patch.object(sys, 'argv', ['-c', '', '', '']), mock.patch.object(sys, 'path', sys.path[:]), \
                    self.assertRaises(SystemExit) as ended:
                exec(build_mocap_component.LOAD, {})
            if detector == 'GPU':
                self.assertFalse(ended.exception.code)
                backend._joints.assert_called_once_with('parameters', 'shape')
            else:
                self.assertEqual(ended.exception.code, 1)


if __name__ == '__main__':
    unittest.main()
