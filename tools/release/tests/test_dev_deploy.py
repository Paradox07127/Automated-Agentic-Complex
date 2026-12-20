from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import dev_deploy


class DevDeployTests(unittest.TestCase):
    def test_pruning_keeps_the_current_deployment_and_unmanaged_directories(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        names = [f'20260101T00000{i}Z-abc' for i in range(4)]
        for name in names:
            (base / name).mkdir()
        for name in names[:3]:
            (base / name / dev_deploy.RECEIPT).touch()
        (base / 'notes').mkdir()
        dev_deploy.switch_current(base, names[0])
        dev_deploy.prune(base, keep=1)
        self.assertEqual((base / 'current').resolve(), (base / names[0]).resolve())
        self.assertEqual({p.name for p in base.iterdir()}, {names[0], names[2], names[3], 'current', 'notes'})
