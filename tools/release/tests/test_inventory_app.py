from pathlib import Path
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import inventory_app
from test_package_app import synthetic_electron_app

class InventoryNestedAppTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def app(self, name):
        """The synthetic Electron.app staged as Agentic Complex.app."""
        out = self.root / name / 'out'; out.mkdir(parents=True)
        app = out / 'Agentic Complex.app'
        shutil.copytree(synthetic_electron_app(self.root / name), app, symlinks=True)
        return app

    def test_an_electron_app_refuses_another_nested_app_or_a_missing_helper(self):
        for name, damage, error in [
                ('extra', lambda app: (app / 'Contents/Resources/Other.app/Contents').mkdir(parents=True),
                 'nested application remains: Contents/Resources/Other.app'),
                ('fifth helper', lambda app: (app / 'Contents/Frameworks/Electron Helper (Extra).app').mkdir(),
                 r'nested application remains: Contents/Frameworks/Electron Helper \(Extra\).app'),
                ('inside a helper', lambda app: (app / 'Contents/Frameworks/Electron Helper.app/Contents/Inner.app').mkdir(),
                 'nested application remains: Contents/Frameworks/Electron Helper.app/Contents/Inner.app'),
                ('missing', lambda app: shutil.rmtree(app / 'Contents/Frameworks/Electron Helper (GPU).app'),
                 r'Electron helper app missing: Contents/Frameworks/Electron Helper \(GPU\).app')]:
            with self.subTest(case=name):
                app = self.app(name); damage(app)
                with self.assertRaisesRegex(ValueError, '^' + error + '$'):
                    inventory_app.inventory(app)

if __name__ == '__main__':
    unittest.main()
