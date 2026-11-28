"""A new package version is staged and its patch bumped only in agentic_complex_build/package_copy.py."""
from pathlib import Path
import re
import unittest

BUILD = Path(__file__).resolve().parents[2]/'agentic_complex_build'
OWN = re.compile(r'patch\s*\+\s*1|mkdtemp\(prefix=')


class OneDerivation(unittest.TestCase):
    def test_no_other_build_module_stages_a_package_or_bumps_its_patch(self):
        hits = [f'{path.relative_to(BUILD).as_posix()}:{number}: {line.strip()}'
                for path in sorted(BUILD.rglob('*.py')) if path.name != 'package_copy.py'
                for number, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1) if OWN.search(line)]
        self.assertEqual(hits, [], '\n'.join(['use package_copy.staged and bump_patch:', *hits]))


if __name__ == '__main__':
    unittest.main()
