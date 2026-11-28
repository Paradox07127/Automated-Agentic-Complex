from pathlib import Path
import subprocess
import sys
import unittest

GENERATE_ALL = Path(__file__).resolve().parents[3] / "protocol" / "tools" / "gen_all.py"


class GeneratedFilesTest(unittest.TestCase):
    def test_every_generated_file_matches_its_registry(self):
        run = subprocess.run([sys.executable, "-I", "-B", str(GENERATE_ALL), "--check"], capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(run.returncode, 0, f"{run.stdout}{run.stderr}regenerate: python3 -I protocol/tools/gen_all.py --write")


if __name__ == "__main__":
    unittest.main()
