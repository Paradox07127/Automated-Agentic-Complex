"""gsv_mlx_server refuses command lines it cannot serve safely, before loading any model."""
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def run(*args):
    return subprocess.run([sys.executable, "-I", os.path.join(HERE, "gsv_mlx_server.py"), *args],
                          capture_output=True, text=True, timeout=60, cwd=os.path.dirname(HERE))


class CommandLineTest(unittest.TestCase):
    def test_a_lan_address_needs_a_token(self):
        result = run("--host", "0.0.0.0")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("--token", result.stderr)

    def test_only_the_metal_gpu_is_a_device(self):
        result = run("--device", "cpu")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("--device", result.stderr)

    def test_a_log_past_its_limit_moves_aside_as_it_starts(self):
        for size, moved in [(20 * 1024 * 1024 + 1, True), (1024, False)]:
            with tempfile.TemporaryDirectory() as logs:
                path = os.path.join(logs, "gsv_mlx_server.log")
                with open(path, "wb") as f:
                    f.truncate(size)
                result = run("--log-dir", logs, "--models", os.path.join(logs, "missing"), "--idle-unload", "0")
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(os.path.exists(path + ".1"), moved, size)
                self.assertEqual(os.path.getsize(path + ".1") if moved else os.path.getsize(path), size)
                if moved:
                    self.assertLess(os.path.getsize(path), 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
