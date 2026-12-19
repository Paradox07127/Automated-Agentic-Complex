"""infra.platform on the platform the tests run on: POSIX on the Mac, Windows on the Windows host."""
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))
from support import wait_for  # noqa: E402
from character_agent.harness.transport import runner_environment
from infra.platform import (child_environment, lock_file, make_private_dir, new_group_options, release_group,
                            signal_group, track_group, unlock_file)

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

    def test_closing_the_holder_releases_the_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".lock"
            fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
            lock_file(fd, blocking=False)
            self.assertFalse(free(path))
            os.close(fd)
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
    def test_runner_environment_starts_python_with_asyncio(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = runner_environment(tmp)
            result = subprocess.run([sys.executable, "-I", "-c", "import asyncio, socket, ssl, tempfile; print(tempfile.gettempdir())"],
                                    env=env, capture_output=True, text=True, encoding="utf-8", timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(Path(result.stdout.strip()).resolve(), (Path(tmp) / "tmp").resolve())

    @unittest.skipIf(sys.platform == "win32", "POSIX allowlist")
    def test_posix_allowlist_is_path_and_tmpdir(self):
        self.assertEqual(child_environment("/x/tmp"), {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR": "/x/tmp"})

    @unittest.skipUnless(sys.platform == "win32", "Windows allowlist")
    def test_windows_allowlist_keeps_what_child_processes_need(self):
        env = child_environment(r"C:\x\tmp")
        for key in ("SystemRoot", "SYSTEMDRIVE", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "COMSPEC"):
            self.assertEqual(env[key], os.environ[key], key)
        self.assertEqual((env["TEMP"], env["TMP"]), (r"C:\x\tmp", r"C:\x\tmp"))
        self.assertTrue(env["PATH"].lower().startswith(os.environ["SystemRoot"].lower() + "\\system32"))

    @unittest.skipUnless(sys.platform == "win32", "the Store package registry")
    def test_store_app_folders_match_the_package_name_prefix(self):
        import infra.platform.windows as windows
        packages = {"OpenAI.CodexPrimaryRuntime.v26_26.1119.907.0_x64__3k8sg7r9htsxt": r"C:\Apps\Runtime",
                    "OpenAI.Codex_26.1117.4957.0_x64__2p2nqsd0c76g0": r"C:\Apps\Codex"}
        class Key:
            def __init__(self, name=None): self.name = name
            def __enter__(self): return self
            def __exit__(self, *_): return False
        registry = type(sys)("winreg")
        registry.HKEY_CURRENT_USER = Key()
        registry.OpenKey = lambda parent, name: Key(name)
        registry.QueryInfoKey = lambda key: (len(packages), 0, 0)
        registry.EnumKey = lambda key, i: list(packages)[i]
        registry.QueryValueEx = lambda key, value: (packages[key.name], 1)
        with unittest.mock.patch.object(windows, "winreg", registry):
            self.assertEqual(windows.store_app_folders("OpenAI.Codex_"), [r"C:\Apps\Codex"])

    @unittest.skipIf(sys.platform == "win32", "POSIX has no Store packages")
    def test_posix_has_no_store_app_folders(self):
        from infra.platform import store_app_folders
        self.assertEqual(store_app_folders("OpenAI.Codex_"), [])


class PathTests(unittest.TestCase):
    def test_private_dir_is_created_again_without_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "a" / "state"
            make_private_dir(path)
            make_private_dir(path)
            (path / "f").write_text("x", encoding="utf-8")
            self.assertEqual((path / "f").read_text(encoding="utf-8"), "x")
            if sys.platform != "win32":
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)

    @unittest.skipIf(sys.platform == "win32", "creating a symlink needs a privilege on Windows")
    def test_private_dir_refuses_a_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "real").mkdir()
            (Path(tmp) / "link").symlink_to(Path(tmp) / "real")
            with self.assertRaises(OSError):
                make_private_dir(Path(tmp) / "link")


class ConnectTests(unittest.TestCase):
    def test_an_address_whose_socket_cannot_be_made_falls_through_to_the_next(self):
        import socket
        from infra.platform import connect_tcp
        with socket.create_server(("127.0.0.1", 0)) as server:
            port = server.getsockname()[1]
            candidates = [(socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("::1", port, 0, 0)),
                          (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", port))]
            make = socket.socket

            def no_ipv6(family=socket.AF_INET, *args):
                if family == socket.AF_INET6:
                    raise OSError("address family not supported")
                return make(family, *args)
            with unittest.mock.patch("socket.getaddrinfo", return_value=candidates), \
                    unittest.mock.patch("socket.socket", no_ipv6):
                with connect_tcp(("localhost", port), 5) as sock:
                    self.assertEqual(sock.getpeername()[:2], ("127.0.0.1", port))

    @unittest.skipUnless(sys.platform == "win32", "named pipes")
    def test_a_pipe_that_stays_busy_times_out(self):
        import _winapi
        import infra.platform.windows as windows
        busy = OSError(None, "All pipe instances are busy", None, _winapi.ERROR_PIPE_BUSY)
        with unittest.mock.patch.object(windows, "PIPE_BUSY_WAIT_S", 0.05), \
                unittest.mock.patch.object(windows._winapi, "CreateFile", side_effect=busy), \
                unittest.mock.patch.object(windows._winapi, "WaitNamedPipe") as wait:
            with self.assertRaises(TimeoutError):
                windows.connect_ipc(r"\\.\pipe\agentd-test-busy")
        self.assertTrue(wait.called)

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


class MachineWordTests(unittest.TestCase):
    """The prompts name the machine she runs on: a Mac on macOS, a computer on Windows."""

    def test_prompts_name_this_platforms_machine(self):
        import infra.platform as platform
        from character_agent import turn_context
        from tool_gateway import computer_toolset
        expected = ("这台电脑", "the user's computer") if sys.platform == "win32" else ("这台 Mac", "the user's Mac")
        self.assertEqual((platform.THIS_MACHINE, platform.USER_MACHINE), expected)
        self.assertIn(platform.USER_MACHINE, turn_context.LORE_LABELS["fanon"])
        self.assertIn(platform.USER_MACHINE, computer_toolset.SYSTEM.splitlines()[0])


class PowerTests(unittest.TestCase):
    @unittest.skipIf(sys.platform == "win32", "pmset is macOS's; Windows reads GetSystemPowerStatus")
    def test_pmset_names_the_power_source_and_a_mac_without_a_battery_draws_ac(self):
        from infra.platform.posix import parse_pmset_batt
        laptop_ac = ("Now drawing from 'AC Power'\n"
                     " -InternalBattery-0 (id=4653155)\t100%; charged; 0:00 remaining present: true\n")
        laptop_battery = ("Now drawing from 'Battery Power'\n"
                          " -InternalBattery-0 (id=4653155)\t87%; discharging; 5:12 remaining present: true\n")
        desktop = "Now drawing from 'AC Power'\n"
        self.assertIs(parse_pmset_batt(laptop_ac), True)
        self.assertIs(parse_pmset_batt(laptop_battery), False)
        self.assertIs(parse_pmset_batt(desktop), True)
        self.assertIsNone(parse_pmset_batt(""))

    def test_the_answer_is_read_again_only_after_a_minute(self):
        import infra.platform as platform
        reads, now = [True, False], [1000.0]
        with unittest.mock.patch.object(platform, "read_ac_power", side_effect=reads.pop), \
                unittest.mock.patch.object(platform, "_ac_power", [None, None]):
            self.assertIs(platform.on_ac_power(clock=lambda: now[0]), False)
            now[0] += 59
            self.assertIs(platform.on_ac_power(clock=lambda: now[0]), False)
            now[0] += 2
            self.assertIs(platform.on_ac_power(clock=lambda: now[0]), True)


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

    def test_a_mac_bundle_with_a_broken_info_plist_is_skipped(self):
        from infra.platform import launch
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            for name, body in (("Broken", b"<?xml version=\"1.0\"?><plist><dict><key>CFBundle"),
                               ("Good", b"<?xml version=\"1.0\"?><plist><dict><key>CFBundleIdentifier</key>"
                                        b"<string>com.example.good</string></dict></plist>")):
                (home / "Applications" / (name + ".app") / "Contents").mkdir(parents=True)
                (home / "Applications" / (name + ".app") / "Contents/Info.plist").write_bytes(body)
            with unittest.mock.patch.object(launch.sys, "platform", "darwin"), \
                    unittest.mock.patch.object(launch.Path, "home", return_value=home):
                apps = [a for a in launch.applications() if a[1].startswith(str(home))]
        self.assertEqual(apps, [("Good", str(home / "Applications/Good.app"), "com.example.good")])


if __name__ == "__main__":
    unittest.main()
