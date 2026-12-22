"""infra.platform on the platform the tests run on: POSIX on the Mac, Windows on the Windows host."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
import warnings

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))
from support import link_dir, program, wait_for  # noqa: E402
from infra.platform import (child_environment, cli_command, lock_file, make_private_dir, new_group_options, release_group,
                            signal_group, start_menu_programs, track_group, unlock_file)

# Holds an exclusive lock on argv[1] until killed; writes argv[2] once it holds it.
HOLDER = ("import sys,time;sys.path.insert(0,{agentd!r});from infra.platform import lock_file;"
          "f=open(sys.argv[1],'a',encoding='utf-8');lock_file(f);open(sys.argv[2],'w',encoding='utf-8').close();time.sleep(600)")
# Starts HOLDER as its own child, so killing the group must reach a grandchild.
PARENT = ("import subprocess,sys,time;subprocess.Popen([sys.executable,'-I','-c',sys.argv[1],*sys.argv[2:]],"
          "creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0));time.sleep(600)")



def free(path):
    with open(path, "a", encoding="utf-8") as stream:
        try:
            lock_file(stream, blocking=False)
        except BlockingIOError:
            return False
        unlock_file(stream)
        return True


class LockTests(unittest.TestCase):
    def test_a_held_lock_refuses_a_second_open_until_unlocked(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".lock"
            with open(path, "a", encoding="utf-8") as first:
                lock_file(first)
                self.assertFalse(free(path))
                unlock_file(first)
                self.assertTrue(free(path))


class GroupTests(unittest.TestCase):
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


class EnvironmentTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "the Windows Start menu")
    def test_the_start_menu_name_of_a_folder_window_leads_to_explorer(self):
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", EncodingWarning)  # pywin32 writes its gen_py cache with no encoding
            from win32com.client import Dispatch
        items = Dispatch("Shell.Application").NameSpace("shell:AppsFolder").Items()
        shown = next(item.Name for item in items if item.Path == "Microsoft.Windows.Explorer")
        self.assertEqual(start_menu_programs(shown.upper()), ["explorer.exe"])
        self.assertEqual(start_menu_programs("no such program"), [])

    @unittest.skipUnless(sys.platform == "win32", "the Windows Start menu")
    def test_the_start_menu_lists_with_no_com_cache_yet_under_encoding_warnings(self):
        with tempfile.TemporaryDirectory() as tmp:
            code = ("import sys;sys.path.insert(0,sys.argv[1]);from infra.platform import start_menu_programs;"
                    "print(start_menu_programs('no such program'))")
            result = subprocess.run([sys.executable, "-I", "-X", "warn_default_encoding", "-W", "error::EncodingWarning",
                                     "-c", code, str(AGENTD)], capture_output=True, text=True, encoding="utf-8",
                                    timeout=60, env={**os.environ, "TEMP": tmp, "TMP": tmp})
            self.assertEqual((result.returncode, result.stdout.strip()), (0, "[]"), result.stderr)

    @unittest.skipUnless(sys.platform == "win32", "Windows allowlist")
    def test_windows_allowlist_keeps_what_child_processes_need(self):
        env = child_environment(r"C:\x\tmp")
        for key in ("SystemRoot", "SYSTEMDRIVE", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "COMSPEC"):
            self.assertEqual(env[key], os.environ[key], key)
        self.assertEqual((env["TEMP"], env["TMP"]), (r"C:\x\tmp", r"C:\x\tmp"))
        self.assertTrue(env["PATH"].lower().startswith(os.environ["SystemRoot"].lower() + "\\system32"))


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


if __name__ == "__main__":
    unittest.main()
