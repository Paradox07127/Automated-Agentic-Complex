import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from resource_store import ResourceRepository, clone_or_copy, link_or_copy


def pool(data):return Path('source/Files')/(hashlib.sha256(data).hexdigest()+'.bytes')


class ResourceStoreTests(unittest.TestCase):
    def test_clone_or_fallback_preserves_write_isolation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'original';source.write_bytes(b'original')
            result=clone_or_copy(source,root/'view')
            self.assertIn(result,['cloned','copied'])
            if sys.platform=='darwin':self.assertEqual(result,'cloned')
            self.assertNotEqual(source.stat().st_ino,(root/'view').stat().st_ino)
            (root/'view').write_bytes(b'edited')
            self.assertEqual(source.read_bytes(),b'original')

    def test_only_a_pool_file_is_reused_and_by_its_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);repo=ResourceRepository();name=pool(b'same')
            source=root/'import'/name;source.parent.mkdir(parents=True);source.write_bytes(b'same')
            other=root/'import'/'other.json';other.write_bytes(b'same')
            repo.materialize(source,root/'one'/name);repo.materialize(source,root/'two'/name)
            repo.materialize(other,root/'one'/'other.json');repo.materialize(other,root/'two'/'other.json')
            self.assertEqual(repo.stats['content_reuses'],1)
            self.assertEqual((root/'two'/name).read_bytes(),b'same')

    def test_non_apfs_fallback_and_symlink_refusal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'one';source.write_bytes(b'data')
            with patch('resource_store.sys.platform','linux'):
                self.assertEqual(clone_or_copy(source,root/'two'),'copied')
            (root/'link').symlink_to(source)
            with self.assertRaisesRegex(ValueError,'not_regular'):clone_or_copy(root/'link',root/'three')
            with self.assertRaisesRegex(ValueError,'destination_exists'):clone_or_copy(source,root/'two')

    def test_link_or_copy_off_windows_is_clone_or_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'one';source.write_bytes(b'data')
            with patch('resource_store.sys.platform','linux'):
                self.assertIn(link_or_copy(source,root/'two'),['cloned','copied'])
                self.assertEqual((root/'two').read_bytes(),b'data')
                self.assertNotEqual(source.stat().st_ino,(root/'two').stat().st_ino)
                (root/'link').symlink_to(source)
                with self.assertRaisesRegex(ValueError,'not_regular'):link_or_copy(root/'link',root/'three')
                with self.assertRaisesRegex(ValueError,'destination_exists'):link_or_copy(source,root/'two')

    def test_link_or_copy_on_windows_links_and_falls_back_to_a_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'one';source.write_bytes(b'data')
            with patch('resource_store.sys.platform','win32'):
                self.assertEqual(link_or_copy(source,root/'linked'),'linked')
                with patch('resource_store.os.link',side_effect=OSError(18,'cross-device')):
                    self.assertEqual(link_or_copy(source,root/'copied'),'copied')
            self.assertEqual(source.stat().st_ino,(root/'linked').stat().st_ino)
            self.assertNotEqual(source.stat().st_ino,(root/'copied').stat().st_ino)
            self.assertEqual((root/'copied').read_bytes(),b'data')

    def test_install_on_windows_links_content_already_installed_and_copies_the_import_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);repo=ResourceRepository();data=b'shared';name=pool(data)
            source=root/'import'/name;source.parent.mkdir(parents=True);source.write_bytes(data)
            with patch('resource_store.sys.platform','win32'):
                self.assertEqual(repo.materialize(source,root/'one'/name),'copied')
                self.assertEqual(repo.materialize(source,root/'two'/name),'linked')
            self.assertNotEqual(source.stat().st_ino,(root/'one'/name).stat().st_ino)
            self.assertEqual((root/'one'/name).stat().st_ino,(root/'two'/name).stat().st_ino)
            self.assertEqual(repo.stats['linked'],1)

    def test_a_stage_relocated_over_a_displaced_package_drops_what_the_displaced_one_held(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);repo=ResourceRepository();old,new=pool(b'old'),pool(b'new')
            installed=root/'packages'/'a';(installed/old).parent.mkdir(parents=True);(installed/old).write_bytes(b'old')
            repo.register(installed)
            source=root/'import'/new;source.parent.mkdir(parents=True);source.write_bytes(b'new')
            repo.materialize(source,root/'stage'/new)
            installed.rename(root/'displaced');(root/'stage').rename(installed);repo.relocate(root/'stage',installed)
            (root/'displaced'/old).unlink()
            again=root/'again'/old;again.parent.mkdir(parents=True);again.write_bytes(b'old')
            self.assertIn(repo.materialize(again,root/'b'/old),['cloned','copied'])
            self.assertEqual(repo.stats['content_reuses'],0)
            self.assertEqual((root/'b'/old).read_bytes(),b'old')

    def test_readonly_archived_input_produces_independently_writable_build_view(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'original';source.write_bytes(b'json');source.chmod(0o444)
            clone_or_copy(source,root/'view');(root/'view').write_bytes(b'rebased')
            self.assertEqual(source.read_bytes(),b'json')
            self.assertEqual(source.stat().st_mode & 0o777,0o444)

if __name__=='__main__':unittest.main()
