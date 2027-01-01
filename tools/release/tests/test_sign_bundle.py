import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "tools/platform/sign_bundle.sh"
SIGN = ["--force", "--timestamp=none", "--sign", "Test Identity"]
ENTITLEMENTS = ROOT / "app/packaging/entitlements"
DEVELOPER_ID = "Developer ID Application: Test Identity"
HELPERS = {"": "helper", " (GPU)": "helper-gpu", " (Renderer)": "helper-renderer", " (Plugin)": "helper-plugin"}


class SignBundleTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="test-sign-bundle-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.log = self.root / "codesign.jsonl"
        self.log.write_text("", encoding="utf-8")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        codesign = bin_dir / "codesign"
        codesign.write_text(f"#!{sys.executable}\n" + """
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
with open(os.environ["CODESIGN_LOG"], "a") as log:
    log.write(json.dumps(args) + "\\n")
# Make accidental file signing observable without calling real codesign.
if args[0] == "--force" and Path(args[-1]).is_file():
    with open(args[-1], "ab") as target:
        target.write(b"\\nfake signature\\n")
if args[0] == "-d":
    print("designated => fake requirement")
""", encoding="utf-8")
        codesign.chmod(0o755)
        self.env = dict(os.environ, PATH=str(bin_dir) + os.pathsep + os.environ["PATH"],
                        CODESIGN_LOG=str(self.log), AAC_SIGN_IDENTITY=SIGN[-1], LC_ALL="C")

    def macho(self, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy("/usr/bin/true", path)
        return path

    def bundle(self, path, exe="main"):
        self.macho(path / "Contents/MacOS" / exe)
        (path / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": exe}))
        return path

    def electron_app(self):
        app = self.bundle(self.root / "Agentic Complex.app", "AgenticComplex")
        contents = app / "Contents"
        self.macho(contents / "MacOS/AgenticComplexMetalAvatar")
        self.macho(contents / "MacOS/ac-helper")
        framework = contents / "Frameworks/Electron Framework.framework"
        version = framework / "Versions/A"
        self.macho(version / "Electron Framework")
        self.macho(version / "Libraries/libffmpeg.dylib")
        self.macho(version / "Helpers/chrome_crashpad_handler")
        (version / "Resources").mkdir()
        (version / "Resources/Info.plist").write_bytes(plistlib.dumps({
            "CFBundleExecutable": "Electron Framework", "CFBundlePackageType": "FMWK"}))
        (framework / "Versions/Current").symlink_to("A")
        for name in ("Electron Framework", "Libraries", "Helpers", "Resources"):
            (framework / name).symlink_to("Versions/Current/" + name)
        for suffix in HELPERS:
            self.bundle(contents / f"Frameworks/Agentic Complex Helper{suffix}.app", f"Agentic Complex Helper{suffix}")
        self.bundle(contents / "XPCServices/local.example.preview.xpc", "AgenticComplexMetalPreview")
        self.macho(contents / "Resources/app/dist/native/preview.node")
        (contents / "Resources/app/dist/main.mjs").write_text("", encoding="utf-8")
        self.macho(contents / "Resources/components/harness.pi/payload/node/bin/node")
        return app

    def electron_payloads(self):
        python = self.root / "runtime.python/payload"
        self.macho(python / "bin/python3.12")
        (python / "bin/python3").symlink_to("python3.12")
        (python / "bin/python3.12-config").write_text("#!/bin/sh\n", encoding="utf-8")
        self.macho(python / "lib/python3.12/lib-dynload/_ssl.cpython-312-darwin.so")
        node = self.macho(self.root / "harness.pi/payload/node/bin/node").parents[2]
        return python, node, self.electron_app()

    def sign(self, *args, identity=SIGN[-1]):
        result = subprocess.run(["bash", str(SCRIPT), *map(str, args)], cwd=self.root,
                                env=dict(self.env, AAC_SIGN_IDENTITY=identity), capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]
        return result, calls

    def test_app_preserves_component_sha256(self):
        app = self.bundle(self.root / "Example.app")
        component = self.macho(app / "Contents/Resources/components/runtime/payload/bin/python")
        helper = self.macho(app / "Contents/MacOS/helper")
        before = hashlib.sha256(component.read_bytes()).hexdigest()
        helper_before = hashlib.sha256(helper.read_bytes()).hexdigest()

        self.sign(app)

        self.assertEqual(hashlib.sha256(component.read_bytes()).hexdigest(), before,
                         "app signing changed component bytes")
        self.assertNotEqual(hashlib.sha256(helper.read_bytes()).hexdigest(), helper_before)

    def test_developer_id_adds_runtime_timestamp_and_entitlements_per_executable(self):
        python, node, app = self.electron_payloads()
        contents = app / "Contents"
        frameworks = contents / "Frameworks"
        helpers = [frameworks / f"Agentic Complex Helper{suffix}.app" for suffix in HELPERS]
        framework = frameworks / "Electron Framework.framework"

        self.sign("--payload", python, identity=DEVELOPER_ID)
        self.sign("--payload", node, identity=DEVELOPER_ID)
        _, calls = self.sign(app, identity=DEVELOPER_ID)

        granted = {python / "bin/python3.12": "python", node / "node/bin/node": "node",
                   contents / "MacOS/ac-helper": "ac-helper", contents / "MacOS/AgenticComplexMetalAvatar": "renderer",
                   app: "main", **{helper: name for helper, name in zip(helpers, HELPERS.values())}}
        signs = calls[:-2]
        self.assertTrue(all(call[call.index("--options") + 1] == "runtime" and "--timestamp" in call
                            and call[call.index("--sign") + 1] == DEVELOPER_ID for call in signs))
        self.assertEqual({Path(call[-1]): call[call.index("--entitlements") + 1] for call in signs if "--entitlements" in call},
                         {path: str(ENTITLEMENTS / (name + ".plist")) for path, name in granted.items()})
        order = [Path(call[-1]) for call in signs]
        self.assertLess(order.index(framework / "Versions/A/Electron Framework"), order.index(framework))
        self.assertTrue(all(order.index(helper) < order.index(app) for helper in helpers))
        self.assertEqual(order[-1], app)
        for path in granted.values():
            self.assertTrue((ENTITLEMENTS / (path + ".plist")).is_file(), path)

    @unittest.skipUnless(shutil.which("codesign"), "needs codesign")
    def test_ad_hoc_signs_an_electron_shaped_app_that_verifies_strictly(self):
        app = self.electron_app()
        env = dict(self.env, PATH=os.environ["PATH"], AAC_SIGN_IDENTITY="-")

        result = subprocess.run(["bash", str(SCRIPT), str(app)], env=env, capture_output=True, text=True, encoding="utf-8", errors="replace")

        self.assertEqual(result.returncode, 0, result.stderr)
        verify = subprocess.run(["codesign", "--verify", "--strict", "--deep", str(app)], capture_output=True, text=True, encoding="utf-8", errors="replace")
        self.assertEqual(verify.returncode, 0, verify.stderr)

    def test_a_payload_it_cannot_read_whole_is_an_error(self):
        folder, file = self.root / "folder", self.root / "file"
        for payload in (folder, file):
            self.macho(payload / "bin/tool")
            self.macho(payload / "lib/library.dylib")
        for closed in (folder / "lib", file / "lib/library.dylib"):
            closed.chmod(0)
            self.addCleanup(closed.chmod, 0o755)
        for root in (folder, file, self.root / "missing"):
            with self.subTest(root=root.name):
                result = subprocess.run([str(SCRIPT), "--payload", str(root)], env=self.env, capture_output=True,
                                        encoding="utf-8")
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertNotIn("signed", result.stdout)

    def test_entitlements_lint_and_never_request_get_task_allow(self):
        files = sorted(ENTITLEMENTS.glob("*.plist"))
        for path in files:
            with self.subTest(path=path.name):
                lint = subprocess.run(["plutil", "-lint", str(path)], capture_output=True, text=True, encoding="utf-8", errors="replace")
                self.assertEqual(lint.returncode, 0, lint.stdout + lint.stderr)
                self.assertNotIn("com.apple.security.get-task-allow", plistlib.loads(path.read_bytes()))


if __name__ == "__main__":
    unittest.main()
