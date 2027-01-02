"""infra.platform on the platform the tests run on: POSIX on the Mac, Windows on the Windows host."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import types
import unittest
import unittest.mock
import warnings

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))
from support import link_dir, program, wait_for  # noqa: E402
from infra.platform import (cli_command, end_group, lock_file, make_private_dir, new_group_options, release_group,
                            shell_quote, signal_group, start_group, start_menu_app_ids, track_group, unlock_file)

# Holds an exclusive lock on argv[1] until killed; writes argv[2] once it holds it.
HOLDER = ("import sys,time;sys.path.insert(0,{agentd!r});from infra.platform import lock_file;"
          "f=open(sys.argv[1],'a',encoding='utf-8');lock_file(f);open(sys.argv[2],'w',encoding='utf-8').close();time.sleep(600)")
# Starts HOLDER as its own child, so killing the group must reach a grandchild.
PARENT = ("import subprocess,sys,time;subprocess.Popen([sys.executable,'-I','-c',sys.argv[1],*sys.argv[2:]],"
          "creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0));time.sleep(600)")
TRACKER = ("import subprocess,sys,time;sys.path.insert(0,{agentd!r});from infra.platform import new_group_options,track_group;"
           "track_group(subprocess.Popen([sys.executable,'-I','-c',*sys.argv[1:]],stdin=subprocess.PIPE,**new_group_options()));"
           "time.sleep(600)")


def free(path):
    with open(path, "a", encoding="utf-8") as stream:
        try:
            lock_file(stream, blocking=False)
        except BlockingIOError:
            return False
        unlock_file(stream)
        return True


class GroupTests(unittest.TestCase):
    def test_end_group_allows_a_summary_then_forces_a_child_that_ignores_the_signal(self):
        if sys.platform == "win32":
            import win32api
            # Clear the inherited ignore flag before launch so the child's creation flags still matter.
            win32api.SetConsoleCtrlHandler(None, False)
        child = """import signal, sys, time
from pathlib import Path

def finish(*_):
    Path("summary").write_text("stopped", encoding="utf-8")
    sys.exit(0)

stop = signal.SIGINT if sys.platform == "win32" else signal.SIGTERM
signal.signal(stop, finish if sys.argv[1] == "handle" else signal.SIG_IGN)
Path("ready").touch()
while True:
    time.sleep(0.05)
"""
        for action, grace in (("handle", 3), ("ignore", 0.5)):
            with self.subTest(action), tempfile.TemporaryDirectory() as tmp:
                proc = start_group([sys.executable, "-I", "-c", child, action], cwd=tmp, stdin=subprocess.DEVNULL)
                try:
                    self.assertTrue(wait_for((Path(tmp) / "ready").exists, timeout=10))
                    start = time.monotonic()
                    end_group(proc, grace)
                    elapsed = time.monotonic() - start
                    code = proc.wait(timeout=5)
                    if action == "handle":
                        self.assertEqual((Path(tmp) / "summary").read_text(encoding="utf-8"), "stopped")
                        self.assertEqual(code, 0)
                        self.assertLess(elapsed, grace)
                    else:
                        self.assertGreaterEqual(elapsed, grace)
                        self.assertNotEqual(code, 0)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()
                    release_group(proc)

    def test_killing_the_group_ends_a_grandchild(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock, ready = Path(tmp) / ".lock", Path(tmp) / "ready"
            proc = subprocess.Popen([sys.executable, "-I", "-c", PARENT, HOLDER.format(agentd=str(AGENTD)), str(lock), str(ready)],
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                    **new_group_options())
            track_group(proc)
            try:
                self.assertTrue(wait_for(ready.exists, timeout=10), "grandchild never took the lock")
                self.assertFalse(free(lock))
                signal_group(proc, force=True)
                proc.wait(timeout=5)
                self.assertTrue(wait_for(lambda: free(lock), timeout=10), "grandchild outlived its group")
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                release_group(proc)

    def test_a_program_that_is_killed_takes_the_trees_it_tracks_along(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock, ready = Path(tmp) / ".lock", Path(tmp) / "ready"
            proc = subprocess.Popen([sys.executable, "-I", "-c", TRACKER.format(agentd=str(AGENTD)), PARENT,
                                     HOLDER.format(agentd=str(AGENTD)), str(lock), str(ready)], stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                self.assertTrue(wait_for(ready.exists, timeout=10), "grandchild never took the lock")
            finally:
                proc.kill()
                proc.wait()
            self.assertTrue(wait_for(lambda: free(lock), timeout=10), "grandchild outlived the program that tracked it")


class EnvironmentTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "the Windows Start menu")
    def test_the_start_menu_name_of_a_folder_window_leads_to_explorer(self):
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", EncodingWarning)  # pywin32 writes its gen_py cache with no encoding
            from win32com.client import Dispatch
        items = Dispatch("Shell.Application").NameSpace("shell:AppsFolder").Items()
        shown = next(item.Name for item in items if item.Path == "Microsoft.Windows.Explorer")
        self.assertEqual(start_menu_app_ids(shown.upper()), ["explorer.exe"])
        self.assertEqual(start_menu_app_ids("no such program"), [])

    @unittest.skipUnless(sys.platform == "win32", "the Windows Start menu")
    def test_a_start_menu_entry_leads_to_its_own_app_and_never_to_a_program_others_share(self):
        store_app = "Maker.Mail_8wekyb3d8bbwe!App"
        shared = os.path.join(os.environ["SystemRoot"], "System32", "cmd.exe")

        def item(name, path, target=None, arguments=None):
            properties = {"System.Link.TargetParsingPath": target, "System.Link.Arguments": arguments}
            return types.SimpleNamespace(Name=name, Path=path, ExtendedProperty=properties.get)
        items = [item("Mail", store_app), item("Web App", "Browser._crx_app", shared, "--app-id=app"), item("Shell", shared, shared)]
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", EncodingWarning)
            import win32com.client
        folder = types.SimpleNamespace(Items=lambda: items)
        with unittest.mock.patch.object(win32com.client, "Dispatch", lambda _: types.SimpleNamespace(NameSpace=lambda _: folder)):
            self.assertEqual([start_menu_app_ids(name) for name in ("mail", "web app", "shell")], [[store_app], [], ["cmd.exe"]])

    @unittest.skipUnless(sys.platform == "win32", "Windows desktop harness discovery")
    def test_windows_reg_path_and_store_data_and_cli_extensions(self):
        from infra.platform import acp_search_dirs, agent_cli_dirs
        from infra.platform import windows
        self.assertEqual(windows._clean_reg_path(r'"D:\Apps\DeepSeek Harness\DeepSeek Harness.exe",0', strip_icon_index=True),
                         Path(r"D:\Apps\DeepSeek Harness\DeepSeek Harness.exe"))
        self.assertEqual(windows._clean_reg_path(r"D:\Apps\DeepSeek Harness\DeepSeek Harness.exe,0", strip_icon_index=True),
                         Path(r"D:\Apps\DeepSeek Harness\DeepSeek Harness.exe"))
        self.assertEqual(windows._clean_reg_path(r"D:\Apps\DeepSeek\Uninstall DeepSeek.exe /currentuser"),
                         Path(r"D:\Apps\DeepSeek\Uninstall DeepSeek.exe"))
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "Local"
            custom = Path(tmp) / "CustomDSH"
            custom_cli = custom / "resources/runtime/cli/bin"
            custom_cli.mkdir(parents=True)
            msix_data = local / "Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude"
            msix_data.mkdir(parents=True)
            env = {k: v for k, v in os.environ.items() if k.upper() not in {
                "VOLTA_HOME", "SCOOP", "CHOCOLATEYINSTALL", "PNPM_HOME", "NVM_HOME", "NVM_SYMLINK", "FNM_DIR",
            }}
            env.update({"LOCALAPPDATA": str(local), "APPDATA": str(Path(tmp) / "Roaming")})
            with unittest.mock.patch.dict(os.environ, env, clear=True), \
                    unittest.mock.patch.object(windows, "_registry_uninstall_dirs", return_value=[custom]), \
                    unittest.mock.patch.object(windows, "_app_paths_exe", return_value=[]), \
                    unittest.mock.patch.object(windows, "store_app_folders", return_value=[]), \
                    unittest.mock.patch.object(windows.winreg, "OpenKey", side_effect=OSError("no key")):
                search = acp_search_dirs()
                self.assertIn(str(custom_cli), search)
                self.assertFalse(any("Library/pnpm" in p or "/Applications/" in p for p in search))
                self.assertEqual(windows.store_app_data_dirs(("Claude_", "Anthropic.Claude_"), Path("LocalCache/Roaming/Claude")),
                                 [msix_data])
                native, _ = agent_cli_dirs()
                self.assertIn((local / "Volta/bin", ".exe"), native)
                self.assertNotIn((local / "Volta/bin", ".cmd"), native)
                scoop = Path.home() / "scoop/shims"
                self.assertIn((scoop, ".exe"), native)
                self.assertIn((scoop, ".cmd"), native)

    @unittest.skipUnless(sys.platform == "win32", "Windows desktop launcher")
    def test_launch_desktop_app_covers_program_files_registry_and_msix(self):
        from infra.platform import windows
        rel = Path("Programs/DeepSeek Harness/DeepSeek Harness.exe")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            local, pf, custom = root / "Local", root / "ProgramFiles", root / "Custom"
            for base in (local, pf, custom):
                base.mkdir(parents=True)
            env = {**os.environ, "LOCALAPPDATA": str(local), "ProgramFiles": str(pf), "ProgramFiles(x86)": str(root / "PFx86")}
            with unittest.mock.patch.dict(os.environ, env, clear=True), \
                    unittest.mock.patch.object(windows.os, "startfile") as start:
                pf_exe = pf / "DeepSeek Harness/DeepSeek Harness.exe"
                pf_exe.parent.mkdir(parents=True)
                pf_exe.write_bytes(b"")
                self.assertTrue(windows.launch_desktop_app("com.deepseek.dsh", rel, display_names=("DeepSeek Harness",)))
                start.assert_called_with(pf_exe)
                pf_exe.unlink()

                custom_exe = custom / "DeepSeek Harness.exe"
                custom_exe.write_bytes(b"")
                with unittest.mock.patch.object(windows, "_registry_uninstall_dirs", return_value=[custom]), \
                        unittest.mock.patch.object(windows, "_app_paths_exe", return_value=[]):
                    self.assertTrue(windows.launch_desktop_app("com.deepseek.dsh", rel, display_names=("DeepSeek Harness",)))
                    start.assert_called_with(custom_exe)
                custom_exe.unlink()

                with unittest.mock.patch.object(windows, "_registry_uninstall_dirs", return_value=[]), \
                        unittest.mock.patch.object(windows, "_app_paths_exe", return_value=[]), \
                        unittest.mock.patch.object(windows, "_start_menu_launch_target", return_value="shell:AppsFolder\\DS.App!App"):
                    self.assertTrue(windows.launch_desktop_app("com.deepseek.dsh", rel, display_names=("DeepSeek Harness",)))
                    start.assert_called_with("shell:AppsFolder\\DS.App!App")


class PathTests(unittest.TestCase):
    def test_private_dir_refuses_a_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "real").mkdir()
            link_dir(Path(tmp) / "link", Path(tmp) / "real")
            with self.assertRaises(OSError):
                make_private_dir(Path(tmp) / "link")


class CliCommandTests(unittest.TestCase):
    def test_a_program_on_path_gets_every_argument_whole(self):
        with tempfile.TemporaryDirectory(prefix="Tom & Jerry ") as tmp:
            script = Path(tmp) / "show.py"
            script.write_text("import json, sys; print(json.dumps(sys.argv[1:]))", encoding="utf-8")
            (Path(tmp) / "bin").mkdir()
            program(Path(tmp) / "bin", "shown", script)
            table = json.dumps({"command": "D:\\Tom & Jerry\\p^y.exe", "args": ["D:\\100%PATH%\\", 'say "hi"']})
            args = [table, "D:\\a&b", "D:\\a^b", "%PATH%", "a|b>c<d", "!PATH!", "中文 目录", "end\\", ""]
            with unittest.mock.patch.dict(os.environ, {"PATH": f"{Path(tmp) / 'bin'}{os.pathsep}{os.environ['PATH']}"}):
                out = subprocess.run(cli_command(["shown", *args]), capture_output=True, check=True, timeout=30).stdout
                if sys.platform == "win32":
                    self.assertRaises(ValueError, cli_command, ["shown", "a\nb"])
        self.assertEqual(json.loads(out), args)

    @unittest.skipUnless(sys.platform == "win32", "cmd.exe")
    def test_a_terminal_runs_a_program_whatever_its_folder_is_called(self):
        for folder in ("plain", "a&b", "a^b", "a(b)", "a b", "a,b;c=d"):
            with self.subTest(folder), tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / folder).mkdir()
                path = Path(tmp) / folder / "shown.cmd"
                path.write_text("@echo ran %1", encoding="utf-8")
                out = subprocess.run(f'cmd.exe /d /s /c " {shell_quote(str(path))} login"', capture_output=True, timeout=30).stdout
                self.assertEqual(out.split(), [b"ran", b"login"])


class ConnectTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "named pipes")
    def test_a_second_client_of_a_taken_single_instance_pipe_fails_within_the_bound(self):
        import _winapi
        from infra.platform import connect_ipc
        import infra.platform.windows as windows
        address = rf"\\.\pipe\agentd-test-{os.getpid()}-{time.monotonic_ns()}"
        server = _winapi.CreateNamedPipe(address, _winapi.PIPE_ACCESS_DUPLEX | _winapi.FILE_FLAG_OVERLAPPED,
                                         _winapi.PIPE_WAIT, 1, 65536, 65536, 0, _winapi.NULL)
        self.addCleanup(_winapi.CloseHandle, server)
        first = connect_ipc(address)
        self.addCleanup(first.close)
        start = time.monotonic()
        with self.assertRaises(OSError):
            connect_ipc(address)
        self.assertLess(time.monotonic() - start, windows.PIPE_BUSY_WAIT_S + 5)

    @unittest.skipUnless(sys.platform == "win32", "named pipes")
    def test_a_request_whose_time_is_up_is_not_written(self):
        import _winapi
        import infra.platform.windows as windows
        address = rf"\\.\pipe\agentd-test-{os.getpid()}-{time.monotonic_ns()}"
        server = _winapi.CreateNamedPipe(address, _winapi.PIPE_ACCESS_DUPLEX, _winapi.PIPE_WAIT, 1, 65536, 65536, 0, _winapi.NULL)
        self.addCleanup(_winapi.CloseHandle, server)
        pipe = windows.connect_ipc_until(address, time.monotonic() + 5)
        self.addCleanup(pipe.close)
        pipe.deadline = time.monotonic()
        self.assertRaises(TimeoutError, pipe.send, b"click")
        self.assertEqual(_winapi.PeekNamedPipe(server)[0], 0)


class ApplicationsTests(unittest.TestCase):
    def test_a_packaged_windows_app_keeps_its_app_id_case_so_the_default_blacklist_hides_it(self):
        from infra.platform import launch
        from observation.blacklist import Blacklist
        aumid = "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App"
        out = subprocess.CompletedProcess([], 0, stdout=('[{"Name":"WhatsApp","AppID":"%s"}]' % aumid).encode())
        with unittest.mock.patch.object(launch.sys, "platform", "win32"), \
                unittest.mock.patch.dict(os.environ, {"SystemRoot": "C:\\Windows"}), \
                unittest.mock.patch.object(launch.subprocess, "CREATE_NO_WINDOW", 0, create=True), \
                unittest.mock.patch.object(launch.subprocess, "run", return_value=out):
            apps = list(launch.applications())
        self.assertEqual(apps, [("WhatsApp", aumid, aumid)])
        with tempfile.TemporaryDirectory() as tmp:
            self.assertTrue(Blacklist(Path(tmp) / "blacklist.json").hides({"app": "Chat", "bundle_id": apps[0][2]}))

    @unittest.skipUnless(sys.platform == "darwin", "macOS keeps these apps outside its Applications folder")
    def test_the_finder_and_the_archive_utility_can_be_opened(self):
        from infra.platform import launch
        self.assertLessEqual({"com.apple.finder", "com.apple.archiveutility"}, {bundle for _, _, bundle in launch.applications()})

    def test_a_mac_app_is_found_by_its_chinese_and_japanese_names(self):
        import plistlib
        from infra.platform import launch
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp).resolve()

            def bundle(name, ident):
                resources = home / "Applications" / name / "Contents/Resources"
                resources.mkdir(parents=True)
                (resources.parent / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": ident}))
                return resources

            # System apps keep every language in one binary table.
            bundle("Notes.app", "com.apple.Notes").joinpath("InfoPlist.loctable").write_bytes(plistlib.dumps({
                "LocProvenance": {}, "zh_CN": {"CFBundleDisplayName": "备忘录"}, "ja": {"CFBundleName": "メモ"},
                "de": {"CFBundleDisplayName": "Notizen"}}, fmt=plistlib.FMT_BINARY))
            res = bundle("WeChat.app", "com.tencent.xinWeChat")
            for lang, data in (("zh_CN", '/* name */\nCFBundleDisplayName = " 微信 ";\n"Other" = "x";\n'.encode("utf-16")),
                               ("ja", plistlib.dumps({"CFBundleName": "ウィーチャット"}, fmt=plistlib.FMT_BINARY)),
                               ("Base", b"\xff\xfe\x00\xd8"), ("fr", '"CFBundleName" = "WeChat FR";'.encode())):
                (res / f"{lang}.lproj").mkdir()
                (res / f"{lang}.lproj/InfoPlist.strings").write_bytes(data)
            (bundle("Copy.app", "com.example.copy") / "zh-Hans.lproj").mkdir()
            (home / "Applications/Copy.app/Contents/Resources/zh-Hans.lproj/InfoPlist.strings").write_text(
                '"CFBundleName" = "微信";', encoding="utf-8")
            with unittest.mock.patch.object(launch.sys, "platform", "darwin"), \
                    unittest.mock.patch.object(launch.Path, "home", return_value=home):
                apps = {(name, Path(path).name) for name, path, _ in launch.applications() if path.startswith(str(home))}
        self.assertEqual(apps, {("Notes", "Notes.app"), ("备忘录", "Notes.app"), ("メモ", "Notes.app"),
                                ("WeChat", "WeChat.app"), ("微信", "WeChat.app"), ("ウィーチャット", "WeChat.app"),
                                ("Copy", "Copy.app"), ("微信", "Copy.app")})
