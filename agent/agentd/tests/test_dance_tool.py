"""The songs of the MMD library through dance_tool, beside a character whose package they leave as it is."""
import contextlib
import io
import json
import math
import mmap
import os
from pathlib import Path
import shutil
import struct
import sys
import unittest
from unittest import mock
import wave

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_character_library import tool_call, tool_command
import test_motion_tool
from test_mmd_songs import font_file
from test_motion_tool import needs_numpy
import dance_tool

GB = 1024 ** 3


@contextlib.contextmanager
def mapped(path):
    """The bytes of path as a renderer has them: on Windows its file is open for others to delete, and mapped."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        import msvcrt
        kernel = ctypes.WinDLL("kernel32", use_last_error=True); kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        handle = kernel.CreateFileW(str(path), 0x80000000, 1 | 4, None, 3, 0, None)
        if handle == wintypes.HANDLE(-1).value: raise ctypes.WinError(ctypes.get_last_error())
        file = os.fdopen(msvcrt.open_osfhandle(handle, os.O_RDONLY), "rb")
    else: file = path.open("rb")
    with file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as held: yield held


@needs_numpy
class DanceToolTests(unittest.TestCase):
    setUp, success, wav = (getattr(test_motion_tool.MotionToolTests, name) for name in ("setUp", "success", "wav"))

    def installed(self, others=()):
        self.library, _ = test_motion_tool.MotionToolTests.installed(self, others)
        self.songs, self.cache = self.library.root / "mmd-library", self.library.root / "mmd-library/cache"
        return self.library

    def vmd(self, name, seconds=1, turn=.2, **more):
        from agentic_complex_build.mmd.io import Vmd, BoneKey
        from mmd_fixtures import write_vmd
        path = self.root / (name + ".vmd")
        write_vmd(Vmd(bones=[BoneKey("上半身", 0, (0, 0, 0), (0, 0, 0, 1)),
                             BoneKey("上半身", 30 * seconds, (0, 0, 0), (0, math.sin(turn), 0, math.cos(turn)))], **more), path)
        return path

    def run_tool(self, command, *args): return tool_call(dance_tool, command, "--library", self.library.root, *args)

    def tool(self, command, *args): return self.success(self.run_tool(command, *args))

    def refused(self, command, *args):
        result = self.run_tool(command, *args)
        self.assertEqual(result.returncode, 2, result.stdout)
        return json.loads(result.stderr.splitlines()[-1])["reason"]

    def add(self, *dances, stage=None, lyrics=(None, None), camera=None):
        """import's results for dances, each (VMD, music or None) and maybe (its vocal, start, volume); stage: (the file, folder or ZIP, the model in it), lyrics: (the file, its start) and camera: a VMD of them all."""
        plan = self.root / "plan.json"
        plan.write_text(json.dumps([dict(source=str(vmd), morph=[], camera=camera and str(camera), bgm=bgm and str(bgm), bgm_start=None, vocal=vocal and str(vocal), vocal_start=start,
                                         vocal_volume=volume, stage=stage and dict(path=str(stage[0]), model=stage[1]), lyrics=lyrics[0] and str(lyrics[0]), lyrics_start=lyrics[1], title=vmd.stem, project="p", role="r")
                                    for vmd, bgm, *more in dances for vocal, start, volume in more or [(None, None, None)]]), encoding="utf-8")
        return self.tool("import", "--plan", plan)["results"]

    def bake(self, action, character="fixture", limit=GB, *more):
        return Path(self.tool("bake", "--character", character, "--action", action, "--limit", limit, *more)["folder"])

    def listed(self): return {e["id"]: e for e in self.tool("list")["entries"]}

    def sources(self): return {p.name for p in (self.songs / "sources").iterdir()}

    def test_an_import_takes_what_it_can_changes_no_character_and_says_of_each_other_dance_why_not(self):
        library = self.installed()
        files = lambda: {p.relative_to(library.root).as_posix(): p.read_bytes() for p in library.root.rglob("*")
                         if p.is_file() and not p.is_relative_to(self.songs) and not p.name.endswith("lock")}
        before = files()
        noise = self.root / "noise.mp3"; noise.write_bytes(bytes(100))
        left, right = self.vmd("duo左"), self.vmd("duo右", 2)  # one name once it is an id
        cut = self.root / "cut.vmd"; cut.write_bytes(left.read_bytes()[:100])
        tail = self.root / "tail.vmd"; tail.write_bytes(self.vmd("whole", 3).read_bytes() + b"rest")
        results = self.add((left, self.wav("song.wav")), (cut, None), (right, noise), (right, None), (left, self.wav("song.wav")), (tail, None),
                           (self.vmd("long", 361), None))
        self.assertEqual([r.get("reason") for r in results], [None, "vmd_incomplete", "music_unreadable", None, "already_imported", None, "too_long"])
        self.assertIn("noise.mp3", results[2]["detail"])
        self.assertEqual([results[n]["warnings"] for n in (0, 5)], [[], ["vmd_tail"]])
        listed = self.listed()
        self.assertEqual([(listed[results[n]["id"]]["duration_s"], listed[results[n]["id"]]["bgm"]) for n in (0, 3, 5)], [(1, dict(name="song.wav", offset_s=None)), (2, None), (3, None)])
        self.assertEqual((len(listed), len(self.sources())), (3, 4), "the library keeps the files of the dances it took")
        self.assertEqual(files(), before)
        self.assertEqual(self.add((left, self.wav("song.wav")))[0]["reason"], "already_imported")

    def test_a_file_that_does_not_read_or_copy_leaves_the_other_dances(self):
        library = self.installed()
        plan = self.root / "plan.json"; music = self.wav("song.wav")
        plan.write_text(json.dumps([dict(source=str(self.vmd(n, seconds)), morph=[], camera=None, bgm=str(music) if n == "b" else None, bgm_start=None, vocal=None, stage=None, lyrics=None, title=n, project=None, role=None)
                                    for seconds, n in enumerate("abc", 1)]), encoding="utf-8")
        copy = dance_tool.clone_or_copy
        def broken(source, target):
            if Path(source) == music: raise PermissionError(13, "denied")
            return copy(source, target)
        args = mock.Mock(library=library.root, plan=plan)
        with mock.patch.object(dance_tool, "clone_or_copy", broken): results = dance_tool.import_songs(args)["results"]
        self.assertEqual([r.get("reason") for r in results], [None, "file_access_denied", None])
        self.assertEqual({e["title"] for e in self.listed().values()}, {"a", "c"})
        with mock.patch.object(dance_tool, "packed", side_effect=OSError("gone")): results = dance_tool.import_songs(args)["results"]
        self.assertEqual([r.get("reason") for r in results], ["internal"] * 3)

    def test_a_song_whose_music_the_cache_lost_meanwhile_gets_it_again(self):
        self.installed(["other"])
        [song] = self.add((self.vmd("dance"), self.wav("song.wav")))
        self.bake(song["id"])
        library = dance_tool.Library(self.library.root); package = dance_tool.find(library, "other"); lost = []
        def another_bakes_trim(*_):
            if not lost: lost.append(dance_tool.drop(self.cache / song["id"]))
        with mock.patch.object(dance_tool, "trim", another_bakes_trim): folder = dance_tool.baked(library, package, song["id"], GB)
        self.assertEqual((lost, (folder / "dance.json").is_file(), (folder.parent / "music.wav").is_file()), ([True], True, True))

    def test_a_song_is_baked_for_the_one_who_dances_it_with_its_music_and_kept_for_the_next_time(self):
        self.installed(others=["second"])
        # As the shell runs it: what an import and a bake load is found from the script alone.
        self.run_tool = lambda command, *args: tool_command("dance_tool.py", command, "--library", self.library.root, *args)
        [song] = self.add((self.vmd("slow"), self.wav("a.wav")))
        folder = self.bake(song["id"])
        dance = json.loads((folder / "dance.json").read_text(encoding="utf-8"))
        self.assertEqual({key: dance[key] for key in ("action", "clip", "length", "face", "camera", "music", "stance_start", "stance_end")},
                         dict(action="mmd_slow", clip="imported_vmd_slow", length=1, face=False, camera=False, music=True, stance_start="stand", stance_end="stand"))
        body = json.loads((folder / "body.json").read_text(encoding="utf-8"))
        self.assertEqual((body["name"], body["length"], (folder / "body.keys").read_bytes()[:8]), ("imported_vmd_slow", 1, b"EFKEY002"))
        self.assertTrue((folder.parent / "music.wav").is_file())
        made = (folder / "body.keys").stat().st_ino
        self.assertEqual((self.bake(song["id"]), (folder / "body.keys").stat().st_ino), (folder, made))
        self.assertEqual(self.bake(song["id"], "second").parent, folder.parent, "the two share the music")
        # Her package as it is after an update.
        package = self.library.package("fixture").path; os.utime(package, (1, 1))
        self.assertNotEqual(self.bake(song["id"]), folder); self.assertFalse(folder.exists())

    def test_the_cache_gives_up_the_songs_played_longest_ago_and_none_that_plays(self):
        self.installed()
        songs = [r["id"] for r in self.add(*((self.vmd("s%d" % n, 1, .1 + n / 10), None) for n in range(4)))]
        size = lambda name: sum(p.stat().st_size for p in (self.cache / name).rglob("*") if p.is_file())
        held = lambda: {p.name for p in self.cache.iterdir()}
        for n, song in enumerate(songs[:3]): self.bake(song); os.utime(self.cache / song, (n + 1, n + 1))
        two = size(songs[0]) * 2 + size(songs[0]) // 2
        self.bake(songs[3], "fixture", two, "--keep", songs[0])
        self.assertEqual(held(), {songs[0], songs[3]}, "the first plays")
        for n, song in enumerate((songs[0], songs[3])): os.utime(self.cache / song, (n + 1, n + 1))
        self.bake(songs[0], "fixture", two); self.bake(songs[1], "fixture", two)
        self.assertEqual(held(), {songs[0], songs[1]}, "playing a song keeps it")
        self.tool("trim", "--limit", 0, "--keep", songs[1]); self.assertEqual(held(), {songs[1]})
        self.assertEqual(set(self.listed()), set(songs))

    def test_a_song_that_cannot_be_baked_says_why_in_the_list_until_it_can(self):
        self.installed()
        [song] = self.add((self.vmd("one"), None)); [file] = self.sources()
        (self.songs / "sources" / file).rename(self.root / file)
        self.assertEqual(self.refused("bake", "--character", "fixture", "--action", song["id"], "--limit", GB), "no_source")
        self.assertEqual(self.listed()[song["id"]]["failed"], {"fixture": "no_source"})
        (self.root / file).rename(self.songs / "sources" / file)
        self.bake(song["id"]); self.assertEqual(self.listed()[song["id"]]["failed"], {})
        self.assertEqual(self.refused("bake", "--character", "fixture", "--action", "mmd_none", "--limit", GB), "unknown_action")

    def test_other_music_clears_why_the_song_could_not_be_baked_for_the_others(self):
        self.installed(others=["second"])
        [song] = self.add((self.vmd("one"), self.wav("first.wav"))); action = song["id"]; self.bake(action)
        [music] = [name for name in self.sources() if name.endswith(".wav")]; path = self.songs / "sources" / music
        path.rename(self.root / music); self.assertEqual(self.refused("bake", "--character", "second", "--action", action, "--limit", GB), "no_source")
        (self.root / music).rename(path)
        self.tool("media", "--action", action, "--bgm-start", 0); self.assertEqual(self.listed()[action]["failed"], {"second": "no_source"}, "the same music")
        with (self.root / "second.wav").open("wb") as file: file.write((self.root / "first.wav").read_bytes()[:-400])
        self.tool("media", "--action", action, "--bgm", self.root / "second.wav"); self.assertEqual(self.listed()[action]["failed"], {})

    def test_other_music_a_new_name_and_a_deleted_song_that_comes_back(self):
        self.installed()
        [song] = self.add((self.vmd("one"), self.wav("first.wav"))); action = song["id"]
        detail = lambda: self.tool("detail", "--character", "fixture", "--action", action, "--limit", GB)["detail"]
        music = lambda: self.listed()[action]["bgm"]
        self.assertEqual((music()["name"], len(detail()["lanes"]["loudness"])), ("first.wav", 20 * self.listed()[action]["duration_s"]))
        with (self.root / "second.wav").open("wb") as file: file.write((self.root / "first.wav").read_bytes()[:-400])
        self.tool("media", "--action", action, "--bgm", self.root / "second.wav")
        self.assertEqual((music()["name"], len(self.sources())), ("second.wav", 2), "the first music is gone")
        self.tool("media", "--action", action, "--no-bgm")
        self.assertEqual((music(), detail()["lanes"]["loudness"]), (None, None))
        self.tool("rename", "--action", action, "--title", " 慢舞 ")
        self.assertEqual(self.listed()[action]["title"], "慢舞")
        self.assertEqual(self.refused("rename", "--action", action, "--title", " "), "bad_title")
        self.tool("remove", "--action", action)
        self.assertEqual((self.listed(), (self.cache / action).exists(), len(self.sources())), ({}, False, 1))
        self.tool("restore", "--action", action)
        self.bake(action); self.assertEqual(self.listed()[action]["title"], "慢舞")
        self.tool("remove", "--action", action)
        index = self.songs / "index.json"; doc = json.loads(index.read_bytes())
        doc["entries"][0]["removed_at"] = "2026-01-01T00:00:00+00:00"; index.write_text(json.dumps(doc), encoding="utf-8")
        self.assertEqual(self.refused("restore", "--action", action), "unknown_action")
        self.add((self.vmd("two", 2), None)); self.assertEqual(len(self.sources()), 1, "a week is over")
        # A new filename, the same source: the show still refers to the original id.
        back, duplicate = self.add((self.vmd("renamed"), None), (self.vmd("again"), None))
        self.assertEqual((back["id"], duplicate["reason"]), (action, "already_imported"))
        self.assertEqual(self.listed()[action]["title"], "renamed")
        # Windows let the bake stay behind: a renderer had it open when the song was deleted.
        folder = self.bake(action); self.tool("remove", "--action", action)
        folder.mkdir(parents=True); (folder / "dance.json").write_text("{}", encoding="utf-8")
        self.add((self.vmd("renamed"), None)); self.assertFalse(folder.exists())

    def test_music_moved_in_its_dance_keeps_the_bake_and_is_the_same_when_the_song_is_made_again(self):
        self.installed()
        [song, silent] = self.add((self.vmd("one"), self.wav("song.wav")), (self.vmd("two", 2), None)); action = song["id"]
        folder = self.bake(action); music = folder.parent / "music.wav"; body = (folder / "body.keys").stat().st_mtime_ns; before = music.read_bytes()
        self.tool("media", "--action", action, "--bgm-start", -.25)
        moved = music.read_bytes(); lead = 44 + 12000 * 4
        self.assertEqual((moved[44:lead], moved[lead:lead + 4000], len(moved)), (bytes(48000), before[44:4044], len(before)))
        self.assertEqual((self.bake(action), (folder / "body.keys").stat().st_mtime_ns), (folder, body))
        self.assertEqual(self.listed()[action]["bgm"]["offset_s"], -.25)
        self.tool("media", "--action", action, "--bgm-start", 0)
        self.assertEqual(self.add((self.root / "one.vmd", self.root / "song.wav"))[0]["reason"], "already_imported", "a start left empty is a start at 0")
        self.tool("media", "--action", action, "--bgm-start", -.25)
        self.tool("trim", "--limit", 0); self.bake(action)
        self.assertEqual(music.read_bytes(), moved)
        self.tool("trim", "--limit", 0); self.tool("media", "--action", action, "--bgm-start", 0); self.bake(action)
        self.assertEqual(music.read_bytes(), before, "moved while the cache had let it go")
        self.assertEqual(self.refused("media", "--action", silent["id"], "--bgm-start", 1), "no_source")

    def test_a_vocal_is_mixed_into_the_music_and_changed_without_a_new_bake(self):
        self.installed()
        def tone(name, left):
            with wave.open(str(self.root / name), "wb") as audio:
                audio.setparams((2, 2, 48000, 0, "NONE", "not compressed")); audio.writeframes(struct.pack("<hh", left, 0) * 48000)
            return self.root / name
        inst, voice, other = tone("inst.wav", 1000), tone("voice.wav", 200), tone("other.wav", 300)
        [song, plain, another] = self.add((self.vmd("one"), inst, (voice, -.5, 2)), (self.vmd("one"), inst), (self.vmd("one"), inst, (other, None, 1)))
        self.assertEqual([r["ok"] for r in (song, plain, another)], [True] * 3, "each vocal makes a dance of its own")
        action = song["id"]; folder = self.bake(action); body = (folder / "body.keys").stat().st_mtime_ns
        def heard():
            """The left channel before and after the half second, with the bake as it was."""
            with wave.open(str(folder.parent / "music.wav"), "rb") as audio: data = audio.readframes(48000)
            self.assertEqual((folder / "body.keys").stat().st_mtime_ns, body)
            return tuple(struct.unpack_from("<h", data, 4 * frame)[0] for frame in (100, 30000))
        self.assertEqual(heard(), (1000, 1400))
        self.tool("media", "--action", action, "--vocal-start", 0, "--vocal-volume", .5); self.assertEqual(heard(), (1100, 1100))
        self.assertEqual(self.listed()[action]["vocal"], dict(name="voice.wav", offset_s=0, volume=.5))
        self.tool("media", "--action", action, "--vocal", other); self.assertEqual(heard(), (1300, 1300))
        self.tool("remove", "--action", another["id"]); self.tool("remove", "--action", plain["id"])
        self.tool("trim", "--limit", 0); self.assertEqual(self.bake(action), folder); body = (folder / "body.keys").stat().st_mtime_ns
        self.assertEqual(heard(), (1300, 1300), "the library kept the vocal")
        self.tool("media", "--action", action, "--no-vocal"); self.assertEqual(heard(), (1000, 1000))
        # A dance of the library as versions without vocals wrote it.
        index = self.songs / "index.json"; doc = json.loads(index.read_bytes())
        for entry in doc["entries"]: del entry["vocal"]
        index.write_text(json.dumps(doc), encoding="utf-8")
        self.assertIsNone(self.listed()[action]["vocal"])
        self.assertEqual(self.refused("media", "--action", action, "--vocal-volume", 1), "no_source")
        self.tool("media", "--action", action, "--vocal", voice, "--vocal-start", -.5); self.assertEqual(heard(), (1000, 1200))
        self.tool("media", "--action", action, "--no-bgm")
        self.assertEqual((self.listed()[action]["bgm"], self.listed()[action]["vocal"]), (None, None))
        self.assertEqual(self.refused("media", "--action", action, "--vocal", voice), "no_source")

    def hall(self, name, **shape):
        from stage_fixtures import write_stage
        return write_stage(self.root / name, **shape)

    def shown(self, folder):
        """stage.json of the stage behind the bake folder; None without one."""
        from character_library import container
        path = folder.parent / "stage.acstage"
        return json.loads(container.Package(path).read("stage.json")) if path.exists() else None

    def test_dances_share_one_copy_of_their_stage_which_changes_without_a_new_bake(self):
        self.installed()
        hall = self.hall("hall"); bare = self.hall("bare"); [path.unlink() for path in (bare.parent / "tex").iterdir()]
        archive = shutil.make_archive(str(self.root / "packed"), "zip", self.root, "hall")
        [one] = self.add((self.vmd("one"), self.wav("song.wav")), stage=(hall, "stage.pmx")); [two] = self.add((self.vmd("two", 2), None), stage=(archive, "hall/stage.pmx"))
        self.assertEqual([len([name for name in self.sources() if name.endswith(".zip")]), self.listed()[two["id"]]["stage"]], [1, dict(name="stage.pmx")])
        action = one["id"]; folder = self.bake(action); music = folder.parent / "music.wav"
        made = lambda: [path.stat().st_mtime_ns for path in (folder / "body.keys", music)]
        before = made(); self.assertEqual(len(self.shown(folder)["textures"]), 3)
        self.tool("media", "--action", action, "--stage", bare, "--stage-model", "stage.pmx"); self.assertEqual((len(self.shown(folder)["textures"]), made()), (0, before))
        self.tool("trim", "--limit", 0); self.assertEqual(self.bake(action), folder); before = made()
        self.assertEqual(len(self.shown(folder)["textures"]), 0, "the library kept the new one")
        self.tool("media", "--action", action, "--no-stage"); self.assertEqual((self.shown(folder), made(), self.listed()[action]["stage"]), (None, before, None))
        self.assertEqual(len(self.shown(self.bake(two["id"]))["textures"]), 3, "the other dance has its own still")
        self.tool("media", "--action", two["id"], "--no-stage"); self.assertFalse([name for name in self.sources() if name.endswith(".zip")])
        index = self.songs / "index.json"; doc = json.loads(index.read_bytes())
        for entry in doc["entries"]: del entry["stage"]
        index.write_text(json.dumps(doc), encoding="utf-8")
        self.assertIsNone(self.listed()[action]["stage"], "a library of before there were stages")

    def test_a_stage_that_does_not_read_stops_neither_the_import_nor_the_dance(self):
        self.installed()
        broken = self.root / "broken.pmx"; broken.write_bytes(b"PMX nothing")
        [plain] = self.add((self.vmd("one"), None), stage=(broken, "broken.pmx"))
        self.assertIn("pmx_version", plain["stage_error"]); self.assertIsNone(self.listed()[plain["id"]]["stage"])
        [song] = self.add((self.vmd("two", 2), None), stage=(self.hall("hall"), "stage.pmx")); action = song["id"]
        self.assertIsNone(song["stage_error"])
        self.assertEqual(self.refused("media", "--action", action, "--stage", broken, "--stage-model", "broken.pmx"), "bad_stage")
        self.assertEqual(self.listed()[action]["stage"], dict(name="stage.pmx"))
        [kept] = [path for path in (self.songs / "sources").iterdir() if path.suffix == ".zip"]; kept.unlink()
        folder = self.bake(action); self.assertTrue((folder / "dance.json").is_file())
        self.assertIn("stage.pmx", (folder.parent / "stage.acstage").read_text(encoding="utf-8"), "the renderer finds no stage in it and tells the page")

    def test_the_pictures_a_stage_goes_without_are_named_when_it_is_chosen(self):
        self.installed(); hall = self.hall("hall"); tex = hall.parent / "tex"
        (tex / "floor.png").unlink(); (tex / "wall.png").write_bytes(b"DDS " + bytes(124)); (tex / "hedge.png").write_bytes((tex / "hedge.png").read_bytes()[:200])
        lost = ["missing_texture:tex\\floor.png", "image_format:tex\\Wall.PNG", "image_format:tex\\hedge.png"]
        [song] = self.add((self.vmd("one"), None), stage=(hall, "stage.pmx")); self.assertEqual((song["stage_error"], song["stage_left_out"]), (None, lost))
        media = lambda *change: self.tool("media", "--action", song["id"], *change)["stage_left_out"]
        self.assertEqual(media("--stage", self.hall("whole"), "--stage-model", "stage.pmx"), [])
        self.assertEqual((media("--stage", hall, "--stage-model", "stage.pmx"), media("--no-stage")), (lost, []))

    def test_a_stage_the_renderer_reads_is_replaced_and_taken_away(self):
        self.installed()
        [song] = self.add((self.vmd("one"), None), stage=(self.hall("hall"), "stage.pmx")); action = song["id"]; folder = self.bake(action); path = folder.parent / "stage.acstage"
        for change in (("--stage", self.hall("tall", pillar=((-9, 0, -7), (-6, 30, -4))), "--stage-model", "stage.pmx"), ("--no-stage",)):
            before = path.read_bytes()
            with mapped(path) as held:
                self.tool("media", "--action", action, *change)
                self.assertEqual(bytes(held[:len(before)]), before)
            self.assertNotEqual(path.exists() and path.read_bytes(), before)

    def test_the_stages_of_what_the_user_picks_are_told_from_its_characters(self):
        from test_model_import_pmx import Figure
        folder = self.root / "MMD"; hall = self.hall("MMD/Hall"); (folder / "girl.pmx").write_bytes(Figure().bytes()); (folder / "broken.pmx").write_bytes(b"PMX nothing")
        from stage_fixtures import WHITE, box, pmx
        (folder / "Chair.pmx").write_bytes(pmx([("椅子", box((0, 0, 0), (6, 10, 6)), *WHITE, -1, False)], []))
        found = lambda source: [(s["path"], s["model"], s["name"]) for s in self.success(tool_command("dance_tool.py", "stages", "--source", source))["stages"]]
        self.assertEqual(found(folder), [(str(folder), "Hall/stage.pmx", "stage.pmx"), (str(folder), "Chair.pmx", "Chair.pmx")])
        archive = shutil.make_archive(str(self.root / "packed"), "zip", folder); self.assertEqual([s[1] for s in found(archive)], ["Hall/stage.pmx", "Chair.pmx"])
        for file in (hall, folder / "girl.pmx"): self.assertEqual(found(file), [(str(file), file.name, file.name)], "a file picked by itself is the user's word")
        why = lambda source: json.loads(tool_command("dance_tool.py", "stages", "--source", source).stderr.splitlines()[-1])["reason"]
        self.assertEqual(why(folder / "broken.pmx"), "bad_stage")
        shutil.rmtree(hall.parent); (folder / "Chair.pmx").unlink(); (folder / "broken.pmx").unlink(); self.assertEqual(why(folder), "no_stage")

    def test_the_stage_a_scan_finds_beside_a_dance_comes_with_its_pictures(self):
        """Its model lies in a folder of its own, and its pictures beside that folder."""
        self.installed(); hall = self.hall("Song/Stage"); stage = hall.parent; (stage / "model").mkdir()
        (stage / "model/stage.pmx").write_bytes(hall.read_bytes().replace("tex\\".encode("utf-16-le"), "..\\\\".encode("utf-16-le"))); hall.unlink()
        for picture in (stage / "tex").iterdir(): picture.rename(stage / picture.name)
        shutil.copy(self.vmd("one"), self.root / "Song/dance.vmd"); archive = Path(shutil.make_archive(str(self.root / "packed"), "zip", self.root, "Song"))
        for turn, source in enumerate((self.root / "Song", archive)):
            with self.subTest(source.name):
                found = self.success(tool_command("dance_tool.py", "scan", "--source", source, "--unpack-to", self.root / ("unpacked%d" % turn))); [song] = found["songs"]; [hall] = song["stages"]
                self.assertEqual((hall["name"], song["suggested"]["media"][0]["stage"], found["ignored"]), ("stage.pmx", 0, []))
                [dance] = self.add((self.vmd("one", turn + 1), None), stage=(hall["path"], hall["model"]))
                self.assertEqual((dance["stage_error"], len(self.shown(self.bake(dance["id"]))["textures"])), (None, 3))

    def test_an_effect_file_is_kept_with_the_fonts_it_names_and_the_names_nobody_has_are_told(self):
        self.installed(); folder = self.root / "words"; (folder / "fonts").mkdir(parents=True)
        (folder / "fonts/one.ttf").write_bytes(font_file({1: "Mine Only"})); (folder / "fonts/two.ttf").write_bytes(font_file({1: "Not Asked"}))
        script = "Format: Name, Fontname\nStyle: Default,Mine Only\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,a{\\fnNo Such Face}b"
        path = folder / "fx.ass"; path.write_text(script, encoding="utf-16")
        [song] = self.add((self.vmd("one"), None), lyrics=(path, None)); action = song["id"]; self.assertEqual(song["fonts_missing"], ["No Such Face"])
        told = lambda: self.tool("detail", "--character", "fixture", "--action", action, "--limit", GB)["detail"]["lyrics"]
        kept = told(); sources = self.songs / "sources"
        self.assertEqual(((sources / kept["script"]).read_text(encoding="utf-8"), [(sources / name).read_bytes() for name in kept["fonts"]]), (script, [(folder / "fonts/one.ttf").read_bytes()]))
        path.write_text(script + "\n[Fonts]\nfontname: face.ttf", encoding="utf-8")
        self.assertEqual(self.tool("media", "--action", action, "--lyrics", path)["fonts_missing"], [], "it may carry them itself")
        self.assertTrue(all((sources / name).exists() for name in told()["fonts"]), "a change keeps the fonts in use")
        self.tool("media", "--action", action, "--no-lyrics"); self.assertFalse([name for name in self.sources() if name.endswith((".ass", ".ttf"))])

    def test_lyrics_are_kept_as_their_lines_and_changed_moved_hidden_and_taken_away_without_a_new_bake(self):
        self.installed()
        def text(name, *said):
            path = self.root / name; path.write_text("".join("[00:0%d.00]%s\n" % line for line in enumerate(said, 1)), encoding="utf-8"); return path
        broken = text("broken.lrc")
        [song] = self.add((self.vmd("one"), self.wav("song.wav")), lyrics=(text("song.lrc", "あ", "い"), -.5)); action = song["id"]
        self.assertEqual([self.add((self.vmd("one"), self.wav("song.wav")), lyrics=(self.root / name, start))[0].get("reason") for name, start in (("song.lrc", -.5), ("broken.lrc", None))], ["already_imported", "bad_lyrics"])
        folder = self.bake(action); music = folder.parent / "music.wav"; made = lambda: [path.stat().st_mtime_ns for path in (folder / "body.keys", music)]; before = made()
        def held():
            """The words the dance has, and how the list has them."""
            kept = self.listed()[action]["lyrics"]; file = json.loads((self.songs / "sources" / kept["file"]).read_text(encoding="utf-8"))
            self.assertEqual((self.tool("detail", "--character", "fixture", "--action", action, "--limit", GB)["detail"]["lyrics"], made()), (dict(lines=file), before))
            return [line["rows"][0]["text"] for line in file], kept["name"], kept["offset_s"], kept["shown"]
        self.assertEqual(held(), (["あ", "い"], "song.lrc", -.5, True))
        media = lambda *change: self.tool("media", "--action", action, *change)
        media("--bgm-start", 0, "--no-lyrics-shown", "--lyrics-start", 1); self.assertEqual(held(), (["あ", "い"], "song.lrc", 1, False))
        self.assertEqual(self.refused("media", "--action", action, "--lyrics", broken), "bad_lyrics")
        media("--lyrics", text("new.srt.lrc", "う")); self.assertEqual(held(), (["う"], "new.srt.lrc", None, True), "a new file shows, from its own start")
        self.assertEqual(len([name for name in self.sources() if name.endswith(".json")]), 1)
        media("--no-lyrics"); self.assertIsNone(self.listed()[action]["lyrics"]); self.assertFalse([name for name in self.sources() if name.endswith(".json")])
        self.assertEqual((self.refused("media", "--action", action, "--lyrics-shown"), made()), ("no_source", before))
        media("--lyrics", self.root / "song.lrc"); media("--no-bgm"); self.assertEqual(self.listed()[action]["lyrics"]["name"], "song.lrc", "they show without music too")
        index = self.songs / "index.json"; doc = json.loads(index.read_bytes())
        for entry in doc["entries"]: del entry["lyrics"]
        index.write_text(json.dumps(doc), encoding="utf-8"); self.assertIsNone(self.listed()[action]["lyrics"], "a library of before there were lyrics")

    def camera(self):
        from agentic_complex_build.mmd.io import Vmd
        from mmd_fixtures import write_vmd
        path = self.root / "camera.vmd"; curves = bytes([20, 107, 20, 107] * 6)
        write_vmd(Vmd(cameras=[(frame, distance, (0, 10, 0), (0, 0, 0), curves, 30, 0) for frame, distance in ((0, -40.), (10, -40.), (11, -10.), (30, -10.))]), path)
        return path

    def test_a_dances_own_camera_is_left_out_and_taken_back_without_a_new_bake(self):
        self.installed(others=["second"])
        [song] = self.add((self.vmd("one"), self.wav("song.wav")), camera=self.camera()); [plain] = self.add((self.vmd("two", 2), None)); action = song["id"]
        folders = [self.bake(action), self.bake(action, "second")]
        made = lambda: [path.stat().st_mtime_ns for path in (folders[0].parent / "music.wav", *(folder / name for folder in folders for name in ("body.keys", "camera.json")))]
        before = made()
        def seen():
            """Whether each bake and the list use the camera; the dance page has its cuts either way."""
            self.assertEqual((self.tool("detail", "--character", "fixture", "--action", action, "--limit", GB)["detail"]["camera"]["cuts"], made()), ([round(11 / 30, 3)], before))
            return [json.loads((folder / "dance.json").read_text(encoding="utf-8"))["camera"] for folder in folders] + [self.listed()[action]["use_camera"]]
        self.assertEqual(seen(), [True] * 3)
        self.tool("media", "--action", action, "--no-use-camera"); self.assertEqual(seen(), [False] * 3)
        self.tool("trim", "--limit", 0); folders = [self.bake(action), self.bake(action, "second")]; before = made()
        self.assertEqual(seen(), [False] * 3, "made again as chosen")
        self.tool("media", "--action", action, "--use-camera"); self.assertEqual(seen(), [True] * 3)
        self.assertEqual(self.refused("media", "--action", plain["id"], "--no-use-camera"), "no_source")

    def test_a_part_a_weaker_face_and_marks_need_no_new_bake(self):
        self.installed(others=["second"])
        [song] = self.add((self.vmd("one", 4), None)); action = song["id"]; folders = [self.bake(action), self.bake(action, "second")]
        def seen(folders):
            told = self.listed()[action]
            said = [json.loads((folder / "dance.json").read_text(encoding="utf-8")) for folder in folders]
            self.assertEqual(said[0]["from"], said[1]["from"])
            return told["trim"], told["face_weight"], [(m["t"], m["name"]) for m in told["marks"]], (said[1]["from"], said[1]["to"], said[1]["face_weight"])
        self.assertEqual(seen(folders), (None, 1, [], (0, 0, 1)))
        marks = [dict(t=3, name=""), dict(t=1.5, name="副歌")]
        self.tool("media", "--action", action, "--trim", 1, 99, "--face-weight", .4, "--marks", json.dumps(marks))
        after = ([1, 4], .4, [(1.5, "副歌"), (3, "")], (1, 4, .4))
        self.assertEqual(seen(folders), after, "it ends with the dance at the latest")
        self.tool("trim", "--limit", 0); folders = [self.bake(action), self.bake(action, "second")]
        self.assertEqual(seen(folders), after, "made again as chosen")
        self.tool("media", "--action", action, "--no-trim"); self.assertEqual(seen(folders)[0], None)
        self.assertEqual(self.refused("media", "--action", action, "--trim", 2, 1), "bad_source")
        for start in (4, 5): self.assertEqual((self.refused("media", "--action", action, "--trim", start, 12), seen(folders)[0]), ("bad_source", None))

    def test_a_dance_whose_foot_ik_is_changed_is_made_again(self):
        self.installed(); [song] = self.add((self.vmd("one"), None)); action = song["id"]; folder = self.bake(action)
        baked = lambda: json.loads((self.bake(action) / "body.json").read_text(encoding="utf-8"))["curve_provenance"]["foot_ik"]
        self.assertEqual((self.listed()[action]["foot_ik"], baked()), ("file", True))
        self.tool("media", "--action", action, "--foot-ik", "file"); self.assertTrue(folder.exists(), "as it was")
        self.tool("media", "--action", action, "--foot-ik", "off"); self.assertFalse(folder.exists())
        self.assertEqual((self.listed()[action]["foot_ik"], baked()), ("off", False))

    def test_options_changed_while_a_song_is_being_made_are_in_the_song(self):
        library = self.installed(); [song] = self.add((self.vmd("one"), None), camera=self.camera()); changes = [1]
        def change(stage, fraction):
            if changes: changes.clear(); self.tool("media", "--action", song["id"], "--no-use-camera", "--foot-ik", "off")
        folder = dance_tool.baked(library, library.package("fixture"), song["id"], GB, progress=change)
        read = lambda name: json.loads((folder / name).read_text(encoding="utf-8"))
        self.assertEqual((read("dance.json")["camera"], read("body.json")["curve_provenance"]["foot_ik"]), (False, False))
        changes.append(1)
        def fail(stage, fraction):
            if changes: changes.clear(); self.tool("media", "--action", song["id"], "--foot-ik", "file"); dance_tool.fail("bad_source", "of the file's foot IK")
        self.tool("media", "--action", song["id"], "--use-camera", "--foot-ik", "off"); shutil.rmtree(self.cache / song["id"], ignore_errors=True)
        folder = dance_tool.baked(library, library.package("fixture"), song["id"], GB, progress=fail)
        self.assertEqual((read("body.json")["curve_provenance"]["foot_ik"], self.listed()[song["id"]]["failed"]), (True, {}), "no failure of the options before")

    def test_the_list_learns_once_which_dances_of_an_older_library_have_the_foot_ik_off(self):
        self.installed(); feet = ("左足ＩＫ", "右足ＩＫ")
        from agentic_complex_build.mmd.io import BoneKey, Vmd
        from mmd_fixtures import write_vmd
        walk = self.root / "walk.vmd"
        write_vmd(Vmd(bones=[BoneKey(name, frame, (0, 0, frame / 30), (0, 0, 0, 1)) for name in ("上半身", *feet) for frame in (0, 30)]), walk)
        songs = [r["id"] for r in self.add((self.vmd("mocap", iks=[(0, 1, [(name, False) for name in feet])]), None), (walk, None), (self.vmd("lost", 2), None))]
        told = lambda: [(e["ik_off"], e["use_camera"], e["foot_ik"]) for e in map(self.listed().get, songs)]
        self.assertEqual(told(), [(True, True, "file"), (False, True, "file"), (True, True, "file")])
        index = self.songs / "index.json"; doc = json.loads(index.read_bytes())
        for entry in doc["entries"]: del entry["ik_off"], entry["use_camera"], entry["trim"], entry["face_weight"], entry["marks"]
        index.write_text(json.dumps(doc), encoding="utf-8")
        (self.songs / "sources" / next(e for e in doc["entries"] if e["id"] == songs[2])["source"]["file"]).unlink()
        after = [(True, True, "file"), (False, True, "file"), (False, True, "file")]
        self.assertEqual(told(), after)
        self.assertEqual([e["ik_off"] for e in json.loads(index.read_bytes())["entries"]], [True, False, False])

    def test_a_song_of_an_older_library_whose_file_is_damaged_leaves_the_others_in_the_list(self):
        self.installed()
        songs = [r["id"] for r in self.add(*((self.vmd(name, seconds), None) for seconds, name in enumerate(("cut", "noise", "whole"), 1)))]
        index = self.songs / "index.json"; doc = json.loads(index.read_bytes())
        for entry in doc["entries"]: del entry["ik_off"]
        index.write_text(json.dumps(doc), encoding="utf-8")
        packed = [self.songs / "sources" / next(e for e in doc["entries"] if e["id"] == song)["source"]["file"] for song in songs]
        packed[0].write_bytes(packed[0].read_bytes()[:-20]); packed[1].write_bytes(dance_tool.gzip.compress(b"no dance"))
        result = self.run_tool("list")
        self.assertEqual({e["id"]: e["ik_off"] for e in self.success(result)["entries"]}, dict(zip(songs, (False, False, True))))
        self.assertEqual([song in result.stderr for song in songs], [True, True, False])

    def test_a_song_of_an_older_library_whose_file_cannot_be_opened_now_is_read_at_the_next_list(self):
        library = self.installed()
        [song] = self.add((self.vmd("held", iks=[(0, 1, [(name, False) for name in ("左足ＩＫ", "右足ＩＫ")])]), None))
        index = self.songs / "index.json"; doc = json.loads(index.read_bytes()); del doc["entries"][0]["ik_off"]
        index.write_text(json.dumps(doc), encoding="utf-8")
        told = lambda: [e["ik_off"] for e in dance_tool.list_songs(mock.Mock(library=library.root))["entries"]]
        with mock.patch.object(dance_tool, "unpacked", side_effect=PermissionError(13, "in use")), contextlib.redirect_stderr(io.StringIO()) as said:
            self.assertEqual(told(), [False])
        self.assertIn(song["id"], said.getvalue())
        self.assertEqual(told(), [True])

    def test_music_changed_while_a_song_is_being_made_is_in_the_song(self):
        library = self.installed()
        for name, before, after in (("none before", None, "new.wav"), ("other music before", "old.wav", "new.wav"), ("none after", "old.wav", None)):
            with self.subTest(name):
                [song] = self.add((self.vmd(name.replace(" ", ""), 1, len(name) / 100), before and self.wav(before))); changes = [after]
                with (self.root / "new.wav").open("wb") as file: file.write(self.wav("full.wav").read_bytes()[:-400])

                def change(stage, fraction):
                    if changes: self.tool("media", "--action", song["id"], *(["--bgm", self.root / changes[0]] if changes[0] else ["--no-bgm"])); changes.clear()
                folder = dance_tool.baked(library, library.package("fixture"), song["id"], GB, progress=change)
                music, now = folder.parent / "music.wav", self.bake(song["id"])
                self.assertEqual((json.loads((now / "dance.json").read_text(encoding="utf-8"))["music"], music.exists()), (after is not None,) * 2)
                if after:
                    made = music.read_bytes(); self.tool("trim", "--limit", 0); self.bake(song["id"])
                    self.assertEqual(made, music.read_bytes())

    def test_a_bake_that_lost_its_music_to_a_change_is_made_of_the_new_music(self):
        library = self.installed()
        [song] = self.add((self.vmd("one"), self.wav("old.wav"))); changes = [1]; real = dance_tool.unpacked
        with (self.root / "new.wav").open("wb") as file: file.write((self.root / "old.wav").read_bytes()[:-400])

        def late(*args):
            if changes: changes.clear(); self.tool("media", "--action", song["id"], "--bgm", self.root / "new.wav")
            return real(*args)
        with mock.patch.object(dance_tool, "unpacked", late): folder = dance_tool.baked(library, library.package("fixture"), song["id"], GB)
        self.assertTrue((folder.parent / "music.wav").is_file()); self.assertEqual(self.listed()[song["id"]]["failed"], {})

    def test_a_change_that_is_not_saved_leaves_no_half_of_it(self):
        self.installed()
        [song] = self.add((self.vmd("one"), self.wav("old.wav"))); folder = self.bake(song["id"])
        args = ["dance_tool.py", "media", "--library", str(self.library.root), "--action", song["id"], "--bgm-start", "0.5"]
        with mock.patch.object(dance_tool, "save", side_effect=OSError(28, "full")), mock.patch.object(sys, "argv", args), contextlib.redirect_stderr(io.StringIO()): self.assertEqual(dance_tool.main(), 2)
        self.assertFalse(folder.exists(), "made again from the song as it stays")

    def test_a_song_whose_entry_is_broken_hides_no_other_and_is_kept(self):
        self.installed()
        broken, other = (r["id"] for r in self.add((self.vmd("one"), None), (self.vmd("two", 2), None)))
        index = self.songs / "index.json"; doc = json.loads(index.read_bytes())
        entry = next(e for e in doc["entries"] if e["id"] == broken); del entry["has_face"]; index.write_text(json.dumps(doc), encoding="utf-8")
        self.assertEqual(set(self.listed()), {other})
        self.tool("remove", "--action", other)
        self.assertEqual(json.loads(index.read_bytes())["unread"], [entry]); self.assertIn(entry["source"]["file"], self.sources())

    def test_a_character_whose_package_is_outdated_takes_no_song_from_the_others(self):
        from character_library import container
        library = self.installed(others=["second"])
        [song] = self.add((self.vmd("one"), None))
        outdated = library.package("second"); archive = container.Package(outdated.path)
        files = {name: bytes(archive.read(name)) for name in archive.names()}
        outdated.path.unlink(); container.write(outdated.path, dict(files, **{"bundle.json": json.dumps(dict(outdated.native_entry, format=1)).encode()}))
        self.assertEqual(set(self.listed()), {song["id"]})
