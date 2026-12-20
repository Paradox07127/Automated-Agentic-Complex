"""gsv_mlx_server refuses command lines it cannot serve safely, before loading any model."""
import os
import subprocess
import sys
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


if __name__ == "__main__":
    unittest.main()
