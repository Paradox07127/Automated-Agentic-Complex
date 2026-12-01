"""The same package feeds the app roster, persona and native runtime catalog."""
from contextlib import redirect_stderr, redirect_stdout
import copy
import errno
from io import StringIO
import os
import hashlib
import json
import shutil
import stat
import subprocess
from pathlib import Path, PureWindowsPath
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import character_library
import character_tool
from character_library import Library, Package, PackageError, write_json, export_package, relative
from infra.platform import lock_file


def fixture(root, cid="fixture", voice=False, weapon=False, portrait=False, background=False, vulkan=False, pool=(), metallib=False,
            scene=None, inventory_roles=False):
    """pool: the bytes of each file of the source manifest's Files/ pool; metallib: the program library names a Metal artifact."""
    root.mkdir(parents=True)
    inventory = []
    def blob(path, value):
        data = value if isinstance(value, bytes) else (json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n").encode()
        p = root / path; p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(data)
        ref = dict(file=path, sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data))
        inventory.append(ref); return ref
    card = blob("persona/card.json", {"name": cid, "identity": "a real fixture", "personality": "calm",
        "relationship": "colleague", "knowledge": {"knows": "the supplied facts", "does_not_know": "unsupplied facts"},
        "tone_rules": [], "catchphrases": [], "do_dont": [], "canon": "fixture", "markers": "",
        "examples": [], "post_history_instructions": "stay grounded"})
    lore = blob("persona/lore.json", {"budget_tokens": 500, "entries": []})
    game = blob("game-data/profile.json", {"id": cid, "source_character_id": "chr_9999_" + cid,
        "name": cid, "fields": [{"key": "faction", "label": "阵营", "value": None,
                                   "source": "fixture-table/row"}]})
    head = blob("ui/head.png", {"fixture": "image bytes are opaque to inventory"})
    art = blob("ui/portrait.png", {"fixture": "portrait bytes are opaque to inventory"}) if portrait else None
    backdrop = blob("ui/background.png", {"fixture": "background bytes are opaque to inventory"}) if background else None
    runtime_files = []
    def component(path, value):
        ref = blob("runtime/" + path, value); runtime_files.append(dict(ref, file=path)); return dict(ref, file=path)
    source = component("source.json", {"schema": "endfield-native-character-manifest-v1", "draws": []})
    graph = component("graph.json", {"schema": "metal-frame-graph-v1", "manifest_sha256": source["sha256"]})
    appearances=[{"id":"default"}]+([{"id":"armed"}] if weapon else [])
    animation={}
    if weapon:
        palette=component("animation/palette.json",{"meshes":[{"mesh":"body"},{"mesh":"weapon","appearances":["armed"]}]})
        animation={"palette_contract":dict(palette,file="palette.json")}
    pack = component("pack.json", {"schema": "endfield-character-pack/v1", "id": cid,
                                  "render": {"manifest": source}, "appearances": appearances,"animation":animation})
    archive = component("actor.json", {"schema": "metal-actor-source-export-v1", "clips": [{"name": "idle"}]})
    programs = [{"library": dict(component("artifacts/program.metallib", b"metal program bytes"), file="artifacts/program.metallib")}] if metallib else []
    library = component("programs.json", {"schema": "metal-program-library-v1", "programs": programs})
    lighting = component("lighting.json", {"schema": "metal-product-lighting/v1"})
    frame = {"vulkan_frame": component("vulkan/frame.bin", {"schema": "vulkan_frame"})} if vulkan else {}
    for data in pool: component("Files/" + hashlib.sha256(data).hexdigest() + ".bytes", data)
    shared_scene = {} if scene is None else {"scene": {"objects": component("scene/objects.json", scene)}}
    if inventory_roles:
        runtime_files = [dict(ref, roles=["declared_resource"]) for ref in runtime_files]
    native = blob("runtime/bundle.json", {"schema": "metal-native-character-bundle/v1", "characters": [dict(
        id=cid, default_clip="idle", default_appearance="default", presentation=pack, actor_archive=archive,
        source=source, library=library, graph=graph, lighting=lighting, **frame)], "files": runtime_files, **shared_scene})
    doc = dict(schema="endfield-character-definition", schema_version=1, game="arknights_endfield",
        id=cid, version="1.0.0", source_identity=dict(character_id="chr_9999_" + cid, snapshot="fixture-v1"),
        display=dict(name={"zh-Hans": cid}), aliases=[], components=dict(
            render=dict(native_bundle=native), persona=dict(card=card, lore=lore), game_data=game, ui=dict(head=head)),
        capabilities=["render.default", "motion.idle", "motion.preview", "persona.dialogue", "game_data.basic", "ui.assets"],
        inventory=[dict(ref, roles=["package_resource"]) for ref in inventory] if inventory_roles else inventory)
    if voice: doc["components"]["voice"] = dict(character=cid, language="zh")
    if portrait:
        doc['components']['ui']['portrait']=art
        doc['capabilities'].append('ui.portrait')
    if background:
        doc['components']['ui']['background']=backdrop
        doc['capabilities'].append('ui.background')
    if weapon:
        doc['components']['render']['weapon_visibility']=dict(shown_appearance='armed',hidden_appearance='default',meshes=['weapon'])
        doc['capabilities'].append('render.weapon_toggle')
    write_json(root / "character.json", doc)
    return doc


def text_fixture(root, cid="aide", *, personality="brief"):
    """A package with only a persona: no render, game_data or ui components."""
    root.mkdir(parents=True)
    inventory = []
    def blob(path, value):
        data = (json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n").encode()
        p = root / path; p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(data)
        ref = dict(file=path, sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data))
        inventory.append(ref); return ref
    card = blob("persona/card.json", {"name": cid, "identity": "a desktop helper", "personality": personality,
        "relationship": "assistant", "knowledge": {"knows": "the supplied facts", "does_not_know": "unsupplied facts"},
        "tone_rules": [], "catchphrases": [], "do_dont": [], "canon": "fixture", "markers": "",
        "examples": [], "post_history_instructions": "stay brief"})
    lore = blob("persona/lore.json", {"budget_tokens": 500, "entries": []})
    doc = dict(schema="endfield-character-definition", schema_version=1, id=cid, version="1.0.0",
        source_identity=dict(character_id=cid, snapshot="handwritten-1"), display=dict(name={"zh-Hans": cid}),
        aliases=[], components=dict(persona=dict(card=card, lore=lore)), capabilities=["persona.dialogue"],
        inventory=inventory)
    write_json(root / "character.json", doc)
    return doc


def check_progress(test, lines, order=None):
    """A tool's progress lines: fractions from 0 to 1, never decreasing; stages in order when order is given."""
    test.assertTrue(lines and all(line["event"] == "progress" for line in lines), lines)
    fractions = [line["fraction"] for line in lines]
    test.assertEqual((fractions[0], fractions[-1]), (0, 1)); test.assertEqual(fractions, sorted(fractions))
    if order: positions = [order.index(line["stage"]) for line in lines]; test.assertEqual(positions, sorted(positions))


def tool_command(script, *args, timeout=None):
    # The app's argv and cwd for an agentd tool; the release agentic-complex-python adds -I -B.
    agentd = Path(__file__).resolve().parents[1]
    argv = [sys.executable, "-I", "-B", str(agentd / script), *args]
    return subprocess.run(argv, cwd=agentd, capture_output=True, text=True, encoding="utf-8", timeout=timeout)


class CharacterLibraryTests(unittest.TestCase):
    def host(self, reject=False):
        host = self.root / "host"
        host.write_text("#!" + sys.executable + "\nimport json, pathlib, sys\n"
            "assert sys.argv[1] == '--validate-pack'\n"
            "manifest = pathlib.Path(sys.argv[2])\n"
            "assert json.loads(manifest.read_text())['schema'] == 'metal-native-character-bundle/v1'\n"
            + ("print('pack_rejected: fixture pack SHA mismatch', file=sys.stderr)\nsys.exit(78)\n" if reject else ""), encoding="utf-8")
        host.chmod(0o700)
        return host

    def install_command(self, source, library, host=None):
        args = ["install", str(source), "--library", str(library.root)]
        if host is not None: args += ["--validate-with", str(host)]
        return tool_command("character_tool.py", *args)

    def test_prune_skips_the_whole_sweep_while_a_writer_or_staged_import_is_active(self):
        library = Library(self.root / "character-libraries/seed-fixture")
        text_fixture(self.root / "alder", "alder")
        library.install(self.root / "alder")
        text_fixture(self.root / "birch", "birch")
        archive = self.root / "birch.endfield-character"
        export_package(self.root / "birch", archive)
        stale = library.root / ".install-abandoned"
        stale.mkdir()

        def expect_busy():
            reply = tool_command("character_tool.py", "prune", "--catalog", str(library.root / "current.json"), timeout=5)
            self.assertEqual(reply.returncode, 0, reply.stderr)
            self.assertEqual(json.loads(reply.stdout), {"status": "busy"})
            self.assertIn("library writer or import active", reply.stderr)
            self.assertTrue(stale.is_dir())

        with (library.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            expect_busy()

        def progress(stage, fraction):
            if stage == "read" and fraction == 0:
                expect_busy()
                # The catalog lock stays free during staging and native validation.
                with (library.root / ".lock").open("a", encoding="utf-8") as second:
                    lock_file(second, blocking=False)

        library.import_path(archive, progress=progress)
        self.assertEqual([p.id for p in library.packages()], ["alder", "birch"])
        self.assertEqual(Library.prune(library.root / "current.json", self.fail), "pruned")
        self.assertFalse(stale.exists())
        self.assertEqual(list(library.root.glob(".importing-*")), [])

    def test_prune_preserves_previous_generation_until_current_catalog_directory_is_synced(self):
        library = Library(self.root / "character-libraries/seed-fixture")
        catalog = library.root / "current.json"
        fixture(self.root / "first", "alder")
        newer = fixture(self.root / "second", "alder")
        newer["version"] = "1.1.0"
        write_json(self.root / "second/character.json", newer)
        before = library.install(self.root / "first")
        previous = library.root / before["characters"][0]["definition"]["file"]
        previous_native = library.root / before["native_bundle"]["file"]
        library.upgrade(self.root / "second", library.package("alder").sha256)
        published = catalog.read_bytes()
        reported = []

        with mock.patch.object(character_library, "sync_directory", side_effect=OSError("disk I/O error")) as sync:
            self.assertEqual(Library.prune(catalog, reported.append), "skipped")
            sync.assert_called_once_with(library.root)
        self.assertTrue(previous.is_file())
        self.assertTrue(previous_native.is_file())
        self.assertIn("catalog directory sync failed", reported[0])
        self.assertEqual(catalog.read_bytes(), published)

        self.assertEqual(Library.prune(catalog, self.fail), "pruned")
        self.assertFalse(previous.exists())
        self.assertFalse(previous_native.exists())
        self.assertEqual(catalog.read_bytes(), published)
        self.assertEqual(library.package("alder").version, "1.1.0")

    def test_prune_collects_abandoned_owned_stages_and_honors_the_closed_lease_and_retry_boundary(self):
        library = Library(self.root / "character-libraries/seed-fixture")
        text_fixture(self.root / "alder", "alder")
        library.install(self.root / "alder")
        script = ("from pathlib import Path; import os, sys; sys.path.insert(0, sys.argv[1]); "
                  "from character_library import Library\n"
                  "with Library(Path(sys.argv[2]))._import_stage() as stage:\n"
                  "    (stage / 'fixture').write_bytes(b'staged payload')\n"
                  "    os._exit(17)\n")
        child = subprocess.run([sys.executable, "-I", "-B", "-c", script,
                                str(Path(character_library.__file__).parent), str(library.root)], timeout=5)
        self.assertEqual(child.returncode, 17)
        [stage] = library.root.glob(".importing-*")
        payload, lease = stage / "payload", stage / "lease"
        self.assertTrue(lease.is_file())
        reported = []
        real = shutil.rmtree

        def file_open_on_windows(path, *args, **kwargs):
            if path == payload:
                with lease.open("r+b") as handle:
                    lock_file(handle, blocking=False)
                raise PermissionError("fixture scanner still holds staged payload")
            return real(path, *args, **kwargs)

        with mock.patch.object(character_library.shutil, "rmtree", file_open_on_windows):
            self.assertEqual(Library.prune(library.root / "current.json", reported.append), "pruned")
        self.assertTrue(lease.is_file())
        self.assertTrue((payload / "fixture").is_file())
        self.assertEqual(len(reported), 1)
        self.assertIn("fixture scanner still holds staged payload", reported[0])
        self.assertEqual(Library.prune(library.root / "current.json", self.fail), "pruned")
        self.assertFalse(stage.exists())
        self.assertEqual(library.package("alder").id, "alder")

    def test_prune_cli_leaves_an_external_or_linked_library_without_writing_a_lock(self):
        library = Library(self.root / "external-library")
        root = library.root / "packages/alder/1.0.0"
        text_fixture(root, "alder")
        before = library.publish([Package(root)])
        stale = library.root / ".replaced-fixture"
        stale.mkdir()
        roots = [library.root]
        if sys.platform != "win32":
            linked = self.root / "character-libraries/seed-linked"
            linked.parent.mkdir()
            linked.symlink_to(library.root, target_is_directory=True)
            roots.append(linked)
        for root in roots:
            with self.subTest(root=root.name):
                reply = tool_command("character_tool.py", "prune", "--catalog", str(root / "current.json"), timeout=5)
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertEqual(json.loads(reply.stdout), {"status": "skipped"})
                self.assertFalse((library.root / ".lock").exists())
                self.assertTrue(stale.is_dir())
                self.assertEqual(library.snapshot(), before)

    def test_prune_keeps_current_flat_and_full_digest_owners_and_ambiguous_or_linked_paths(self):
        library = Library(self.root / "character-libraries/seed-fixture")
        flat = library.root / "packages/alder"
        full_digest = library.root / "packages/birch" / ("1.0.0-" + "a" * 64)
        text_fixture(flat, "alder")
        fixture(full_digest, "birch")
        library.publish([Package(flat), Package(full_digest)])
        current = library.snapshot()
        linked = library.root / "packages/linked"
        stale = library.root / "packages/birch/0.9.0"
        legacy = library.root / ".import-legacy"
        unowned = library.root / (".importing-" + "a" * 32)
        reparse = library.root / (".importing-" + "b" * 32)
        for path in (linked, stale, legacy, unowned, reparse):
            path.mkdir()
            (path / "fixture").write_bytes(b"keep or collect according to ownership")
        (reparse / "lease").write_bytes(b"")
        old_native = library.root / ("native-" + "0" * 64 + ".json")
        old_native.write_bytes(b"obsolete")
        lstat = Path.lstat

        def windows_reparse(path, *args, **kwargs):
            info = lstat(path, *args, **kwargs)
            if path in (linked, reparse):
                return SimpleNamespace(st_mode=info.st_mode, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
            return info

        with mock.patch.object(Path, "lstat", windows_reparse):
            self.assertEqual(Library.prune(library.root / "current.json", self.fail), "pruned")
        self.assertEqual(library.snapshot(), current)
        self.assertEqual([p.id for p in library.packages()], ["alder", "birch"])
        self.assertFalse(old_native.exists())
        self.assertFalse(stale.exists())
        for path in (linked, legacy, unowned, reparse):
            self.assertTrue((path / "fixture").is_file())

    def test_tool_runs_under_isolated_mode_as_the_installer_launches_it(self):
        result = tool_command("character_tool.py", "--help")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("install", result.stdout)

    def test_archive_members_stay_under_windows_staging(self):
        stage = PureWindowsPath("C:/staging")
        self.assertEqual((stage / relative("poses/idle.json")).relative_to(stage).as_posix(), "poses/idle.json")
        for name in ("D:/poses/idle.json", "C:idle.json", "//host/share/idle.json",
                     "/poses/idle.json", r"poses\..\idle.json"):
            with self.subTest(name=name), self.assertRaises(PackageError):
                stage / relative(name)

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_host_rejected_import_leaves_revision_entries_and_files_unchanged(self):
        library = Library(self.root / "library")
        first = self.root / "first"; fixture(first, "one"); library.install(first)
        snapshot, entries = library.snapshot(), library.entries()
        files = {p.relative_to(library.root): p.read_bytes() for p in library.root.rglob("*") if p.is_file()}
        source = self.root / "source"; fixture(source)
        archive = self.root / "fixture.endfield-character"; export_package(source, archive)
        for path in (source, archive):
            with self.subTest(path=path):
                result = self.install_command(path, library, self.host(reject=True))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("pack_rejected: fixture pack SHA mismatch", result.stderr)
                self.assertEqual(library.snapshot(), snapshot)
                self.assertEqual(library.entries(), entries)
                self.assertEqual({p.relative_to(library.root): p.read_bytes() for p in library.root.rglob("*") if p.is_file()}, files)

    def test_import_without_host_fails_without_installing(self):
        source = self.root / "source"; fixture(source)
        for host in (None, self.root / "missing-host"):
            with self.subTest(host=host):
                library = Library(self.root / "library")
                result = self.install_command(source, library, host)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("host executable", result.stderr)
                self.assertEqual(library.entries(), [])
                self.assertFalse(library.root.exists())

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_host_accepted_import_installs_from_private_stage(self):
        source = self.root / "source"; fixture(source)
        host = self.host()
        with host.open("a", encoding="utf-8") as stream:
            stream.write("assert manifest.parent != pathlib.Path(" + repr(str(source / "runtime")) + ")\n")
        library = Library(self.root / "library")
        result = self.install_command(source, library, host)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([x['id'] for x in library.entries()], ['fixture'])

    def test_optional_portrait_is_verified_and_capability_must_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'role';doc=fixture(root,portrait=True)
            self.assertIn('portrait',Package(root).components['ui'])
            doc['capabilities'].remove('ui.portrait');write_json(root/'character.json',doc)
            with self.assertRaisesRegex(PackageError,'portrait_capability_mismatch'):Package(root)
            doc['capabilities'].append('ui.portrait');write_json(root/'character.json',doc)
            (root/'ui/portrait.png').write_bytes(b'changed')
            with self.assertRaises(PackageError):Package(root)

    def test_optional_background_is_verified_and_capability_must_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'role';doc=fixture(root,background=True)
            self.assertIn('background',Package(root).components['ui'])
            doc['capabilities'].remove('ui.background');write_json(root/'character.json',doc)
            with self.assertRaisesRegex(PackageError,'background_capability_mismatch'):Package(root)
            doc['capabilities'].append('ui.background');write_json(root/'character.json',doc)
            (root/'ui/background.png').write_bytes(b'changed')
            with self.assertRaises(PackageError):Package(root)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_silent_character_installs_without_tts_and_native_roster_matches(self):
        src = self.root / "source"; fixture(src)
        library = Library(self.root / "library"); result = library.install(src)
        entry = library.entries()[0]
        self.assertEqual(entry["id"], "fixture")
        self.assertFalse(entry["voice_enabled"])
        self.assertEqual(result["revision"], library.snapshot()["revision"])
        self.assertEqual(Package(entry["root"]).card()["name"], entry["name"])
        native = json.loads((library.root / library.snapshot()["native_bundle"]["file"]).read_text(encoding="utf-8"))
        self.assertEqual([x["id"] for x in native["characters"]], [entry["id"]])
        for ref in native["files"]:
            self.assertEqual(hashlib.sha256((library.root / ref["file"]).read_bytes()).hexdigest(), ref["sha256"])

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_archive_roundtrip_and_bad_archive_leave_catalog_unchanged(self):
        src = self.root / "source"; fixture(src)
        archive = self.root / "fixture.endfield-character"; export_package(src, archive)
        library = Library(self.root / "library"); host = self.host(); snapshot = library.import_path(archive, validate_with=host)
        self.assertEqual(library.entries()[0]["id"], "fixture")
        for filename in ("../escape.json", "/absolute.json", "plugin.py", "character.json"):
            bad = self.root / "bad.endfield-character"
            with zipfile.ZipFile(bad, "w") as zip:
                zip.writestr("character.json", "{}")
                zip.writestr(filename, "{}")
            with self.assertRaises((PackageError, ValueError)): library.import_path(bad, validate_with=host)
            self.assertEqual(library.snapshot(), snapshot)

    def test_immutable_snapshot_and_append_during_repository_lifetime(self):
        from brain.characters import Repository
        from brain.parser import parse_command
        library = Library(self.root / "library")
        src = self.root / "first"; fixture(src, "one", voice=True); library.install(src)
        self.assertEqual(list(library.root.glob("catalog-*.json")), [])
        repository = Repository(library.root / "current.json")
        (library.root / "frozen.json").write_bytes((library.root / "current.json").read_bytes())
        frozen = Repository(library.root / "frozen.json")
        self.assertEqual(repository.voice("one"), ("one", "zh"))
        src = self.root / "third"; fixture(src, "three"); library.install(src)
        self.assertEqual(repository.ids(), ["one", "three"])
        self.assertEqual(frozen.ids(), ["one"])
        self.assertIsNone(repository.voice("three"))
        self.assertEqual(parse_command("three，停下", names=repository.names()), {"action": "stop"})

    def test_concurrent_first_read_verifies_one_catalog_and_package(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        from unittest.mock import patch
        from brain.characters import Repository

        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        repository = Repository(library.root / "current.json")
        barrier = Barrier(4)
        def load(_):
            barrier.wait(timeout=5)
            return repository.package("one")

        with patch.object(Library, "snapshot", autospec=True, side_effect=Library.snapshot) as snapshot:
            with ThreadPoolExecutor(4) as workers:
                packages = list(workers.map(load, range(4)))
        self.assertEqual(snapshot.call_count, 1)
        self.assertTrue(all(p is packages[0] for p in packages))

    def test_an_unchanged_catalog_is_not_hashed_or_parsed_again(self):
        from unittest.mock import patch
        from brain.characters import Repository
        library = Library(self.root / "library")
        for cid in ("one", "two"):
            src = self.root / cid; fixture(src, cid); library.install(src)
        repository = Repository(library.root / "current.json")
        self.assertEqual(repository.names(), ["one", "two"])
        with patch("hashlib.sha256", wraps=hashlib.sha256) as sha, patch("json.loads", wraps=json.loads) as loads, \
                patch("copy.deepcopy", wraps=copy.deepcopy) as deepcopy:
            self.assertEqual(repository.names(), ["one", "two"])
            self.assertEqual(deepcopy.call_count, 0)
            self.assertEqual(repository.load_card("one")["name"], "one")
        self.assertEqual((sha.call_count, loads.call_count), (0, 0))
        card = repository.load_card("one"); card["name"] = "changed by a caller"
        self.assertEqual(repository.load_card("one")["name"], "one")
        definition = next(p for p in library.packages() if p.id == "two").root / "character.json"
        definition.write_bytes(definition.read_bytes() + b" ")
        with self.assertRaisesRegex(PackageError, "definition_sha_mismatch"):
            repository.names()

    def test_names_include_i18n_and_parser_prefix_names_tracks_catalog_reload(self):
        from brain import characters, parser
        library = Library(self.root / "library")
        src = self.root / "one"; doc = fixture(src, "one")
        card_path = src / "persona/card.json"
        card_doc = json.loads(card_path.read_text(encoding="utf-8"))
        card_doc["i18n"] = {"en": {"name": "OneEN"}, "ja": {"name": "OneJA"}}
        card_bytes = (json.dumps(card_doc, ensure_ascii=False, sort_keys=True) + "\n").encode()
        card_path.write_bytes(card_bytes)
        ref = dict(file="persona/card.json", sha256=hashlib.sha256(card_bytes).hexdigest(), byte_count=len(card_bytes))
        doc["components"]["persona"]["card"] = ref
        doc["inventory"] = [r for r in doc["inventory"] if r["file"] != ref["file"]] + [ref]
        write_json(src / "character.json", doc)
        library.install(src)
        repository = characters.Repository(library.root / "current.json")
        self.assertEqual(repository.names(), ["one", "OneEN", "OneJA"])
        with mock.patch.object(characters, "_DEV", repository):
            self.assertEqual(parser.parse_command("OneEN, stop"), {"action": "stop"})
            src2 = self.root / "two"; fixture(src2, "two"); library.install(src2)
            self.assertEqual(repository.names(), ["one", "OneEN", "OneJA", "two"])
            self.assertEqual(parser.parse_command("two，停下"), {"action": "stop"})

    def test_names_follow_a_card_that_changed_after_they_were_read(self):
        from brain.characters import Repository
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        repository = Repository(library.root / "current.json")
        self.assertEqual(repository.names(), ["one"])
        path = repository.card_path("one")
        # The same length, which is all Package.resolve checks.
        before = path.read_bytes(); after = before.replace(b'"name": "one"', b'"name": "uno"', 1)
        self.assertNotEqual(after, before)
        path.write_bytes(after)
        os.utime(path, ns=(path.stat().st_atime_ns, path.stat().st_mtime_ns + 1_000_000))
        self.assertEqual(repository.names(), ["uno"])

    def test_persona_and_revision_follow_a_same_path_reinstall_with_preserved_mtime(self):
        from brain.characters import Repository

        library = Library(self.root / "library")
        first, second = self.root / "first", self.root / "second"
        text_fixture(first)
        definition = text_fixture(second, personality="stern")
        card = second / "persona/card.json"
        digest = definition["components"]["persona"]["card"]["sha256"]
        same_mtime = (first / "persona/card.json").stat()
        os.utime(card, ns=(same_mtime.st_atime_ns, same_mtime.st_mtime_ns))

        result = self.install_command(first, library, sys.executable)
        self.assertEqual(result.returncode, 0, result.stderr)
        repositories = [Repository(library.root / "current.json", isolate_damage=isolated) for isolated in (False, True)]
        for repository in repositories:
            self.assertEqual(repository.load_card("aide")["personality"], "brief")
        installed = repositories[0].card_path("aide")
        old_stamp = installed.stat()

        removed = tool_command("character_tool.py", "remove", "aide", "--library", str(library.root))
        self.assertEqual(removed.returncode, 0, removed.stderr)
        result = self.install_command(second, library, sys.executable)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(repositories[0].card_path("aide"), installed)
        # macOS clones preserve the source mtime. Keep the regression deterministic on other filesystems too.
        if installed.stat().st_mtime_ns != old_stamp.st_mtime_ns:
            os.utime(installed, ns=(old_stamp.st_atime_ns, old_stamp.st_mtime_ns))
        self.assertEqual(installed.stat().st_mtime_ns, old_stamp.st_mtime_ns)
        self.assertEqual(installed.stat().st_size, old_stamp.st_size)
        for repository in repositories:
            self.assertEqual(repository.load_card("aide")["personality"], "stern")
            with mock.patch.object(Path, "read_bytes", side_effect=AssertionError("revision reread the parsed card")):
                self.assertEqual(repository.revision("aide"), digest[:12])

    def test_only_available_current_persona_generations_keep_cached_bytes(self):
        from brain.characters import Repository

        library = Library(self.root / "library")
        first, second, sibling = (self.root / name for name in ("first", "second", "sibling"))
        text_fixture(first)
        definition = text_fixture(second, personality="careful")
        definition["version"] = "2.0.0"
        write_json(second / "character.json", definition)
        text_fixture(sibling, "bravo")
        library.install(first)
        library.install(sibling)
        repositories = [Repository(library.root / "current.json", isolate_damage=flag) for flag in (False, True)]
        old_packages = [repository.package("aide") for repository in repositories]
        old_card, sibling_card = (repositories[0].card_path(cid) for cid in ("aide", "bravo"))
        for repository in repositories:
            self.assertEqual(repository.load_card("aide")["personality"], "brief")
            repository.load_card("bravo")
            self.assertEqual(set(repository._cards), {old_card, sibling_card})
        sibling_caches = [repository._cards[sibling_card] for repository in repositories]

        library.upgrade(second, old_packages[0].sha256)
        new_card = repositories[0].card_path("aide")
        self.assertNotEqual(new_card, old_card)
        self.assertTrue(old_card.is_file())  # Upgrade leaves the previous generation for startup cleanup.
        for repository, previous, sibling_cache in zip(repositories, old_packages, sibling_caches):
            self.assertEqual(repository.load_card("aide")["personality"], "careful")
            self.assertEqual(set(repository._cards), {new_card, sibling_card})
            self.assertIs(repository._cards[sibling_card], sibling_cache)
            self.assertEqual(repository._read_package_card(previous)[1]["personality"], "brief")
            self.assertNotIn(old_card, repository._cards)

        library.remove("aide")
        for repository, previous, sibling_cache in zip(repositories, old_packages, sibling_caches):
            self.assertEqual(repository.ids(), ["bravo"])
            with self.assertRaisesRegex(PackageError, "missing_or_escaping_file"):
                repository._read_package_card(previous)
            self.assertEqual(set(repository._cards), {sibling_card})
            self.assertIs(repository._cards[sibling_card], sibling_cache)

    def test_live_import_cannot_change_an_existing_character_generation(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); first = library.install(src)
        src2 = self.root / "update"; d = fixture(src2, "one"); d["version"] = "2.0.0"; write_json(src2 / "character.json", d)
        with self.assertRaisesRegex(PackageError, "character_installed_requires_replace"): library.install(src2)
        self.assertEqual(library.snapshot(), first)

    def upgrade_source(self, name, version, snapshot="fixture-v2"):
        source = self.root / name; doc = fixture(source, "one")
        doc["version"] = version; doc["source_identity"]["snapshot"] = snapshot
        write_json(source / "character.json", doc)
        return source

    def test_replace_with_a_newer_version_points_the_catalog_at_its_version_directory_and_removes_the_old_one(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        self.assertTrue((library.root / "packages/one/1.0.0/character.json").is_file())
        snapshot = library.install(self.upgrade_source("update", "1.2.116"), replace=True)
        self.assertEqual([row["definition"]["file"] for row in snapshot["characters"]], ["packages/one/1.2.116/character.json"])
        self.assertEqual(sorted(p.name for p in (library.root / "packages/one").iterdir()), ["1.2.116"])
        self.assertEqual(library.package("one").version, "1.2.116")

    def test_an_older_version_or_other_content_of_the_same_version_replaces_the_installed_one_only_with_replace(self):
        library = Library(self.root / "library")
        library.install(self.upgrade_source("installed", "1.1.0"))
        older, same = self.upgrade_source("older", "1.0.9"), self.upgrade_source("same", "1.1.0", snapshot="fixture-v3")
        for source, reason, version in ((same, "same_version_different_content", "1.1.0"),
                                        (older, "character_installed_requires_replace", "1.0.9")):
            with self.subTest(version=version, replace=False):
                before = library.snapshot()
                with self.assertRaisesRegex(PackageError, reason): library.install(source)
                self.assertEqual(library.snapshot(), before)
            with self.subTest(version=version, replace=True):
                snapshot = library.install(source, replace=True)
                self.assertEqual(snapshot["characters"][0]["definition"]["sha256"], Package(source).sha256)
                self.assertEqual([p for p in (library.root / "packages/one").iterdir()], [library.package("one").root])
                Package(library.package("one").root)
        self.assertEqual([p.name for p in library.root.iterdir() if p.name.startswith(".")], [".lock"])

    def test_a_directory_left_under_the_version_with_other_content_gives_way_to_the_install(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        library.upgrade(self.upgrade_source("update", "1.0.1"), library.package("one").sha256)
        source = self.upgrade_source("again", "1.0.0", snapshot="fixture-v3")
        library.install(source, replace=True)
        self.assertEqual(library.package("one").sha256, Package(source).sha256)
        self.assertEqual(sorted(p.name for p in (library.root / "packages/one").iterdir()), ["1.0.0"])

    def test_a_same_version_replace_that_fails_to_publish_leaves_the_installed_package_loadable(self):
        library = Library(self.root / "library")
        library.install(self.upgrade_source("installed", "1.1.0")); before = library.snapshot()
        same = self.upgrade_source("same", "1.1.0", snapshot="fixture-v3")
        with mock.patch.object(Library, "publish", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full"): library.install(same, replace=True)
        reread = Library(library.root)
        self.assertEqual(reread.snapshot(), before)
        self.assertEqual(reread.package("one").sha256, Package(self.root / "installed").sha256)
        Package(reread.package("one").root)

    def test_reinstalling_a_retained_version_installs_the_verified_bytes_not_the_retained_ones(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        library.upgrade(self.upgrade_source("update", "1.0.1"), library.package("one").sha256)
        retained = library.root / "packages/one/1.0.0/runtime/lighting.json"; data = retained.read_bytes()
        retained.unlink(); retained.write_bytes(b"x" * len(data))
        # A new Library, as each tool process has.
        library = Library(library.root); library.install(src, replace=True)
        installed = library.package("one")
        self.assertEqual((installed.root / "runtime/lighting.json").read_bytes(), data)
        Package(installed.root)

    def test_one_library_replaces_a_version_in_place_twice(self):
        library = Library(self.root / "library")
        first, other = self.upgrade_source("first", "1.1.0"), self.upgrade_source("other", "1.1.0", snapshot="fixture-v3")
        for source in (first, other, first):
            library.install(source, replace=True)
            self.assertEqual(library.package("one").sha256, Package(source).sha256)
        self.assertEqual([p for p in (library.root / "packages/one").iterdir()], [library.package("one").root])

    def test_check_reports_the_relation_to_the_installed_package_and_writes_nothing(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        # A picked folder of packages gives its archives and package folders, by name; a picked package folder is itself one.
        folder = self.root / "batch"; folder.mkdir()
        archive = folder / "a-newer.endfield-character"; export_package(self.upgrade_source("newer", "1.0.1"), archive)
        two = folder / "b-two"; fixture(two, "two")
        (folder / "c-empty").mkdir(); (folder / "readme.txt").write_text("", encoding="utf-8")
        picked = [self.upgrade_source("older", "0.9.0"), src, self.upgrade_source("other", "1.0.0"), self.root / "notes.txt"]
        (self.root / "notes.txt").write_text("not a package", encoding="utf-8")
        files = {p: p.read_bytes() for p in library.root.rglob("*") if p.is_file()}
        # One check per version of `one`: a pick with several keeps only the highest
        # (test_check_refuses_all_but_the_highest_version_of_one_character_in_a_pick).
        rows = []
        for sources in [[folder], *[[p] for p in picked]]:
            result = tool_command("character_tool.py", "check", *map(str, sources), "--library", str(library.root))
            self.assertEqual(result.returncode, 0, result.stderr)
            rows += json.loads(result.stdout)
        self.assertEqual([row["source"] for row in rows], [str(s) for s in [archive, two, *picked]])
        self.assertEqual([(row.get("id"), row.get("relation"), row.get("incoming_version"), row.get("installed_version")) for row in rows],
                         [("one", "newer", "1.0.1", "1.0.0"), ("two", "new", "1.0.0", None), ("one", "older", "0.9.0", "1.0.0"),
                          ("one", "same", "1.0.0", "1.0.0"), ("one", "same_version_different_content", "1.0.0", "1.0.0"),
                          (None, None, None, None)])
        self.assertEqual((rows[1]["name"], rows[-1]["error"]), ("two", "unsupported_package_file: " + str(self.root / "notes.txt")))
        self.assertEqual({p: p.read_bytes() for p in library.root.rglob("*") if p.is_file()}, files)

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_install_command_replaces_only_with_replace(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        source = self.upgrade_source("update", "1.0.1")
        refused = self.install_command(source, library, self.host())
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("character_installed_requires_replace", refused.stderr)
        result = tool_command("character_tool.py", "install", str(source), "--library", str(library.root),
                              "--validate-with", str(self.host()), "--replace")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(library.package("one").root, library.root / "packages/one/1.0.1")

    def test_remove_drops_the_character_from_the_catalog_and_deletes_only_its_package(self):
        library = Library(self.root / "library")
        for cid in ("one", "two"):
            src = self.root / cid; fixture(src, cid, voice=True); library.install(src)
        self.assertEqual(library.snapshot()["default_character"], "one")
        snapshot = library.remove("one")
        self.assertEqual([row["id"] for row in snapshot["characters"]], ["two"])
        self.assertEqual(snapshot["default_character"], "two")
        self.assertFalse((library.root / "packages/one").exists())
        # Its files may be links to the same blobs as another package's: the other package still verifies.
        Package(library.package("two").root)
        with self.assertRaisesRegex(PackageError, "unknown_character"): library.remove("one")

    def test_removing_the_last_character_leaves_an_empty_library(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        snapshot = library.remove("one")
        self.assertEqual(snapshot["characters"], [])
        self.assertNotIn("default_character", snapshot)
        self.assertEqual(Library(library.root).entries(), [])

    def test_reimport_repairs_only_the_damaged_package_even_with_the_same_definition(self):
        library = Library(self.root / 'library')
        source = self.root / 'source'; fixture(source, 'one'); library.install(source)
        sibling = self.root / 'sibling'; fixture(sibling, 'two'); before = library.install(sibling)
        old = library.package('one').root
        (old / 'persona/card.json').write_bytes(b'{')
        self.assertEqual(library.package('two').id, 'two')
        check = tool_command('character_tool.py', 'check', str(source), '--library', str(library.root))
        self.assertEqual(json.loads(check.stdout)[0]['relation'], 'damaged')
        with self.assertRaisesRegex(PackageError, 'character_installed_requires_replace'):
            library.install(source)
        with mock.patch.object(Library, 'publish', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                Library(library.root).install(source, replace=True)
        self.assertEqual(library.snapshot(), before)
        self.assertEqual((old / 'persona/card.json').read_bytes(), b'{')
        archive = self.root / 'one.endfield-character'; export_package(source, archive)
        installed = tool_command('character_tool.py', 'install', str(archive), '--library', str(library.root),
                                 '--validate-with', str(self.host()), '--replace', '--repair')
        self.assertEqual(installed.returncode, 0, installed.stderr)
        repaired = library.snapshot()
        self.assertNotEqual(repaired['revision'], before['revision'])
        self.assertEqual(repaired['characters'][1], before['characters'][1])
        self.assertEqual(repaired['default_character'], 'one')
        self.assertFalse(old.exists())
        self.assertEqual(Package(library.package('one').root).sha256, Package(source).sha256)
        self.assertEqual(library.check(source)['relation'], 'same')

    def test_remove_damaged_requires_explicit_selection_and_leaves_other_files_and_cleanup_untouched(self):
        library = Library(self.root / 'library')
        for cid in ('one', 'two'):
            source = self.root / cid; fixture(source, cid); library.install(source)
        old = library.package('one').root
        retained = old.parent / '0.9.0'; retained.mkdir(); (retained / 'keep').write_bytes(b'keep')
        old.joinpath('character.json').unlink()
        other_intent = library.uninstall_path('two')
        write_json(other_intent, {'intent': 'existing-record'})
        with self.assertRaisesRegex(PackageError, 'missing_or_escaping_file'):
            library.remove('one')
        selected, = library.damaged_entries()
        with self.assertRaisesRegex(PackageError, 'invalid_package'):
            library.remove('two', damaged_selection=selected['selection'])
        snapshot = library.remove('one', damaged_selection=selected['selection'])
        self.assertEqual([row['id'] for row in snapshot['characters']], ['two'])
        self.assertEqual(snapshot['default_character'], 'two')
        self.assertEqual((retained / 'keep').read_bytes(), b'keep')
        self.assertEqual(library.package('two').id, 'two')
        self.assertTrue(other_intent.exists())
        self.assertFalse(library.uninstall_path('one').exists())

    def two_damaged_packages(self, root):
        library = Library(root / 'library')
        for cid in ('alpha', 'bravo', 'cedar'):
            source = root / cid
            if cid == 'cedar':
                text_fixture(source, cid)
            else:
                definition = fixture(source, cid, vulkan=True, scene={'objects': []}, inventory_roles=True)
                definition['aliases'] = [f'{cid}_alias']
                write_json(source / 'character.json', definition)
            library.install(source)
        packages = {cid: library.package(cid) for cid in ('alpha', 'bravo', 'cedar')}
        for cid in ('alpha', 'bravo'):
            card = packages[cid].resolve(packages[cid].card_ref)
            card.unlink()
            card.write_bytes(b'{')
        selection = next(row['selection'] for row in library.damaged_entries() if row['id'] == 'alpha')
        return Library(library.root), library.snapshot(), packages, selection

    def test_single_repair_or_removal_preserves_a_damaged_sibling_and_scene(self):
        for remove in (False, True):
            with self.subTest(remove=remove):
                root = self.root / str(remove)
                library, old, packages, selection = self.two_damaged_packages(root)
                preserved = {file: file.read_bytes() for cid in ('bravo', 'cedar')
                             for file in packages[cid].root.rglob('*') if file.is_file()}
                intent = library.uninstall_path('bravo')
                write_json(intent, {'intent': 'unrelated'})
                if remove:
                    removed = tool_command('character_tool.py', 'remove', 'alpha', '--library', str(library.root),
                                           '--damaged-selection', selection)
                    self.assertEqual(removed.returncode, 0, removed.stderr)
                    new = library.snapshot()
                else:
                    new = library.install(root / 'alpha', replace=True, repair=True)
                    self.assertEqual(library.package('alpha').sha256, packages['alpha'].sha256)
                self.assertEqual(new['characters'][-2:], old['characters'][-2:])
                self.assertEqual({file: file.read_bytes() for file in preserved}, preserved)
                self.assertFalse(packages['alpha'].root.exists())
                self.assertEqual([row['id'] for row in library.damaged_entries()], ['bravo'])
                self.assertEqual(new['default_character'], 'bravo' if remove else 'alpha')
                if not remove:
                    with self.assertRaisesRegex(PackageError, 'selected package is no longer damaged'):
                        library.remove('alpha', damaged_selection=selection)
                self.assertEqual(json.loads(intent.read_bytes())['intent'], 'unrelated')
                self.assertFalse(library.uninstall_path('alpha').exists())
                native = json.loads((library.root / new['native_bundle']['file']).read_bytes())
                self.assertEqual([row['id'] for row in native['characters']], ['bravo'] if remove else ['alpha', 'bravo'])
                scene = native['scene']['objects']
                indexed_scene = next(ref for ref in native['files'] if ref['file'] == scene['file'])
                self.assertEqual(indexed_scene, dict(scene, roles=['declared_resource']))
                self.assertTrue(all(ref['roles'] == ['declared_resource'] for ref in native['files']))
                self.assertEqual(scene['file'].split('/')[1], 'bravo' if remove else 'alpha')
                self.assertEqual(hashlib.sha256((library.root / scene['file']).read_bytes()).hexdigest(), scene['sha256'])

    def test_damaged_packages_do_not_block_installing_replacing_or_removing_another_character(self):
        for operation in ('add', 'replace', 'remove'):
            with self.subTest(operation=operation):
                root = self.root / operation
                library, before, packages, _ = self.two_damaged_packages(root)
                damaged = {cid: {file: file.read_bytes() for file in packages[cid].root.rglob('*') if file.is_file()}
                           for cid in ('alpha', 'bravo')}
                if operation == 'add':
                    text_fixture(root / 'delta', 'delta')
                    after = library.install(root / 'delta')
                    ids = ['alpha', 'bravo', 'cedar', 'delta']
                elif operation == 'replace':
                    definition = text_fixture(root / 'incoming', 'cedar', personality='changed')
                    definition['version'] = '1.1.0'
                    write_json(root / 'incoming/character.json', definition)
                    after = library.install(root / 'incoming', replace=True)
                    self.assertEqual(library.package('cedar').version, '1.1.0')
                    ids = ['alpha', 'bravo', 'cedar']
                else:
                    after = library.remove('cedar')
                    ids = ['alpha', 'bravo']
                self.assertEqual([row['id'] for row in after['characters']], ids)
                self.assertEqual(after['characters'][:2], before['characters'][:2])
                self.assertEqual(library.snapshot(), after)
                for cid, files in damaged.items():
                    self.assertEqual({file: file.read_bytes() for file in packages[cid].root.rglob('*') if file.is_file()}, files)
                self.assertEqual([row['id'] for row in library.damaged_entries()], ['alpha', 'bravo'])
                # The other roles are text-only, so the damaged roles' native projection is the whole aggregate.
                self.assertEqual((library.root / after['native_bundle']['file']).read_bytes(),
                                 (library.root / before['native_bundle']['file']).read_bytes())

    def test_damaged_packages_do_not_block_upgrading_another_character(self):
        library, before, packages, _ = self.two_damaged_packages(self.root)
        damaged = {cid: {file: file.read_bytes() for file in packages[cid].root.rglob('*') if file.is_file()}
                   for cid in ('alpha', 'bravo')}
        source = self.root / 'upgrade'
        definition = text_fixture(source, 'cedar', personality='changed')
        definition['version'] = '1.1.0'
        write_json(source / 'character.json', definition)
        after = library.upgrade(source, packages['cedar'].sha256)
        self.assertEqual(library.snapshot(), after)
        self.assertEqual(library.package('cedar').version, '1.1.0')
        self.assertEqual([character_library.json_bytes(row) for row in after['characters'][:2]],
                         [character_library.json_bytes(row) for row in before['characters'][:2]])
        for cid, files in damaged.items():
            self.assertEqual({file: file.read_bytes() for file in packages[cid].root.rglob('*') if file.is_file()}, files)
        self.assertEqual([row['id'] for row in library.damaged_entries()], ['alpha', 'bravo'])

    def test_removing_a_rendered_character_keeps_its_damaged_sibling_unread(self):
        library = Library(self.root / 'library')
        for cid in ('one', 'two'):
            fixture(self.root / cid, cid); library.install(self.root / cid)
        damaged = library.package('one').root
        (damaged / 'persona/card.json').write_bytes(b'{')
        files = {file: file.read_bytes() for file in damaged.rglob('*') if file.is_file()}
        before = library.snapshot()
        after = library.remove('two')
        self.assertEqual(after['characters'], before['characters'][:1])
        self.assertEqual({file: file.read_bytes() for file in damaged.rglob('*') if file.is_file()}, files)
        self.assertEqual([row['id'] for row in library.damaged_entries()], ['one'])
        old, new = (json.loads((library.root / snapshot['native_bundle']['file']).read_bytes()) for snapshot in (before, after))
        self.assertEqual(new['characters'], old['characters'][:1])
        self.assertEqual(new['files'], [ref for ref in old['files'] if ref['file'].startswith('packages/one/')])

    def test_repair_with_a_damaged_sibling_keeps_the_alias_rule(self):
        library, before, _, _ = self.two_damaged_packages(self.root)
        source = self.root / 'alpha'
        path = source / 'character.json'
        definition = json.loads(path.read_bytes())
        definition['aliases'] = ['bravo_alias']
        write_json(path, definition)
        with self.assertRaisesRegex(PackageError, 'alias_collision'):
            library.install(source, replace=True, repair=True)
        self.assertEqual(library.snapshot(), before)

    def test_damage_recovery_rejects_unknown_definition_or_native_scene(self):
        for component in ('definition', 'native', 'aggregate', 'scene_asset'):
            with self.subTest(component=component):
                root = self.root / component
                library, before, packages, selection = self.two_damaged_packages(root)
                if component == 'definition':
                    path = packages['bravo'].root / 'character.json'
                elif component == 'native':
                    path = packages['bravo'].resolve(packages['bravo'].native_ref)
                elif component == 'scene_asset':
                    path = packages['bravo'].root / 'runtime/scene/objects.json'
                else:
                    path = library.root / before['native_bundle']['file']
                original = path.read_bytes()
                path.unlink()
                if component != 'scene_asset':
                    path.write_bytes(b'x' + original[1:])  # same length; keep the reference unchanged
                for operation in (lambda: library.install(root / 'alpha', replace=True, repair=True),
                                  lambda: library.remove('alpha', damaged_selection=selection)):
                    with self.assertRaisesRegex(PackageError, 'missing_or_escaping_file' if component == 'scene_asset' else 'sha_mismatch'):
                        operation()
                self.assertEqual(library.snapshot(), before)
                self.assertTrue(packages['alpha'].root.exists())

    def test_damage_recovery_refuses_a_pinned_aggregate_that_disagrees_with_the_survivor(self):
        library, before, packages, selection = self.two_damaged_packages(self.root)
        native_path = library.root / before['native_bundle']['file']
        native = json.loads(native_path.read_bytes())
        native['characters'][1]['default_clip'] = 'disagrees'
        data = character_library.json_bytes(native)
        digest = hashlib.sha256(data).hexdigest()
        new_ref = {'file': f'native-{digest}.json', 'sha256': digest, 'byte_count': len(data)}
        write_json(library.root / new_ref["file"], native)
        payload = dict(before, native_bundle=new_ref)
        payload.pop('revision')
        changed = dict(payload, revision=hashlib.sha256(character_library.json_bytes(payload)).hexdigest())
        write_json(library.root / 'current.json', changed)
        with self.assertRaisesRegex(PackageError, 'retained native manifest disagrees'):
            library.remove('alpha', damaged_selection=selection)
        self.assertEqual(library.snapshot(), changed)
        self.assertTrue(packages['alpha'].root.exists())

    def test_damage_recovery_pointer_failures_and_retry_preserve_other_entries(self):
        for remove in (False, True):
            with self.subTest(remove=remove):
                root = self.root / str(remove)
                library, before, packages, selection = self.two_damaged_packages(root)
                def recover():
                    if remove:
                        return library.remove('alpha', damaged_selection=selection)
                    return library.install(root / 'alpha', replace=True, repair=True)
                def fail_before_pointer(path, value):
                    if path.name == 'current.json':
                        raise OSError('before pointer write')
                    write_json(path, value)
                with mock.patch.object(character_library, 'write_json', side_effect=fail_before_pointer):
                    with self.assertRaisesRegex(OSError, 'before pointer write'):
                        recover()
                self.assertEqual(library.snapshot(), before)
                self.assertTrue(packages['alpha'].root.exists())

                synchronize = character_library.sync_directory
                def fail_after_pointer(path):
                    if library.snapshot() != before:
                        raise OSError('after pointer replacement')
                    synchronize(path)
                with mock.patch.object(character_library, 'sync_directory', side_effect=fail_after_pointer):
                    with self.assertRaisesRegex(OSError, 'after pointer replacement'):
                        recover()
                published = library.snapshot()
                self.assertEqual(published['characters'][-2:], before['characters'][-2:])
                self.assertTrue(packages['alpha'].root.exists())
                with self.assertRaisesRegex(PackageError, 'unknown_character|selected package is no longer damaged'):
                    recover()
                self.assertEqual(library.snapshot(), published)

    def test_import_confirmation_binds_the_staged_definition_for_folders_and_archives(self):
        for archive in (False, True):
            with self.subTest(archive=archive):
                root = self.root / str(archive)
                library, folder = Library(root / "library"), root / "source"
                definition = text_fixture(folder, "alpha")
                incoming = root / "selected.endfield-character" if archive else folder
                if archive:
                    export_package(folder, incoming)
                token = library.check(incoming, include_confirmation=True)["confirmation"]
                definition["source_identity"]["snapshot"] = "a different definition with the same version"
                write_json(folder / "character.json", definition)
                if archive:
                    replacement = root / "replacement.endfield-character"
                    export_package(folder, replacement)
                    replacement.replace(incoming)
                with mock.patch.object(character_library, "validate_pack") as validate:
                    with self.assertRaisesRegex(PackageError, "character_changed: staged package"):
                        library.import_path(incoming, validate_with=sys.executable, confirmation=token)
                validate.assert_not_called()
                self.assertEqual(library.snapshot()["characters"], [])
                self.assertEqual(list(library.root.glob(".importing-*")), [])

    def test_import_confirmation_keeps_existing_payload_checks_and_rejects_bad_confirmation(self):
        library, source = Library(self.root / "library"), self.root / "incoming"
        text_fixture(source, "alpha")
        token = library.check(source, include_confirmation=True)["confirmation"]
        for invalid in ("", token[:64], token.upper()):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(PackageError, "invalid_payload"):
                    library.import_path(source, confirmation=invalid)
        lore = source / "persona/lore.json"
        data = lore.read_bytes()
        lore.write_bytes(data.replace(b"500", b"501"))
        self.assertEqual(library.check(source, include_confirmation=True)["confirmation"], token)
        with self.assertRaisesRegex(PackageError, "file_sha_mismatch: persona/lore.json"):
            library.import_path(source, confirmation=token)
        self.assertEqual(library.snapshot()["characters"], [])

    def test_import_confirmation_refuses_a_role_installed_after_a_new_candidate_check(self):
        library, source = Library(self.root / "library"), self.root / "incoming"
        text_fixture(source, "alpha")
        token = library.check(source, include_confirmation=True)["confirmation"]
        def install_during_host_validation(_host, _package):
            Library(library.root).install(source)
        with mock.patch.object(character_library, "validate_pack", side_effect=install_during_host_validation):
            with self.assertRaisesRegex(PackageError, "character_changed: installed generation"):
                library.import_path(source, validate_with=sys.executable, confirmation=token)
        final = library.snapshot()
        self.assertEqual([row["id"] for row in final["characters"]], ["alpha"])
        self.assertEqual(library.import_path(source), final, "standalone same-package retry is still idempotent")

    def test_import_confirmation_rejects_the_same_definition_in_a_recreated_target_generation(self):
        library, source = Library(self.root / "library"), self.root / "incoming"
        text_fixture(source, "alpha")
        initial = library.install(source)
        token = library.check(source, include_confirmation=True)["confirmation"]
        role = library.package("alpha").root
        previous = self.root / "previous"
        role.rename(previous)
        shutil.copytree(previous, role)
        self.assertEqual(library.snapshot(), initial)
        with self.assertRaisesRegex(PackageError, "character_changed: installed generation"):
            library.import_path(source, confirmation=token)
        self.assertEqual(library.snapshot(), initial)
        fresh = library.check(source, include_confirmation=True)["confirmation"]
        self.assertEqual(library.import_path(source, confirmation=fresh), initial)

    def test_import_confirmation_permits_unrelated_publications_and_keeps_legacy_check_shape(self):
        library = Library(self.root / "library")
        for cid in ("alpha", "bravo"):
            text_fixture(self.root / cid, cid)
        library.install(self.root / "alpha")
        incoming = self.root / "incoming"
        definition = text_fixture(incoming, "alpha")
        definition["version"] = "1.1.0"
        write_json(incoming / "character.json", definition)
        unchecked = tool_command("character_tool.py", "check", str(incoming), "--library", str(library.root))
        self.assertEqual(unchecked.returncode, 0, unchecked.stderr)
        [old] = json.loads(unchecked.stdout)
        self.assertNotIn("confirmation", old)
        token = library.check(incoming, include_confirmation=True)["confirmation"]
        sibling_revision = Library(library.root).install(self.root / "bravo")
        self.assertEqual(library.check(incoming, include_confirmation=True)["confirmation"], token)
        final = library.import_path(incoming, replace=True, confirmation=token)
        self.assertNotEqual(final["revision"], sibling_revision["revision"])
        self.assertEqual(final["characters"][1], sibling_revision["characters"][1])
        self.assertEqual(library.package("alpha").version, "1.1.0")
        with self.assertRaisesRegex(PackageError, "character_changed: installed generation"):
            library.import_path(incoming, replace=True, confirmation=token)

    def test_import_confirmation_preserves_damage_selection_and_sibling_admission(self):
        for modification in ("none", "restored", "recreated", "unknown_sibling"):
            with self.subTest(modification=modification):
                root = self.root / modification
                library, before, packages, _ = self.two_damaged_packages(root)
                source = root / "alpha"
                token = library.check(source, include_confirmation=True)["confirmation"]
                target = packages["alpha"].root
                sibling = packages["bravo"].root / "persona/card.json"
                sibling_bytes = sibling.read_bytes()
                if modification == "restored":
                    (target / "persona/card.json").write_bytes((source / "persona/card.json").read_bytes())
                elif modification == "recreated":
                    target.rename(root / "previous")
                    shutil.copytree(root / "previous", target)
                elif modification == "unknown_sibling":
                    (packages["bravo"].root / "character.json").write_bytes(b"{")
                if modification == "none":
                    after = library.import_path(source, replace=True, repair=True, confirmation=token)
                    self.assertEqual(after["characters"][1:], before["characters"][1:])
                    self.assertEqual(library.package("alpha").version, "1.0.0")
                else:
                    code = "character_changed" if modification != "unknown_sibling" else "definition_sha_mismatch"
                    with self.assertRaisesRegex(PackageError, code):
                        library.import_path(source, replace=True, repair=True, confirmation=token)
                    self.assertEqual(library.snapshot(), before)
                self.assertEqual(sibling.read_bytes(), sibling_bytes)

    def publication_case(self, root, operation):
        if operation in ("repair", "damaged_remove"):
            library, before, packages, selection = self.two_damaged_packages(root)
            if operation == "damaged_remove":
                args = ["remove", "alpha", "--damaged-selection", selection]
            else:
                args = ["install", root / "alpha", "--validate-with", sys.executable, "--replace", "--repair"]
        else:
            library = Library(root / "library")
            packages = {}
            for cid in ("alpha", "bravo") if operation != "add" else ("bravo",):
                source = root / cid
                fixture(source, cid)
                library.install(source)
                packages[cid] = library.package(cid)
            before = library.snapshot()
            if operation in ("add", "replace"):
                replacement = root / "incoming"
                definition = fixture(replacement, "alpha")
                definition["version"] = "1.1.0"
                write_json(replacement / "character.json", definition)
                args = ["install", replacement, "--validate-with", sys.executable]
                if operation == "replace":
                    args.append("--replace")
            else:
                args = ["remove", "alpha"]
                if operation == "remove_with_cleanup":
                    args += ["--cleanup", root / "state", "a0a00000-0000-4000-8000-000000000000"]
        return library, before, packages, [*args, "--library", library.root]

    def publication_tool(self, args):
        stdout, stderr = StringIO(), StringIO()
        with mock.patch.object(sys, "argv", ["character_tool.py", *map(str, args)]), \
             mock.patch.object(character_library, "validate_pack"), redirect_stdout(stdout), redirect_stderr(stderr):
            status = character_tool.main()
        result = [row for line in stdout.getvalue().splitlines() if (row := json.loads(line)).get("event") != "progress"]
        return status, result, stderr.getvalue()

    def test_cli_reports_an_ordinary_error_when_pointer_directory_sync_fails_after_publication(self):
        cases = ("add", "replace", "repair", "remove", "remove_with_cleanup", "damaged_remove")
        for operation in cases:
            with self.subTest(operation=operation):
                library, before, packages, args = self.publication_case(self.root / operation, operation)
                catalog = library.root / "current.json"
                before_pointer = catalog.read_bytes()
                old_bundle = library.root / before["native_bundle"]["file"]
                old_native = old_bundle.read_bytes()
                sibling = packages["bravo"].root / "persona/card.json"
                sibling_bytes = sibling.read_bytes()
                synchronize = character_library.sync_directory
                error = OSError(errno.EIO, "fixture parent sync refused", str(library.root))
                def fail_after_pointer(path):
                    if path == library.root and catalog.read_bytes() != before_pointer:
                        raise error
                    synchronize(path)
                with mock.patch.object(character_library, "sync_directory", side_effect=fail_after_pointer):
                    status, result, stderr = self.publication_tool(args)
                self.assertEqual((status, stderr), (2, f"invalid_package: OSError: {error}\n"))
                visible = library.snapshot()
                self.assertNotEqual(visible["revision"], before["revision"])
                entry = next((row["definition"] for row in visible["characters"] if row["id"] == "alpha"), None)
                self.assertEqual(entry is None, args[0] == "remove")
                self.assertEqual(result, [])
                if "alpha" in packages:
                    self.assertTrue(packages["alpha"].root.is_dir())
                self.assertEqual(old_bundle.read_bytes(), old_native)
                self.assertEqual(sibling.read_bytes(), sibling_bytes)
                if operation == "remove_with_cleanup":
                    self.assertEqual(character_library.read_json(library.uninstall_path("alpha"))["stage"], "facts")

    def test_cli_keeps_ordinary_error_for_preparation_faults(self):
        cases = (("replace", "pointer_replace"), ("replace", "native_sync"), ("remove_with_cleanup", "authorization_sync"))
        for operation, phase in cases:
            with self.subTest(operation=operation, phase=phase):
                library, before, packages, args = self.publication_case(self.root / f"{operation}-{phase}", operation)
                catalog = library.root / "current.json"
                error = OSError(errno.ENOSPC if phase == "pointer_replace" else errno.EIO, phase)
                replace, synchronize = os.replace, character_library.sync_directory
                def fail_replace(source, destination):
                    if Path(destination) == catalog:
                        raise error
                    replace(source, destination)
                def fail_sync(path):
                    if path == (library.root if phase == "native_sync" else library.uninstall_dir):
                        raise error
                    synchronize(path)
                if phase == "pointer_replace":
                    fault = mock.patch.object(character_library.fsutil.os, "replace", side_effect=fail_replace)
                else:
                    fault = mock.patch.object(character_library, "sync_directory", side_effect=fail_sync)
                with fault:
                    status, result, stderr = self.publication_tool(args)
                self.assertEqual((status, result, stderr), (2, [], f"invalid_package: OSError: {error}\n"))
                self.assertEqual(library.snapshot(), before)
                self.assertTrue(packages["alpha"].root.is_dir())
                self.assertTrue((library.root / before["native_bundle"]["file"]).is_file())

    def test_unsynced_pointer_raises_the_sync_oserror_and_leaves_the_published_snapshot(self):
        library, _, _, _ = self.publication_case(self.root / "install", "replace")
        catalog = library.root / "current.json"
        before_text = catalog.read_text(encoding="utf-8")
        synchronize = character_library.sync_directory
        error = OSError(errno.EIO, "could not sync fixture", str(library.root))
        def fail_after_pointer(path):
            if path == library.root and catalog.read_text(encoding="utf-8") != before_text:
                raise error
            synchronize(path)
        with mock.patch.object(character_library, "sync_directory", side_effect=fail_after_pointer):
            with self.assertRaises(OSError) as caught:
                library.install(self.root / "install/incoming", replace=True)
        self.assertIs(caught.exception, error)
        self.assertEqual(library.package("alpha").sha256, Package(self.root / "install/incoming").sha256)

    def test_compose_keeps_ordinary_cli_error_when_staged_catalog_sync_fails(self):
        source, output = self.root / "package", self.root / "composed"
        text_fixture(source, "alpha")
        synchronize = character_library.sync_directory
        error = OSError(errno.EIO, "fixture compose sync refused")
        def fail_staged_catalog(path):
            if path.name.startswith(".compose-") and (path / "current.json").is_file():
                raise error
            synchronize(path)
        with mock.patch.object(character_library, "sync_directory", side_effect=fail_staged_catalog):
            self.assertEqual(self.publication_tool(["compose", "--package", source, "--output", output]),
                             (2, [], f"invalid_package: OSError: {error}\n"))
        self.assertFalse(output.exists())

    def test_successful_character_tool_keeps_revision_and_ids_result(self):
        library, before, _, args = self.publication_case(self.root / "install", "add")
        status, result, stderr = self.publication_tool(args)
        current = library.snapshot()
        self.assertNotEqual(current["revision"], before["revision"])
        self.assertEqual((status, result, stderr), (0, [{"revision": current["revision"], "ids": ["alpha", "bravo"]}], ""))

    def test_damage_recovery_does_not_overwrite_a_republished_catalog(self):
        library, before, packages, selection = self.two_damaged_packages(self.root)
        newer = dict(before, default_character='cedar')
        def republish(path, value):
            if path.name.startswith('native-'):
                write_json(library.root / 'current.json', newer)
            write_json(path, value)
        with mock.patch.object(character_library, 'write_json', side_effect=republish):
            with self.assertRaisesRegex(PackageError, 'catalog changed during publication'):
                library.remove('alpha', damaged_selection=selection)
        self.assertEqual(library.snapshot(), newer)
        self.assertTrue(packages['alpha'].root.exists())

    def test_damage_recovery_rejects_a_selected_generation_reused_while_staging(self):
        library, before, packages, _ = self.two_damaged_packages(self.root)
        archive = self.root / 'alpha.endfield-character'
        export_package(self.root / 'alpha', archive)
        previous = packages['alpha'].root
        moved = self.root / 'replaced'
        def replace_while_staging(stage, _):
            if stage == 'read' and not moved.exists():
                previous.rename(moved)
                shutil.copytree(moved, previous)
        with self.assertRaisesRegex(PackageError, 'the selected package has changed'):
            library.import_path(archive, progress=replace_while_staging, replace=True, repair=True)
        self.assertEqual(library.snapshot(), before)
        self.assertEqual((previous / 'persona/card.json').read_bytes(), b'{')

    def test_locked_remove_rejects_an_older_damage_selection_after_repair(self):
        for in_place in (False, True):
            with self.subTest(in_place=in_place), tempfile.TemporaryDirectory(dir=self.root) as tmp:
                root = Path(tmp)
                library = Library(root / 'library')
                source = root / 'source'; fixture(source, 'one'); library.install(source)
                old = library.package('one').root
                card = old / 'persona/card.json'
                original = card.read_bytes()
                card.unlink()
                card.write_bytes(b'{')
                listed = tool_command('character_tool.py', 'damage', '--library', str(library.root))
                selected, = json.loads(listed.stdout)
                self.assertEqual(selected['id'], 'one')
                if in_place:
                    card.write_bytes(original)
                else:
                    Library(library.root).install(source, replace=True, repair=True)
                repaired = library.snapshot()
                rejected = tool_command('character_tool.py', 'remove', 'one', '--library', str(library.root),
                                        '--damaged-selection', selected['selection'])
                self.assertEqual(rejected.returncode, 2, rejected.stderr)
                self.assertRegex(rejected.stderr.splitlines()[-1], r'^invalid_package: ')
                self.assertEqual(library.snapshot(), repaired)
                self.assertEqual(library.package('one').id, 'one')
                self.assertFalse(library.uninstall_path('one').exists())

    def test_locked_remove_rejects_stale_damage_when_a_generation_path_is_reused(self):
        library = Library(self.root / 'library')
        source = self.root / 'source'; fixture(source, 'one'); library.install(source)

        def break_card():
            path = library.package('one').root / 'persona/card.json'
            path.unlink()
            path.write_bytes(b'{')
            return library.damaged_entries()[0]

        first = break_card()
        library.install(source, replace=True, repair=True)
        break_card()
        library.install(source, replace=True, repair=True)
        latest = break_card()
        self.assertEqual(first['definition'], latest['definition'])
        self.assertNotEqual(first['selection'], latest['selection'])
        with self.assertRaisesRegex(PackageError, 'the selected package has changed'):
            library.remove('one', damaged_selection=first['selection'])
        self.assertEqual(library.damaged_entries(), [latest])

    def test_cannot_repair_or_remove_an_escaping_or_unowned_catalog_entry(self):
        library = Library(self.root / 'library')
        source = self.root / 'source'; fixture(source, 'one'); good = library.install(source)
        bystander = self.root / 'bystander'; bystander.write_bytes(b'untouched')
        for path in ('../bystander', 'packages/two/1.0.0/character.json'):
            with self.subTest(path=path):
                changed = copy.deepcopy(good)
                changed['characters'][0]['definition']['file'] = path
                write_json(library.root / 'current.json', changed)
                before = (library.root / 'current.json').read_bytes()
                with self.assertRaises(PackageError):
                    library.install(source, replace=True)
                with self.assertRaises(PackageError):
                    library.remove('one', damaged_selection='stale')
                self.assertEqual(bystander.read_bytes(), b'untouched')
                self.assertEqual((library.root / 'current.json').read_bytes(), before)
        write_json(library.root / 'current.json', good)
        definition = library.root / good['characters'][0]['definition']['file']
        outside = self.root / 'outside'
        definition.parent.rename(outside)
        definition.parent.symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(PackageError, 'runtime_symlink'):
            library.install(source, replace=True)
        with self.assertRaisesRegex(PackageError, 'runtime_symlink'):
            library.remove('one', damaged_selection='stale')
        self.assertEqual(library.damaged_entries(), [])
        self.assertTrue(outside.joinpath('character.json').is_file())
        self.assertEqual(library.snapshot(), good)

    def test_remove_command_prints_the_remaining_ids(self):
        library = Library(self.root / "library")
        for cid in ("one", "two"):
            src = self.root / cid; fixture(src, cid); library.install(src)
        result = tool_command("character_tool.py", "remove", "two", "--library", str(library.root))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["ids"], ["one"])
        missing = tool_command("character_tool.py", "remove", "two", "--library", str(library.root))
        self.assertEqual(missing.returncode, 2)
        self.assertTrue(missing.stderr.startswith("unknown_character"), missing.stderr)

    def test_upgrade_publishes_a_newer_generation_under_the_same_catalog_and_keeps_the_old_package(self):
        library = Library(self.root / "library")
        for cid in ["one", "two"]:
            src = self.root / cid; fixture(src, cid); library.install(src)
        old = {p.id: p for p in library.packages()}
        source = self.upgrade_source("update", "1.0.1")
        with self.assertRaisesRegex(PackageError, "character_installed_requires_replace"): library.install(source)
        result = library.upgrade(source, old["one"].sha256)
        reread = Library(self.root / "library")
        self.assertEqual(reread.snapshot(), result)
        now = {p.id: p for p in reread.packages()}
        self.assertEqual(now["one"].version, "1.0.1")
        self.assertEqual(now["one"].sha256, Package(source).sha256)
        self.assertEqual(now["one"].root, library.root / "packages/one/1.0.1")
        self.assertEqual(now["two"].root, old["two"].root)
        Package(old["one"].root)

    def test_upgrade_refuses_a_changed_base_and_a_version_that_is_not_higher(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); first = library.install(src)
        base = library.packages()[0].sha256
        cases = [("changed", self.upgrade_source("next", "1.0.1"), "0" * 64, "upgrade_base_changed"),
                 ("equal", self.upgrade_source("equal", "1.0.0"), base, "upgrade_requires_higher_version"),
                 ("lower", self.upgrade_source("lower", "0.9.9"), base, "upgrade_requires_higher_version")]
        for name, source, sha, reason in cases:
            with self.subTest(name):
                with self.assertRaisesRegex(PackageError, reason): library.upgrade(source, sha)
                self.assertEqual(library.snapshot(), first)
                self.assertEqual(sorted(p.name for p in (library.root / "packages/one").iterdir()), ["1.0.0"])

    def test_upgrade_waits_for_the_install_lock(self):
        import threading
        from infra.platform import lock_file
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); first = library.install(src)
        source = self.upgrade_source("update", "1.0.1"); base = library.packages()[0].sha256
        results = []
        with (library.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            worker = threading.Thread(target=lambda: results.append(library.upgrade(source, base)))
            worker.start(); worker.join(0.5)
            self.assertTrue(worker.is_alive())
            self.assertEqual(library.snapshot(), first)
        worker.join(30)
        self.assertEqual(results, [library.snapshot()])
        self.assertEqual(library.packages()[0].version, "1.0.1")

    def test_upgrade_of_a_source_with_a_changed_file_publishes_nothing(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); first = library.install(src)
        base = library.packages()[0].sha256
        source = self.upgrade_source("update", "1.0.1")
        lighting = source / "runtime/lighting.json"; lighting.write_bytes(lighting.read_bytes()[:-1] + b" ")
        # A new Library, as each tool process has.
        with self.assertRaisesRegex(PackageError, "file_sha_mismatch"): Library(library.root).upgrade(source, base)
        self.assertEqual(library.snapshot(), first)
        self.assertEqual(sorted(p.name for p in (library.root / "packages/one").iterdir()), ["1.0.0"])
        self.assertEqual([p.name for p in library.root.iterdir() if p.name.startswith(".install-")], [])

    def test_upgrade_publishes_only_the_inventory_as_copies_of_the_source_bytes(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        source = self.upgrade_source("update", "1.0.1"); (source / "runtime/unlisted.json").write_text("{}", encoding="utf-8")
        library.upgrade(source, library.packages()[0].sha256)
        package = library.package("one")
        files = {p.relative_to(package.root).as_posix(): p for p in package.root.rglob("*") if p.is_file()}
        self.assertEqual(set(files), set(package.inventory) | {"character.json"})
        for name, path in files.items():
            self.assertEqual(path.read_bytes(), (source / name).read_bytes())
            self.assertFalse(os.path.samefile(path, source / name))

    def test_an_installed_package_is_read_by_size_and_hashed_only_when_deep(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        installed = library.package("one")
        card = installed.root / installed.card_ref["file"]; data = card.read_bytes()
        native = library.root / library.snapshot()["native_bundle"]["file"]; catalog = native.read_bytes()
        # Same length, still valid JSON: only a digest tells these apart from the installed bytes.
        card.write_bytes(data[:-1] + b" "); native.write_bytes(catalog[:-1] + b" ")
        self.assertEqual(library.package("one").card()["name"], "one")
        with self.assertRaisesRegex(PackageError, "file_sha_mismatch"): Package(installed.root)
        card.write_bytes(data + b" ")
        with self.assertRaisesRegex(PackageError, "file_length_mismatch"): library.package("one")
        card.write_bytes(data); native.write_bytes(catalog + b" ")
        with self.assertRaisesRegex(PackageError, "native_catalog_length_mismatch"): library.snapshot()

    def test_catalog_revision_is_a_generation_name_not_rechecked(self):
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        current = library.root / "current.json"; doc = json.loads(current.read_bytes())
        current.write_bytes(json.dumps(dict(doc, revision="0" * 64)).encode())
        self.assertEqual([p.id for p in library.packages()], ["one"])

    def test_upgrade_reuses_content_another_installed_package_holds(self):
        library = Library(self.root / "library")
        for cid in ["one", "two"]:
            src = self.root / cid; fixture(src, cid); library.install(src)
        base = library.package("one").sha256
        # A new Library, as each tool process has; the source is written fresh, not cloned from an installed package.
        upgrading = Library(library.root)
        upgrading.upgrade(self.upgrade_source("update", "1.0.1"), base)
        self.assertGreater(upgrading.resources.stats["content_reuses"], 0)

    def test_package_rereads_the_catalog_on_every_call(self):
        library = Library(self.root / "library")
        for cid in ["one", "two"]:
            src = self.root / cid; fixture(src, cid); library.install(src)
        before = library.package("one")
        self.assertEqual((before.id, library.package("missing")), ("one", None))
        Library(library.root).upgrade(self.upgrade_source("update", "1.0.1"), before.sha256)
        self.assertEqual(library.package("one").version, "1.0.1")
        with self.assertRaisesRegex(PackageError, "upgrade_base_changed"):
            library.upgrade(self.upgrade_source("again", "1.0.2"), before.sha256)

    def test_bad_game_identity_and_tampered_persona_are_not_published(self):
        src = self.root / "source"; fixture(src)
        (src / "persona/card.json").write_text("{}", encoding="utf-8")
        library = Library(self.root / "library")
        with self.assertRaises(PackageError): library.install(src)
        self.assertEqual(library.entries(), [])
        self.assertFalse((library.root / "current.json").exists())

    def test_distinct_characters_accumulate_without_changing_code_or_existing_package(self):
        library = Library(self.root / "library")
        for cid in ["one", "two", "three"]:
            src = self.root / cid; fixture(src, cid); library.install(src)
        self.assertEqual([e["id"] for e in library.entries()], ["one", "three", "two"])
        original = library.snapshot()["revision"]
        library.install(self.root / "one")
        self.assertEqual(library.snapshot()["revision"], original)

    def test_same_version_with_different_content_and_alias_collision_are_rejected(self):
        library = Library(self.root / "library")
        src = self.root / "source"; fixture(src, "one"); library.install(src)
        other = self.root / "other"; doc = fixture(other, "one")
        doc["display"]["name"]["zh-Hans"] = "different"; write_json(other / "character.json", doc)
        with self.assertRaises(PackageError): library.install(other)
        third = self.root / "third"; doc = fixture(third, "three")
        doc["aliases"] = ["one"]; write_json(third / "character.json", doc)
        with self.assertRaises(PackageError): library.install(third)
        self.assertEqual([e["id"] for e in library.entries()], ["one"])

    def test_escaping_paths_symlinks_and_duplicate_inventory_rejected(self):
        for mode in ["traversal", "symlink", "duplicate", "executable"]:
            with self.subTest(mode=mode):
                src = self.root / mode; doc = fixture(src)
                if mode == "traversal": doc["inventory"][0]["file"] = "../outside"
                if mode == "symlink":
                    target = src / "ui/head.png"; target.unlink(); target.symlink_to(src / "persona/card.json")
                if mode == "duplicate": doc["inventory"].append(doc["inventory"][0])
                if mode == "executable": doc["inventory"][0]["file"] = "payload.py"
                write_json(src / "character.json", doc)
                with self.assertRaises(PackageError): Package(src)

    def test_symlinked_directory_is_rejected_whether_it_points_inside_or_outside(self):
        for place in ["inside", "outside"]:
            with self.subTest(place=place):
                src = self.root / place; fixture(src)
                real = src / "persona-real" if place == "inside" else self.root / (place + "-persona")
                (src / "persona").rename(real); (src / "persona").symlink_to(real, target_is_directory=True)
                with self.assertRaisesRegex(PackageError, "runtime_symlink"): Package(src)

    def test_inventory_file_length_and_digest_are_checked(self):
        src = self.root / "role"; fixture(src)
        lighting = src / "runtime/lighting.json"; data = lighting.read_bytes()
        lighting.write_bytes(data[:-1] + b" ")
        Package(src, deep=False)
        with self.assertRaisesRegex(PackageError, "file_sha_mismatch"): Package(src)
        lighting.write_bytes(data + b" ")
        for deep in [True, False]:
            with self.subTest(deep=deep), self.assertRaisesRegex(PackageError, "file_length_mismatch"): Package(src, deep=deep)

    def test_the_vulkan_frame_is_optional_and_its_digest_is_checked(self):
        src = self.root / "role"; fixture(src, vulkan=True)
        self.assertEqual(Package(src).native_entry["vulkan_frame"]["file"], "vulkan/frame.bin")
        Library(self.root / "library").install(src)
        frame = src / "runtime/vulkan/frame.bin"; data = frame.read_bytes()
        frame.write_bytes(data[:-2] + b" \n")
        with self.assertRaisesRegex(PackageError, "file_sha_mismatch"): Package(src)
        frame.write_bytes(data)
        old = self.root / "old"; fixture(old)
        self.assertNotIn("vulkan_frame", Package(old).native_entry); Library(self.root / "old-library").install(old)

    def test_a_package_that_still_names_a_coverage_receipt_and_the_neutral_package_loads(self):
        src = self.root / "role"; fixture(src)
        path = src / "runtime/bundle.json"; native = json.loads(path.read_text(encoding="utf-8"))
        absent = dict(file="absent.json", sha256="0" * 64, byte_count=1)
        native["characters"][0].update(coverage=absent, neutral_scene=absent)
        data = (json.dumps(native, ensure_ascii=False, sort_keys=True) + "\n").encode(); path.write_bytes(data)
        doc = json.loads((src / "character.json").read_text(encoding="utf-8"))
        ref = dict(file="runtime/bundle.json", sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data))
        doc["components"]["render"]["native_bundle"] = ref
        doc["inventory"] = [r for r in doc["inventory"] if r["file"] != ref["file"]] + [ref]; write_json(src / "character.json", doc)
        Package(src); Library(self.root / "library").install(src)

    def test_the_library_bundle_resolves_the_vulkan_frame(self):
        src = self.root / "role"; fixture(src, vulkan=True)
        library = Library(self.root / "library"); library.install(src)
        native = json.loads((library.root / library.snapshot()["native_bundle"]["file"]).read_text(encoding="utf-8"))
        path = library.root / native["characters"][0]["vulkan_frame"]["file"]
        self.assertTrue(path.is_file(), path)
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), native["characters"][0]["vulkan_frame"]["sha256"])

    def test_native_scene_objects_must_be_an_indexed_file_beside_the_bundle(self):
        src = self.root / "role"; fixture(src)
        data = b'{"objects": []}\n'
        (src / "runtime/scene").mkdir(); (src / "runtime/scene/objects.json").write_bytes(data)
        objects = dict(file="scene/objects.json", sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data))
        path = src / "runtime/bundle.json"; original = json.loads(path.read_text(encoding="utf-8"))
        definition = json.loads((src / "character.json").read_text(encoding="utf-8"))
        def bundle(scene, indexed):
            native = dict(original, scene=scene, files=original["files"] + ([objects] if indexed else []))
            raw = (json.dumps(native, ensure_ascii=False, sort_keys=True) + "\n").encode(); path.write_bytes(raw)
            ref = dict(file="runtime/bundle.json", sha256=hashlib.sha256(raw).hexdigest(), byte_count=len(raw))
            doc = copy.deepcopy(definition); doc["components"]["render"]["native_bundle"] = ref
            doc["inventory"] = [r for r in doc["inventory"] if r["file"] != ref["file"]] + [ref, dict(objects, file="runtime/scene/objects.json")]
            write_json(src / "character.json", doc)
        for name, scene, indexed, reason in [
                ("escaping", {"objects": dict(objects, file="../../../x")}, True, "escaping_path"),
                ("not_a_dict", ["objects"], True, "invalid_native_scene"),
                ("unindexed", {"objects": objects}, False, "native_reference_not_indexed")]:
            with self.subTest(name):
                bundle(scene, indexed)
                with self.assertRaisesRegex(PackageError, reason): Package(src)
        bundle({"objects": objects}, True)
        library = Library(self.root / "library"); library.install(src)
        native = json.loads((library.root / library.snapshot()["native_bundle"]["file"]).read_text(encoding="utf-8"))
        self.assertEqual((library.root / native["scene"]["objects"]["file"]).read_bytes(), data)

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_folder_import_refuses_a_file_the_inventory_does_not_list(self):
        src = self.root / "source"; fixture(src)
        (src / "runtime/extra.json").write_text("{}", encoding="utf-8")
        library = Library(self.root / "library")
        with self.assertRaisesRegex(PackageError, "archive_unindexed_payload"): library.import_path(src, validate_with=self.host())
        self.assertEqual(library.entries(), [])

    def test_folder_import_refuses_a_windows_junction_inside_the_folder(self):
        src = self.root / "source"; fixture(src)
        (src / "runtime/joined").mkdir(); (src / "runtime/joined/secret.json").write_text("{}", encoding="utf-8")
        library = Library(self.root / "library")
        real = os.path.isjunction
        with mock.patch("os.path.isjunction", lambda p: Path(p).name == "joined" or real(p)):
            with self.assertRaisesRegex(PackageError, "runtime_symlink"): library.import_path(src, validate_with=self.host())
        self.assertEqual(library.entries(), [])

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_folder_import_refuses_a_linked_directory_inside_the_folder(self):
        src = self.root / "source"; fixture(src)
        outside = self.root / "outside"; outside.mkdir(); (outside / "secret.json").write_text("{}", encoding="utf-8")
        (src / "runtime/linked").symlink_to(outside, target_is_directory=True)
        library = Library(self.root / "library")
        with self.assertRaisesRegex(PackageError, "runtime_symlink"): library.import_path(src, validate_with=self.host())
        self.assertEqual(library.entries(), [])

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_import_reports_the_stages_in_order_and_read_progress_as_the_bytes_are_copied(self):
        src = self.root / "source"; fixture(src, pool=[bytes([i]) * 4096 for i in range(20)])
        archive = self.root / "fixture.endfield-character"; export_package(src, archive)
        runs = lambda stages: [s for i, s in enumerate(stages) if i == 0 or stages[i - 1] != s]
        for i, path in enumerate((src, archive)):
            with self.subTest(path=path.name):
                stages = []
                Library(self.root / ("library%d" % i)).import_path(path, validate_with=self.host(),
                                                                    progress=lambda stage, fraction: stages.append((stage, fraction)))
                self.assertEqual(runs([stage for stage, _ in stages]), ["read", "validate", "write", "publish"])
                self.assertEqual([fraction for _, fraction in stages], sorted(fraction for _, fraction in stages))
                read = [fraction for stage, fraction in stages if stage == "read"]
                self.assertTrue(any(0 < fraction < 0.35 for fraction in read), read)
        printed = [json.loads(line) for line in self.install_command(src, Library(self.root / "library2"), self.host()).stdout.splitlines()]
        self.assertEqual(runs([line["stage"] for line in printed if line.get("event") == "progress"]), ["read", "validate", "write", "publish"])
        self.assertEqual(printed[-1]["ids"], ["fixture"])

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_import_hashes_the_payload_while_staging_and_never_reads_a_staged_file_back(self):
        # A file just written is slow to read the first time on Windows; the copy's own bytes are hashed instead.
        src = self.root / "source"; fixture(src)
        archive = self.root / "fixture.endfield-character"; export_package(src, archive)
        import character_library
        # The inventory pass of Package.__init__; component documents are hashed again by resolve whenever they are read.
        real = character_library.digest
        for i, path in enumerate((src, archive)):
            with self.subTest(path=path.name):
                hashed = []
                def spy(path):
                    if sys._getframe(1).f_code.co_name == "__init__" and Path(path).name != "character.json": hashed.append(path)
                    return real(path)
                with mock.patch.object(character_library, "digest", new=spy):
                    Library(self.root / ("library%d" % i)).import_path(path, validate_with=self.host())
                self.assertEqual(hashed, [])
                self.assertEqual([x["id"] for x in Library(self.root / ("library%d" % i)).entries()], ["fixture"])

    @unittest.skipUnless(sys.platform == "darwin", "APFS clones")
    def test_a_folder_import_on_macos_stages_clones_of_the_source_files(self):
        import character_library, resource_store
        src = self.root / "source"; fixture(src)
        with mock.patch.object(character_library, "clone_or_copy", side_effect=resource_store.clone_or_copy) as clone:
            Library(self.root / "library").import_path(src, validate_with=self.host())
        self.assertEqual(clone.call_count, len(Package(src).inventory) + 1)

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_windows_installs_an_import_by_linking_its_private_stage_and_an_upgrade_by_copying(self):
        # Copying the stage would read each file just written once more, which is slow on Windows.
        import resource_store
        src = self.root / "source"; fixture(src)
        library = Library(self.root / "library")
        with mock.patch.object(resource_store.sys, "platform", "win32"): library.import_path(src, validate_with=self.host())
        payload = len(Package(src).inventory) + 1
        self.assertEqual((library.resources.stats["linked"], library.resources.stats["copied"]), (payload, 0))
        self.assertEqual([p.name for p in library.root.iterdir() if p.name.startswith(".")], [".lock"])
        upgrade = self.root / "upgrade"; shutil.copytree(src, upgrade)
        doc = json.loads((upgrade / "character.json").read_text(encoding="utf-8")); doc["version"] = "1.0.1"
        doc["inventory"] = [r for r in doc["inventory"] if r["file"] != "runtime/lighting.json"]
        lighting = (upgrade / "runtime/lighting.json"); lighting.write_bytes(b'{"schema": "metal-product-lighting/v1", "x": 1}\n')
        data = lighting.read_bytes(); doc["inventory"].append(dict(file="runtime/lighting.json", sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data)))
        bundle = json.loads((upgrade / "runtime/bundle.json").read_text(encoding="utf-8"))
        for ref in [bundle["characters"][0]["lighting"]] + [f for f in bundle["files"] if f["file"] == "lighting.json"]:
            ref.update(sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data))
        write_json(upgrade / "runtime/bundle.json", bundle); raw = (upgrade / "runtime/bundle.json").read_bytes()
        for ref in doc["inventory"]:
            if ref["file"] == "runtime/bundle.json": ref.update(sha256=hashlib.sha256(raw).hexdigest(), byte_count=len(raw))
        doc["components"]["render"]["native_bundle"].update(sha256=hashlib.sha256(raw).hexdigest(), byte_count=len(raw))
        write_json(upgrade / "character.json", doc)
        upgrading = Library(library.root)
        with mock.patch.object(resource_store.sys, "platform", "win32"): upgrading.upgrade(upgrade, Package(library.package("fixture").root).sha256)
        self.assertGreater(upgrading.resources.stats["copied"], 0)
        (upgrade / "runtime/lighting.json").write_bytes(data[:-2] + b"2\n")
        self.assertEqual((upgrading.root / "packages/fixture/1.0.1/runtime/lighting.json").read_bytes(), data)

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_import_refuses_a_payload_file_changed_after_sealing(self):
        src = self.root / "source"; fixture(src)
        archive = self.root / "fixture.endfield-character"; export_package(src, archive)
        library = Library(self.root / "library")
        # A persona document is parsed while the stage is read: its digest is checked first.
        for member in ("runtime/lighting.json", "persona/card.json"):
            changed = src / member; data = changed.read_bytes(); changed.write_bytes(b"x" * len(data))
            tampered = self.root / "tampered.endfield-character"
            with zipfile.ZipFile(archive) as good, zipfile.ZipFile(tampered, "w") as bad:
                for name in good.namelist():
                    bad.writestr(name, changed.read_bytes() if name == member else good.read(name))
            for path in (src, tampered):
                with self.subTest(member=member, path=path.name), self.assertRaisesRegex(PackageError, "^file_sha_mismatch: " + member + "$"):
                    library.import_path(path, validate_with=self.host())
            changed.write_bytes(data)
        self.assertEqual(library.entries(), [])

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_a_package_that_lists_file_manager_metadata_loads_but_a_folder_import_names_the_file(self):
        for name in (".DS_Store", "runtime/Thumbs.db", "persona/DESKTOP.INI", "persona/._card.json"):
            with self.subTest(name=name):
                src = self.root / name.replace("/", "-"); doc = fixture(src)
                (src / name).write_bytes(b"\0")
                doc["inventory"].append(dict(file=name, sha256=hashlib.sha256(b"\0").hexdigest(), byte_count=1))
                write_json(src / "character.json", doc)
                Package(src)
                with self.assertRaisesRegex(PackageError, "^file_manager_metadata_in_inventory: " + name.replace(".", "\\.") + "$"):
                    Library(self.root / ("library-" + name.replace("/", "-"))).import_path(src, validate_with=self.host())

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_import_leaves_out_what_finder_and_explorer_add_to_a_folder_or_a_zip(self):
        src = self.root / "source"; fixture(src)
        for name in ("._character.json", "persona/._card.json", "runtime/THUMBS.DB"): (src / name).write_bytes(b"\0")
        fixture(self.root / "clean"); export_package(self.root / "clean", self.root / "fixture.endfield-character")
        archive = (self.root / "fixture.endfield-character").rename(self.root / "FIXTURE.ENDFIELD-CHARACTER")
        with zipfile.ZipFile(archive, "a") as zip:
            zip.writestr("__MACOSX/._character.json", "x"); zip.writestr("__MACOSX/persona/._card.json", "x"); zip.writestr("._character.json", "x")
        for i, path in enumerate((src, archive)):
            with self.subTest(path=path.name):
                stages = []
                library = Library(self.root / ("library%d" % i))
                self.assertEqual(library.check(path)["relation"], "new")
                library.import_path(path, validate_with=self.host(), progress=lambda stage, fraction: stages.append((stage, fraction)))
                self.assertEqual([x["id"] for x in library.entries()], ["fixture"])
                self.assertIn(("validate", 0.35), stages)
                self.assertEqual(max(f for st, f in stages if st == "read"), 0.35 if i else max(f for st, f in stages if st == "read"))

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_check_refuses_all_but_the_highest_version_of_one_character_in_a_pick(self):
        folder = self.root / "picked"; folder.mkdir()
        for version in ("1.9.0", "1.10.0"):
            doc = fixture(folder / ("x-" + version), "x"); doc["version"] = version; write_json(folder / ("x-" + version) / "character.json", doc)
        fixture(folder / "y", "y")
        result = tool_command("character_tool.py", "check", str(folder), "--library", str(self.root / "library"))
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = {Path(row["source"]).name: row for row in json.loads(result.stdout)}
        self.assertEqual(rows["x-1.10.0"]["relation"], "new")
        self.assertEqual(rows["x-1.9.0"]["error"], "duplicate_character_in_selection: x 1.9.0")
        self.assertEqual(rows["y"]["relation"], "new")

    def test_a_picked_character_json_stands_for_its_package_folder(self):
        src = self.root / "source"; fixture(src)
        from character_library import package_sources
        self.assertEqual(package_sources([src / "character.json"]), [src])
        result = tool_command("character_tool.py", "check", str(src / "character.json"), "--library", str(self.root / "library"))
        self.assertEqual([(row["source"], row["relation"]) for row in json.loads(result.stdout)], [(str(src), "new")])

    def test_check_reports_a_malformed_definition_for_that_package_alone(self):
        folder = self.root / "picked"; folder.mkdir(); fixture(folder / "good", "good")
        for name, change in (("listed-display", lambda d: d.update(display=[])), ("listed-identity", lambda d: d.update(source_identity=[]))):
            doc = fixture(folder / name, name.replace("-", "_")); change(doc); write_json(folder / name / "character.json", doc)
        result = tool_command("character_tool.py", "check", str(folder), "--library", str(self.root / "library"))
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = {Path(row["source"]).name: row for row in json.loads(result.stdout)}
        self.assertEqual(rows["good"]["relation"], "new")
        self.assertEqual(rows["listed-display"]["error"], "missing_display_name: " + str(folder / "listed-display"))
        with self.assertRaisesRegex(PackageError, "missing_source_identity"): Package(folder / "listed-identity")

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_install_of_an_archive_with_a_corrupt_member_fails_with_a_reason_and_no_traceback(self):
        src = self.root / "source"; fixture(src)
        archive = self.root / "fixture.endfield-character"; export_package(src, archive)
        with zipfile.ZipFile(archive) as zip:
            info = zip.getinfo("runtime/lighting.json"); start = info.header_offset + 30 + len(info.filename.encode()) + len(info.extra)
        data = bytearray(archive.read_bytes()); data[start + info.compress_size // 2] ^= 0xFF; archive.write_bytes(bytes(data))
        result = self.install_command(archive, Library(self.root / "library"), self.host())
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertRegex(result.stderr.strip(), "^invalid_package: (BadZipFile|error): ")

    @unittest.skipIf(sys.platform == "win32", "a folder mode cannot deny reading on Windows")
    def test_check_reports_an_unreadable_folder_and_an_encrypted_archive_for_that_pick_alone(self):
        good = self.root / "good"; fixture(good, "good")
        locked = self.root / "locked"; locked.mkdir(); fixture(locked / "inner", "inner"); locked.chmod(0)
        self.addCleanup(locked.chmod, 0o700)
        encrypted = self.root / "secret.endfield-character"
        with zipfile.ZipFile(encrypted, "w") as zip: zip.writestr("character.json", (good / "character.json").read_bytes())
        # zipfile writes no encrypted member: the encryption flag is set in the local and central headers.
        data = bytearray(encrypted.read_bytes())
        for signature, offset in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)): data[data.index(signature) + offset] |= 1
        encrypted.write_bytes(bytes(data))
        result = tool_command("character_tool.py", "check", str(good), str(locked), str(encrypted), "--library", str(self.root / "library"))
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = {Path(row["source"]).name: row for row in json.loads(result.stdout)}
        self.assertEqual(rows["good"]["relation"], "new")
        self.assertIn("Permission denied", rows["locked"]["error"])
        self.assertEqual(rows["secret.endfield-character"]["error"], "invalid_package: archive_executable_or_link")

    def test_check_offers_the_changed_build_of_the_installed_version_over_the_installed_one(self):
        library = Library(self.root / "library")
        installed = self.root / "a-installed"; fixture(installed, "one"); library.install(installed)
        corrected = self.root / "b-corrected"; shutil.copytree(installed, corrected)
        doc = json.loads((corrected / "character.json").read_bytes()); doc["source_identity"]["snapshot"] = "fixture-v9"
        write_json(corrected / "character.json", doc)
        result = tool_command("character_tool.py", "check", str(installed), str(corrected), "--library", str(library.root))
        rows = {Path(row["source"]).name: row for row in json.loads(result.stdout)}
        self.assertEqual(rows["b-corrected"]["relation"], "same_version_different_content")
        self.assertEqual(rows["a-installed"]["error"], "duplicate_character_in_selection: one 1.0.0")

    def test_check_reads_the_definition_header_as_install_does(self):
        cases = (("schema", lambda raw: raw.replace(b'"schema_version":1', b'"schema_version":2'), "unsupported_character_schema"),
                 ("duplicate", lambda raw: raw.replace(b'"version":"1.0.0"', b'"version":"1.0.0","version":"9.0.0"'), "duplicate_json_key"))
        for name, change, reason in cases:
            with self.subTest(name):
                src = self.root / name; fixture(src, "one")
                (src / "character.json").write_bytes(change((src / "character.json").read_bytes()))
                with self.assertRaisesRegex(PackageError, reason): Package(src)
                with self.assertRaisesRegex(PackageError, reason): Library(self.root / "library").check(src)

    def test_check_refuses_an_archive_definition_larger_than_the_cap(self):
        archive = self.root / "big.endfield-character"
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zip: zip.writestr("character.json", b" " * (17 * 1024 * 1024))
        with self.assertRaisesRegex(PackageError, "character_definition_too_large"): Library(self.root / "library").check(archive)

    def test_package_check_has_the_same_definition_size_boundary_for_a_folder_and_zip(self):
        source = self.root / "source"
        text_fixture(source)
        archive = self.root / "aide.endfield-character"
        export_package(source, archive)
        definition_size = (source / "character.json").stat().st_size
        library = Library(self.root / "library")
        for candidate in (source, archive):
            with self.subTest(candidate=candidate.name):
                with mock.patch.object(character_library, "MAX_DEFINITION_BYTES", definition_size):
                    self.assertEqual(library.check(candidate)["relation"], "new")
                with mock.patch.object(character_library, "MAX_DEFINITION_BYTES", definition_size - 1):
                    with self.assertRaisesRegex(PackageError, "^character_definition_too_large$"):
                        library.check(candidate)
        self.assertFalse(library.root.exists())

    def test_package_import_limits_only_the_candidate_definition_for_a_folder_and_zip(self):
        source = self.root / "source"
        text_fixture(source, "incoming")
        definition = source / "character.json"
        data = definition.read_bytes()
        archive = self.root / "candidate.endfield-character"
        old = self.root / "old"
        text_fixture(old, "existing")
        for use_archive in (False, True):
            for over_limit in (False, True):
                with self.subTest(archive=use_archive, over_limit=over_limit):
                    definition.write_bytes(data + (b" " if over_limit else b""))
                    if use_archive:
                        archive.unlink(missing_ok=True)
                        export_package(source, archive)
                    candidate = archive if use_archive else source
                    library = Library(self.root / f"library-{use_archive}-{over_limit}")
                    library.install(old)
                    pointer = library.root / library.catalog_name
                    before = pointer.read_bytes()
                    with mock.patch.object(character_library, "MAX_DEFINITION_BYTES", len(data)):
                        if over_limit:
                            with self.assertRaisesRegex(PackageError, "^character_definition_too_large$"):
                                library.check(candidate)
                            with mock.patch.object(character_library, "validate_pack") as validate:
                                with self.assertRaisesRegex(PackageError, "^character_definition_too_large$"):
                                    library.import_path(candidate, validate_with=sys.executable)
                                validate.assert_not_called()
                            self.assertEqual(pointer.read_bytes(), before)
                            self.assertEqual(library.entries()[0]["id"], "existing")
                        else:
                            self.assertEqual(library.check(candidate)["relation"], "new")
                            library.import_path(candidate, validate_with=sys.executable)
                            self.assertEqual(library.check(candidate)["relation"], "same")
                            self.assertEqual((library.package("incoming").root / "character.json").read_bytes(), data)
                    self.assertEqual(list(library.root.glob(".importing-*")), [])

    def test_folder_import_without_a_host_limits_the_definition_but_seed_and_export_keep_working(self):
        source = self.root / "source"
        text_fixture(source)
        definition = source / "character.json"
        data = definition.read_bytes()
        library = Library(self.root / "library")
        seed = Library(self.root / "seed")
        with mock.patch.object(character_library, "MAX_DEFINITION_BYTES", len(data) - 1):
            with self.assertRaisesRegex(PackageError, "^character_definition_too_large$"):
                library.import_path(source)
            self.assertFalse(library.root.exists())
            seed.install(source)
            self.assertEqual(seed.package("aide").id, "aide")
            export_package(source, self.root / "aide.endfield-character")
        with mock.patch.object(character_library, "MAX_DEFINITION_BYTES", len(data)):
            library.import_path(source)
            self.assertEqual((library.package("aide").root / "character.json").read_bytes(), data)

    def test_full_import_rechecks_a_definition_that_grows_after_staging_starts(self):
        for use_archive in (False, True):
            with self.subTest(archive=use_archive):
                source = self.root / f"source-{use_archive}"
                text_fixture(source)
                definition = source / "character.json"
                data = definition.read_bytes()
                archive = self.root / "selected.endfield-character"
                if use_archive:
                    export_package(source, archive)
                candidate = archive if use_archive else source
                library = Library(self.root / f"library-{use_archive}")
                def changed(stage, fraction):
                    if (stage, fraction) != ("read", 0.0):
                        return
                    definition.write_bytes(data + b" ")
                    if use_archive:
                        archive.unlink()
                        export_package(source, archive)
                with mock.patch.object(character_library, "MAX_DEFINITION_BYTES", len(data)):
                    token = library.check(candidate, include_confirmation=True)["confirmation"]
                    with self.assertRaisesRegex(PackageError, "^character_definition_too_large$"):
                        library.import_path(candidate, validate_with=sys.executable, progress=changed, confirmation=token)
                self.assertFalse((library.root / library.catalog_name).exists())
                self.assertEqual(list(library.root.glob(".importing-*")), [])

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_folder_import_skips_file_manager_metadata(self):
        src = self.root / "source"; fixture(src)
        for name in (".DS_Store", "runtime/Thumbs.db", "runtime/desktop.ini"):
            (src / name).write_bytes(b"\0")
        library = Library(self.root / "library")
        library.import_path(src, validate_with=self.host())
        self.assertEqual(len(library.entries()), 1)

    def test_a_package_failure_is_its_errors_json_code_and_what_failed(self):
        from character_library import contained, package_failure
        library = Library(self.root / "library")
        src = self.root / "one"; fixture(src, "one"); library.install(src)
        installed = library.package("one")
        card = installed.root / "persona/card.json"; data = card.read_bytes()
        card.write_bytes(data[:-1] + b" ")
        with self.assertRaisesRegex(PackageError, "^file_sha_mismatch: persona/card.json$"): Package(installed.root)
        card.write_bytes(data + b" ")
        with self.assertRaisesRegex(PackageError, "^file_length_mismatch: persona/card.json$"): Package(installed.root)
        card.write_bytes(data)
        with self.assertRaisesRegex(PackageError, "^missing_or_escaping_file: persona/missing.json$"):
            contained(installed.root, "persona/missing.json")
        entry = library.snapshot()["characters"][0]
        with self.assertRaisesRegex(PackageError, "^catalog_character_identity_mismatch: entry other holds one$"):
            library.load_entry(dict(entry, id="other"))
        with mock.patch("brain.persona.render_persona", side_effect=KeyError("identity")), \
                self.assertRaisesRegex(PackageError, "^invalid_persona_or_lore: KeyError: 'identity'$"):
            Package(installed.root, deep=False)
        definition = installed.root / "character.json"; definition.write_bytes(definition.read_bytes() + b" ")
        with self.assertRaisesRegex(PackageError, "^definition_sha_mismatch: packages/one/1.0.0/character.json$"):
            library.package("one")
        for error, expected in ((PackageError("file_sha_mismatch: a.json"), ("file_sha_mismatch", "a.json")),
                                (PackageError("missing_display_name"), ("missing_display_name", None)),
                                (PackageError("invalid_alias"), ("invalid_package", "invalid_alias")),
                                (PackageError("invalid_mod_settings:shape"), ("invalid_package", "invalid_mod_settings:shape")),
                                (PackageError("pack_rejected: two\nlines"), ("pack_rejected", "two lines")),
                                (PermissionError(13, "Permission denied"), ("invalid_package", "PermissionError: [Errno 13] Permission denied")),
                                (PackageError("pack_rejected: " + "x" * 600), ("pack_rejected", "x" * 500))):
            with self.subTest(error=str(error)[:40]):
                self.assertEqual(package_failure(error), expected)

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_the_host_error_line_is_the_import_reason_and_a_host_without_one_a_load_failure(self):
        src = self.root / "source"; fixture(src)
        host = self.root / "host"
        for script, reason in (
                ("print('loader noise', file=sys.stderr)\nprint('error: pack_frame_missing: no vulkan/frame.bin in x', file=sys.stderr)\n"
                 "sys.exit(78)\n", "^pack_frame_missing: no vulkan/frame.bin in x$"),
                ("print('Segmentation fault\\n  at 0x0', file=sys.stderr)\nsys.exit(139)\n",
                 "^load_failed: host validation exited 139: Segmentation fault at 0x0$"),
                ("sys.exit(3)\n", "^load_failed: host validation exited 3$")):
            with self.subTest(reason=reason):
                host.write_text("#!" + sys.executable + "\nimport sys\n" + script, encoding="utf-8"); host.chmod(0o700)
                with self.assertRaisesRegex(PackageError, reason): Library(self.root / "library").import_path(src, validate_with=host)
        host.write_text("#!" + sys.executable + "\nimport sys\nprint('error: pack_abi_mismatch: frame v3, app v4', file=sys.stderr)\n"
                        "sys.exit(78)\n", encoding="utf-8")
        result = self.install_command(src, Library(self.root / "library"), host)
        self.assertEqual((result.returncode, result.stderr), (2, "pack_abi_mismatch: frame v3, app v4\n"))

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_host_stderr_that_is_not_utf8_is_still_the_failure_reason(self):
        src = self.root / "source"; fixture(src)
        host = self.root / "host"
        host.write_text("#!" + sys.executable + "\nimport sys\nsys.stderr.buffer.write(b'pack_rejected: \\xff')\nsys.exit(78)\n", encoding="utf-8")
        host.chmod(0o700)
        with self.assertRaisesRegex(PackageError, "^pack_rejected: \ufffd$"): Library(self.root / "library").import_path(src, validate_with=host)

    @unittest.skipIf(sys.platform == "win32", "the test runs a script through its shebang, which Windows cannot execute")
    def test_a_host_that_never_answers_fails_the_import(self):
        src = self.root / "source"; fixture(src)
        host = self.root / "host"
        host.write_text("#!" + sys.executable + "\nimport time\ntime.sleep(30)\n", encoding="utf-8"); host.chmod(0o700)
        library = Library(self.root / "library")
        with mock.patch("character_library.VALIDATE_TIMEOUT", 0.5), \
                self.assertRaisesRegex(TimeoutError, "^import_check_timeout: host validation timed out after 0.5 s$"):
            library.import_path(src, validate_with=host)
        self.assertEqual(library.entries(), [])

    def test_catalog_hash_detects_changed_definition_and_native_manifest(self):
        src = self.root / "source"; fixture(src)
        library = Library(self.root / "library"); library.install(src)
        entry = library.entries()[0]
        (Path(entry["root"]) / "character.json").write_text("{}", encoding="utf-8")
        with self.assertRaises(PackageError): library.entries()

    def test_weapon_metadata_cannot_hide_body_or_advertise_missing_appearance(self):
        source=self.root/'weapon';doc=fixture(source,weapon=True)
        package=Package(source)
        self.assertEqual(package.components['render']['weapon_visibility']['meshes'],['weapon'])
        for mode in ['body','appearance','capability']:
            changed=json.loads(json.dumps(doc))
            option=changed['components']['render']['weapon_visibility']
            if mode=='body':option['meshes']=['body']
            if mode=='appearance':option['shown_appearance']='missing'
            if mode=='capability':changed['capabilities'].remove('render.weapon_toggle')
            write_json(source/'character.json',changed)
            with self.assertRaises(PackageError):Package(source)

    def test_text_only_package_installs_and_adds_nothing_to_the_native_bundle(self):
        source = self.root / "aide"; text_fixture(source)
        package = Package(source)
        self.assertFalse(package.render_enabled)
        library = Library(self.root / "library"); library.install(source)
        entry = library.entries()[0]
        self.assertEqual((entry["id"], entry["head"], entry["game_data"]), ("aide", None, None))
        self.assertEqual(library.snapshot()["default_character"], "aide")
        native = json.loads((library.root / library.snapshot()["native_bundle"]["file"]).read_text(encoding="utf-8"))
        self.assertEqual((native["characters"], native["files"]), ([], []))
        one = self.root / "one"; fixture(one, "one"); library.install(one)
        native = json.loads((library.root / library.snapshot()["native_bundle"]["file"]).read_text(encoding="utf-8"))
        self.assertEqual([x["id"] for x in native["characters"]], ["one"])
        self.assertTrue(all(ref["file"].startswith("packages/one/") for ref in native["files"]))

    def test_text_only_import_never_runs_the_renderer(self):
        host = self.root / "host"
        host.write_text("#!" + sys.executable + "\nimport sys\nsys.exit('host_called')\n", encoding="utf-8"); host.chmod(0o700)
        source = self.root / "aide"; text_fixture(source)
        archive = self.root / "aide.endfield-character"; export_package(source, archive)
        for path in (source, archive):
            with self.subTest(path=path):
                library = Library(self.root / ("library-" + path.name))
                result = self.install_command(path, library, host)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([x["id"] for x in library.entries()], ["aide"])

    def test_text_only_package_still_needs_persona_and_dialogue(self):
        for mode, reason in [("lore", "missing_base_component"), ("card", "missing_base_component"),
                             ("capability", "missing_base_capability"), ("game_data", "unindexed_component")]:
            with self.subTest(mode=mode):
                source = self.root / mode; doc = text_fixture(source)
                if mode in ("lore", "card"): del doc["components"]["persona"][mode]
                if mode == "capability": doc["capabilities"] = []
                if mode == "game_data": doc["components"]["game_data"] = dict(file="game-data/profile.json", sha256="0" * 64, byte_count=1)
                write_json(source / "character.json", doc)
                with self.assertRaisesRegex(PackageError, reason): Package(source)

    def test_render_package_needs_a_game_but_not_a_head_or_ui_assets(self):
        for mode, reason in [("head", None), ("game", "invalid_character_id"), ("capability", None)]:
            with self.subTest(mode=mode):
                source = self.root / mode; doc = fixture(source)
                if mode == "head": del doc["components"]["ui"]["head"]
                if mode == "game": del doc["game"]
                if mode == "capability": doc["capabilities"].remove("ui.assets")
                write_json(source / "character.json", doc)
                if reason is None: Package(source); continue
                with self.assertRaisesRegex(PackageError, reason): Package(source)

    def test_render_package_from_another_game_needs_no_game_data_or_head(self):
        source = self.root / "imported"; doc = fixture(source)
        doc["game"] = "other_game"
        del doc["components"]["game_data"], doc["components"]["ui"]
        doc["capabilities"] = [x for x in doc["capabilities"] if x not in ("game_data.basic", "ui.assets")]
        write_json(source / "character.json", doc)
        package = Package(source)
        self.assertTrue(package.render_enabled)
        view = package.view()
        self.assertEqual((view["head"], view["game_data"]), (None, None))

    def test_committed_sample_library_is_consistent(self):
        sample = Path(__file__).resolve().parents[3] / "characters/sample-library"
        library = Library(sample)
        self.assertEqual(library.snapshot()["default_character"], "aide")
        packages = library.packages()
        self.assertEqual([p.id for p in packages], ["aide"])
        package = Package(packages[0].root)
        self.assertFalse(package.render_enabled)
        self.assertEqual(package.document["display"]["name"], {"zh-Hans": "助手", "en": "Aide"})
        native = json.loads((sample / library.snapshot()["native_bundle"]["file"]).read_text(encoding="utf-8"))
        self.assertEqual(native["characters"], [])


if __name__ == "__main__": unittest.main()
