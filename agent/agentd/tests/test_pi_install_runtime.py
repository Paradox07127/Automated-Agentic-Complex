import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import pi_install_runtime

PI = pi_install_runtime.PI


class InstallEnvironmentTest(unittest.TestCase):
    def test_npm_gets_the_variables_node_needs_on_windows(self):
        seen = {}

        def run(command, env, **_):
            seen.update(env)
            raise RuntimeError("stop after npm is started")

        windows = {"SystemRoot": r"C:\Windows", "APPDATA": r"C:\A", "LOCALAPPDATA": r"C:\L",
                   "TEMP": r"C:\T", "TMP": r"C:\T", "USERPROFILE": r"C:\U", "SECRET_TOKEN": "x"}
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, windows), \
                mock.patch.object(pi_install_runtime.subprocess, "run", run):
            with self.assertRaises(RuntimeError):
                pi_install_runtime.install_runtime(Path(tmp) / "out", Path(__file__).resolve(), platform="win32-x64")
        # Windows reports os.environ keys in upper case.
        seen = {key.upper(): value for key, value in seen.items()}
        for key in ("SystemRoot", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "USERPROFILE"):
            self.assertEqual(seen.get(key.upper()), windows[key], key)
        self.assertNotIn("SECRET_TOKEN", seen)

    def test_the_documented_command_needs_no_platform(self):
        with tempfile.TemporaryDirectory() as tmp:
            done = subprocess.run([sys.executable, "-I", pi_install_runtime.__file__, "--destination", tmp + "/out",
                                   "--npm", "npm"], capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.assertNotIn("--platform", done.stderr)
        self.assertIn("npm_executable_required", done.stderr)

    def test_notices_ship_the_bytes_their_hashes_name(self):
        notice = b"Copyright \xa9 Example\r\n\r\nPermission is granted.\r\n"
        with tempfile.TemporaryDirectory() as tmp:
            source, destination = Path(tmp) / "source", Path(tmp) / "out"
            source.mkdir()
            for name in ("package.json", "dependencies.json", "RUNTIME.md"):
                (source / name).write_text("{}", encoding="utf-8")
            (source / "package-lock.json").write_text(json.dumps(
                {"packages": {"": {}, "node_modules/example": {"version": "1.0.0"}}}), encoding="utf-8")

            def npm_ci(*_, **__):
                package = destination / "node_modules/example"
                package.mkdir(parents=True)
                (package / "package.json").write_text(json.dumps({"name": "example", "version": "1.0.0"}), encoding="utf-8")
                (package / "LICENSE").write_bytes(notice)
            with mock.patch.object(pi_install_runtime.subprocess, "run", npm_ci), \
                    mock.patch.object(pi_install_runtime, "bundle_runtime"):
                manifest = pi_install_runtime.install_runtime(destination, Path(__file__).resolve(), platform="darwin-arm64",
                                                              source=source)
            self.assertIn(notice, (destination / pi_install_runtime.LICENSES).read_bytes())
        self.assertEqual(manifest["packages"][0]["license_files"],
                         [{"name": "LICENSE", "sha256": hashlib.sha256(notice).hexdigest()}])


class BundleTest(unittest.TestCase):
    def tree(self, root, missing=None):
        for relative in [*(PI + "/" + name for name in pi_install_runtime.PI_OWN), *pi_install_runtime.KEPT,
                         PI + "/dist/index.js"]:
            if relative != missing:
                (root / relative).parent.mkdir(parents=True, exist_ok=True)
                (root / relative).write_text(relative, encoding="utf-8")

    @staticmethod
    def esbuild(command, **_):
        out = Path(next(arg for arg in command if arg.startswith("--outdir="))[len("--outdir="):])
        out.mkdir(exist_ok=True)
        (out / ("index.js" if "--splitting" in command else "codemode-worker.js")).write_text("bundle", encoding="utf-8")

    def test_a_rerun_starts_from_empty_scratch_directories(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(pi_install_runtime.subprocess, "run", self.esbuild):
            root = Path(tmp)
            self.tree(root)
            for stale in (".bundle/chunk-stale.js", ".kept/node_modules/stale/package.json"):
                (root / stale).parent.mkdir(parents=True, exist_ok=True)
                (root / stale).write_text("stale", encoding="utf-8")
            pi_install_runtime.bundle_runtime(root, "darwin-arm64")
            self.assertEqual(sorted(p.name for p in (root / PI / "dist").iterdir()), ["codemode-worker.js", "index.js"])
            self.assertFalse((root / "node_modules/stale").exists())

    def test_a_missing_runtime_file_stops_the_bundle(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(pi_install_runtime.subprocess, "run", self.esbuild):
            self.tree(Path(tmp), missing="node_modules/quickjs-wasi/quickjs.wasm")
            with self.assertRaises(FileNotFoundError):
                pi_install_runtime.bundle_runtime(Path(tmp), "darwin-arm64")


if __name__ == "__main__":
    unittest.main()
